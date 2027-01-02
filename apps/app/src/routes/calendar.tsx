// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 1 (/$slug/calendar, #13243):
// Full-bleed Teamwork calendar aggregating personal schedule, tasks/todos, meetings, CRM bookings,
// HR leave/interviews, Finance tax deadlines, and Social scheduled posts.
// Unpinned by default (UC-2A) with a prominent 1-click "Ghim lên thanh trái" header toggle;
// works 100% with AI off and contains zero coworker chatbot triggers.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  CALENDAR_TEAMMATE_OVERLAY_MAX,
  DEFAULT_WORKING_HOURS,
  type CalendarGridItem,
  type CalendarLayerId,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { SidebarResizeHandle } from '../components/sidebar-resize-handle.tsx';
import { useResizableSidebar } from '../lib/resizable-sidebar.ts';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import {
  CalendarEventModal,
  type CalendarEventModalDraft,
  type CalendarEventModalSubmit,
} from '../components/calendar/calendar-event-modal.tsx';
import {
  CalendarEventPopover,
  type CalendarRsvpChoice,
} from '../components/calendar/calendar-event-popover.tsx';
import { CalendarGrid, type CalendarCreateRangeSelection, type CalendarEventTimeChange } from '../components/calendar/calendar-grid.tsx';
import {
  addDaysYmd,
  areSameTimeZone,
  hasOverlappingTimedItems,
  indexItemsByDay,
  isCalendarItemEditableForDrag,
  isValidIanaTimeZone,
  listAvailableTimeZones,
  localMidnightUtcMs,
  localWallTimeUtcIso,
  localWallTimeUtcMs,
  parseYmd,
  readCalendarLayerPrefs,
  readCalendarSecondaryTzPref,
  resolveCalendarShortcut,
  secondaryZoneLabel,
  shiftAnchorDate,
  todayLocalYmd,
  visibleRangeForView,
  writeCalendarLayerPrefs,
  writeCalendarSecondaryTzPref,
  zonedPartsOf,
  type CalendarViewMode,
} from '../components/calendar/calendar-layout.ts';
import {
  CalendarSchedulePanel,
  type CalendarScheduleSlotSelection,
} from '../components/calendar/calendar-schedule-panel.tsx';
import { CalendarSidebar } from '../components/calendar/calendar-sidebar.tsx';
import { ScreenTitle } from '../components/ui.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { useAppRailHidden } from '../lib/app-rail-prefs.ts';
import { useAppRailPinControl } from '../lib/app-rail-pins-context.tsx';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { keepOf } from '../lib/calendar-oauth.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';

const CALENDAR_NAV_PATH = '/$slug/calendar' as const;

function formatRangeHeading(
  view: CalendarViewMode,
  startYmd: string,
  endYmd: string,
  anchorYmd: string,
  locale: string,
): string {
  const anchor = parseYmd(anchorYmd);
  const start = parseYmd(startYmd);
  const end = parseYmd(endYmd);
  if (!anchor || !start || !end) return anchorYmd;
  try {
    if (view === 'month') {
      return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
        new Date(Date.UTC(anchor.year, anchor.month - 1, 15)),
      );
    }
    if (view === 'day') {
      return new Intl.DateTimeFormat(locale, {
        weekday: 'long',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day)));
    }
    const fmt = new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit', timeZone: 'UTC' });
    const startStr = fmt.format(new Date(Date.UTC(start.year, start.month - 1, start.day)));
    const endStr = new Intl.DateTimeFormat(locale, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(end.year, end.month - 1, end.day)));
    return `${startStr} - ${endStr}`;
  } catch {
    return `${startYmd} - ${endYmd}`;
  }
}

export function CalendarPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const rawSearch = useSearch({ strict: false }) as { view?: CalendarViewMode; date?: string };
  const navigate = useNavigate();
  const t = useTranslations('calendarScreen');
  const tNav = useTranslations('nav');
  const locale = useLocale();
  const timeZone = useMemo(() => browserTimeZone(), []);
  const [todayYmd, setTodayYmd] = useState(() => todayLocalYmd(timeZone));

  // Keep "today" fresh if the tab stays open past local midnight or returns from sleep.
  useEffect(() => {
    const syncToday = () => {
      const next = todayLocalYmd(timeZone);
      setTodayYmd((prev) => (prev === next ? prev : next));
    };
    const nextMidnightMs = localMidnightUtcMs(addDaysYmd(todayYmd, 1), timeZone);
    const delayMs = Math.max(1_000, Math.min(nextMidnightMs - Date.now() + 1_000, 86_400_000));
    const timer = window.setTimeout(syncToday, delayMs);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncToday();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [timeZone, todayYmd]);

  const view: CalendarViewMode =
    rawSearch.view === 'day' || rawSearch.view === 'week' || rawSearch.view === 'month'
      ? rawSearch.view
      : 'week';
  const anchorYmd = rawSearch.date && parseYmd(rawSearch.date) ? rawSearch.date : todayYmd;

  const filterSidebarResize = useResizableSidebar({
    id: 'calendar-filters',
    minWidth: 200,
    defaultWidth: 240,
    maxWidth: 360,
    reservedViewportWidth: 76 + 400,
  });
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);
  const [slotDurationMin, setSlotDurationMin] = useState(30);
  const [selectedTeammateIds, setSelectedTeammateIds] = useState<string[]>([]);
  const [selectedItem, setSelectedItem] = useState<CalendarGridItem | null>(null);
  const [eventModalDraft, setEventModalDraft] = useState<CalendarEventModalDraft | null>(null);
  const [miniSyncToken, setMiniSyncToken] = useState(0);
  const [pendingTimeOverrides, setPendingTimeOverrides] = useState<
    Record<string, { readonly requestId: number; readonly startsAt: string; readonly endsAt: string }>
  >({});
  const dragRequestSeqRef = useRef(0);
  const latestRequestByEventRef = useRef<Record<string, number>>({});
  const inFlightByEventRef = useRef<Record<string, boolean>>({});
  type DragMutationVars = {
    readonly requestId: number;
    readonly eventId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly originOrg: string | null;
    readonly originEpoch: number;
    readonly kind: 'move' | 'resize';
  };
  const queuedByEventRef = useRef<Record<string, DragMutationVars>>({});

  const meQuery = useQuery(orpc.me.get.queryOptions());
  const entity = useChosenEntity();
  const { unpinItem } = useAppRailPinControl();

  const userId = meQuery.data?.userId;
  const activeOrg = meQuery.data?.orgs.find((o) => o.slug === slug);
  const railOrgKey = activeOrg ? slug : null;
  const { hiddenSet: railHiddenSet, toggle: toggleRailHidden } = useAppRailHidden(railOrgKey);
  const isPinned = !railHiddenSet.has('calendar');
  const orgId = activeOrg?.orgId;
  const role = activeOrg?.role;
  const canConnectCalendar = role !== 'viewer';
  const canEditCalendar = role !== 'viewer';

  // Reset selected teammates and optimistic drag overrides when switching organizations.
  useEffect(() => {
    setSelectedTeammateIds([]);
    setPendingTimeOverrides({});
    latestRequestByEventRef.current = {};
    inFlightByEventRef.current = {};
    queuedByEventRef.current = {};
  }, [orgId]);

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: Boolean(orgId),
    staleTime: 60_000,
  });

  const prefsScope = useMemo(() => ({ orgId, userId, slug }), [orgId, userId, slug]);
  const [enabledLayers, setEnabledLayers] = useState<CalendarLayerId[]>(() =>
    readCalendarLayerPrefs(prefsScope),
  );
  const [secondaryTimeZone, setSecondaryTimeZone] = useState<string | null>(() =>
    readCalendarSecondaryTzPref(prefsScope),
  );

  // Reload per-user/org layer and secondary timezone preferences whenever org or user identity resolves.
  useEffect(() => {
    setEnabledLayers(readCalendarLayerPrefs(prefsScope));
    setSecondaryTimeZone(readCalendarSecondaryTzPref(prefsScope));
  }, [prefsScope]);

  const effectiveSecondaryTz = useMemo(
    () =>
      secondaryTimeZone && isValidIanaTimeZone(secondaryTimeZone) && !areSameTimeZone(secondaryTimeZone, timeZone)
        ? secondaryTimeZone
        : null,
    [secondaryTimeZone, timeZone],
  );
  const secondaryTzOptions = useMemo(
    () => listAvailableTimeZones(effectiveSecondaryTz, timeZone),
    [effectiveSecondaryTz, timeZone],
  );
  const tzLabelRefMs = useMemo(
    () => localWallTimeUtcMs(anchorYmd, 12 * 60, timeZone),
    [anchorYmd, timeZone],
  );
  const secondaryTzSelectItems = useMemo(
    () => ({
      curated: secondaryTzOptions.curated.map((tz) => ({ value: tz, label: secondaryZoneLabel(tz, tzLabelRefMs) })),
      others: secondaryTzOptions.others.map((tz) => ({ value: tz, label: secondaryZoneLabel(tz, tzLabelRefMs) })),
    }),
    [secondaryTzOptions, tzLabelRefMs],
  );

  const range = useMemo(
    () => visibleRangeForView(view, anchorYmd, timeZone),
    [view, anchorYmd, timeZone],
  );

  const streamLive = useStreamLive();
  const unifiedQuery = useQuery({
    ...orpc.calendar.unifiedRange.queryOptions({
      input: {
        from: range.fromIso,
        to: range.toIso,
        timeZone,
        layers: enabledLayers.length > 0 ? enabledLayers : ['my_calendar'],
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        ...(selectedTeammateIds.length > 0 ? { teammateUserIds: selectedTeammateIds } : {}),
      },
    }),
    enabled: enabledLayers.length > 0,
    staleTime: 30_000,
    refetchInterval: pollEvery(streamLive, 60_000, SAFETY_POLL_MS),
  });

  const rawItems = enabledLayers.length > 0 ? (unifiedQuery.data?.items ?? []) : [];
  const hasLocalConflict = useMemo(() => hasOverlappingTimedItems(rawItems), [rawItems]);

  const openSlotsQuery = useQuery({
    ...orpc.calendar.findOpenSlots.queryOptions({
      input: {
        from: range.fromIso,
        to: range.toIso,
        timeZone,
        durationMin: slotDurationMin,
        ...(selectedTeammateIds.length > 0 ? { userIds: selectedTeammateIds } : {}),
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: Boolean(orgId) && (finderOpen || selectedTeammateIds.length > 0 || hasLocalConflict),
    staleTime: 30_000,
    refetchInterval: pollEvery(streamLive, 60_000, SAFETY_POLL_MS),
  });

  const vyLocale: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const vyScheduleQuery = useQuery({
    ...orpc.calendar.vySchedulePropose.queryOptions({
      input: {
        from: range.fromIso,
        to: range.toIso,
        timeZone,
        durationMin: slotDurationMin,
        locale: vyLocale,
        ...(selectedTeammateIds.length > 0 ? { teammateUserIds: selectedTeammateIds } : {}),
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: Boolean(orgId) && finderOpen,
    staleTime: 300_000,
    refetchOnWindowFocus: false,
  });

  const connectionsQuery = useQuery({
    ...orpc.calendar.connections.queryOptions(),
    staleTime: 60_000,
  });
  const providersQuery = useQuery({
    ...orpc.calendar.providers.queryOptions(),
    staleTime: 300_000,
  });

  const connectGoogleMutation = useMutation({
    mutationFn: () => {
      // Preserve existing Google capabilities (e.g. writeBack) when reconnecting an expired connection, while always requesting readEvents.
      const keep = keepOf(connectionsQuery.data ?? [], 'google');
      return client.calendar.connectStart({ provider: 'google_calendar', ...keep, readEvents: true });
    },
    onSuccess: (attempt) => {
      const currentSlug = getCurrentOrg() ?? slug;
      if (currentSlug) rememberOAuthAttempt(attempt.state, currentSlug, { origin: 'unified_calendar' });
      window.location.assign(attempt.authorizeUrl);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const invalidateCalendarQueries = () => {
    void queryClient.invalidateQueries({
      predicate: (query) => {
        const first = query.queryKey[0];
        const key = Array.isArray(first) ? first : query.queryKey;
        return (
          key[0] === 'calendar' &&
          (key[1] === 'unifiedRange' ||
            key[1] === 'get' ||
            key[1] === 'findOpenSlots' ||
            key[1] === 'vySchedulePropose')
        );
      },
    });
  };

  const addEventMutation = useMutation({
    mutationFn: (values: CalendarEventModalSubmit) =>
      client.calendar.addEvent({
        startsAt: values.startsAt,
        endsAt: values.endsAt,
        timeZone: values.timeZone,
        title: values.title,
        kind: 'manual',
        allDay: values.allDay,
        joinUrl: values.joinUrl ?? null,
        syncExternal: values.syncExternal,
        ...(values.conference ? { conference: true } : {}),
        attendeeUserIds: [...values.attendeeUserIds],
      }),
    onSuccess: () => {
      setEventModalDraft(null);
      toast(t('createdEventToast'));
      invalidateCalendarQueries();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const updateEventMutation = useMutation({
    mutationFn: (values: CalendarEventModalSubmit) =>
      client.calendar.updateEvent({
        eventId: values.eventId!,
        startsAt: values.startsAt,
        endsAt: values.endsAt,
        timeZone: values.timeZone,
        title: values.title,
        allDay: values.allDay,
        ...(values.preserveMetadata
          ? {}
          : {
              ...(values.joinUrl !== undefined ? { joinUrl: values.joinUrl } : {}),
              syncExternal: values.syncExternal,
              attendeeUserIds: [...values.attendeeUserIds],
            }),
      }),
    onSuccess: () => {
      setEventModalDraft(null);
      setSelectedItem(null);
      toast(t('updatedEventToast'));
      invalidateCalendarQueries();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const rescheduleEventMutation = useMutation({
    mutationFn: (vars: DragMutationVars) =>
      // Send only startsAt/endsAt so title, timeZone, allDay, joinUrl, syncExternal, and attendees stay untouched.
      client.calendar.updateEvent({
        eventId: vars.eventId,
        startsAt: vars.startsAt,
        endsAt: vars.endsAt,
      }),
    onSuccess: (updated, vars) => {
      if (captureCurrentOrg() !== vars.originOrg || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      // Always persist confirmed server state into the cache so a subsequent failed queued update rolls back to it.
      const queries =
        queryClient.getQueryCache?.().findAll?.({
          predicate: (query) => {
            const first = query.queryKey[0];
            const key = Array.isArray(first) ? first : query.queryKey;
            return key[0] === 'calendar' && key[1] === 'unifiedRange';
          },
        }) ?? [];
      for (const q of queries) {
        queryClient.setQueryData(q.queryKey, (old: unknown) => {
          if (!old || typeof old !== 'object') return old;
          const data = old as { items?: CalendarGridItem[] };
          if (!Array.isArray(data.items)) return old;
          return {
            ...data,
            items: data.items.map((it) =>
              it.id === `ev:${updated.id}`
                ? { ...it, startsAt: updated.startsAt, endsAt: updated.endsAt }
                : it,
            ),
          };
        });
      }
      const queued = queuedByEventRef.current[vars.eventId];
      if (queued && queued.originOrg === vars.originOrg && queued.originEpoch === vars.originEpoch) {
        delete queuedByEventRef.current[vars.eventId];
        rescheduleEventMutation.mutate(queued);
        return;
      }
      delete inFlightByEventRef.current[vars.eventId];
      if (latestRequestByEventRef.current[vars.eventId] !== vars.requestId) {
        return;
      }
      setPendingTimeOverrides((prev) => {
        const current = prev[vars.eventId];
        if (!current || current.requestId !== vars.requestId) return prev;
        const next = { ...prev };
        delete next[vars.eventId];
        return next;
      });
      toast(vars.kind === 'resize' ? t('drag.resizedToast') : t('drag.movedToast'));
      invalidateCalendarQueries();
    },
    onError: (err, vars) => {
      if (captureCurrentOrg() !== vars.originOrg || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      const queued = queuedByEventRef.current[vars.eventId];
      if (queued && queued.originOrg === vars.originOrg && queued.originEpoch === vars.originEpoch) {
        delete queuedByEventRef.current[vars.eventId];
        rescheduleEventMutation.mutate(queued);
        return;
      }
      delete inFlightByEventRef.current[vars.eventId];
      if (latestRequestByEventRef.current[vars.eventId] !== vars.requestId) {
        return;
      }
      setPendingTimeOverrides((prev) => {
        const current = prev[vars.eventId];
        if (!current || current.requestId !== vars.requestId) return prev;
        const next = { ...prev };
        delete next[vars.eventId];
        return next;
      });
      toast(errorMessage(err) || t('drag.updateFailedToast'), 'error');
      invalidateCalendarQueries();
    },
  });

  const handleDragTimeChange = (
    kind: 'move' | 'resize',
    item: CalendarGridItem,
    next: CalendarEventTimeChange,
  ) => {
    if (!isCalendarItemEditableForDrag(item, canEditCalendar)) return;
    const eventId = item.id.slice(3);
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const requestId = dragRequestSeqRef.current + 1;
    dragRequestSeqRef.current = requestId;
    latestRequestByEventRef.current[eventId] = requestId;
    const vars: DragMutationVars = {
      requestId,
      eventId,
      startsAt: next.startsAt,
      endsAt: next.endsAt,
      originOrg,
      originEpoch,
      kind,
    };
    setPendingTimeOverrides((prev) => ({
      ...prev,
      [eventId]: { requestId, startsAt: next.startsAt, endsAt: next.endsAt },
    }));
    // Serialize per event so older requests can never arrive after and overwrite newer ones.
    if (inFlightByEventRef.current[eventId]) {
      queuedByEventRef.current[eventId] = vars;
      return;
    }
    inFlightByEventRef.current[eventId] = true;
    rescheduleEventMutation.mutate(vars);
  };

  const cancelEventMutation = useMutation({
    mutationFn: (eventId: string) => client.calendar.cancelEvent({ eventId }),
    onSuccess: () => {
      setSelectedItem(null);
      toast(t('cancelledEventToast'));
      invalidateCalendarQueries();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const rsvpEventMutation = useMutation({
    mutationFn: (input: { eventId: string; rsvpStatus: CalendarRsvpChoice }) =>
      client.calendar.rsvpEvent(input),
    onSuccess: (result) => {
      setSelectedItem((prev) => {
        if (!prev || prev.id !== `ev:${result.eventId}`) return prev;
        return {
          ...prev,
          myRsvpStatus: result.rsvpStatus,
          rsvpStatus: result.rsvpStatus === 'pending' ? 'needs_action' : result.rsvpStatus,
          status:
            result.rsvpStatus === 'pending'
              ? 'needs_action'
              : result.rsvpStatus === 'tentative'
                ? 'tentative'
                : 'confirmed',
          attendees: prev.attendees?.map((att) =>
            att.userId === userId ? { ...att, rsvpStatus: result.rsvpStatus } : att,
          ),
        };
      });
      toast(t('rsvpUpdatedToast'));
      invalidateCalendarQueries();
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const openCreateEventModal = (
    selection?: CalendarCreateRangeSelection,
    overrides?: { readonly title?: string | undefined; readonly attendeeUserIds?: readonly string[] | undefined },
  ) => {
    if (!canEditCalendar) return;
    let startsAt: string;
    let endsAt: string;
    let allDay = false;
    if (selection) {
      startsAt = selection.startsAt;
      endsAt = selection.endsAt;
      allDay = selection.allDay;
    } else {
      const targetYmd = anchorYmd;
      let startMinute = 9 * 60;
      if (targetYmd === todayYmd) {
        const nowParts = zonedPartsOf(new Date(), timeZone);
        startMinute = Math.min(22 * 60, (nowParts.hour + 1) * 60);
      }
      startsAt = localWallTimeUtcIso(targetYmd, startMinute, timeZone);
      endsAt = localWallTimeUtcIso(targetYmd, startMinute + 60, timeZone);
    }
    setEventModalDraft({
      mode: 'create',
      title: overrides?.title ?? '',
      startsAt,
      endsAt,
      allDay,
      joinUrl: '',
      syncExternal: false,
      attendeeUserIds: overrides?.attendeeUserIds ? [...overrides.attendeeUserIds] : [],
    });
  };

  const openEditEventModal = (
    item: CalendarGridItem,
    proposedRange?: { readonly startsAt: string; readonly endsAt: string },
  ) => {
    if (!canEditCalendar || item.editable !== true || item.source !== 'calendar_event' || !item.id.startsWith('ev:')) return;
    const meta = item.meta ?? {};
    setSelectedItem(null);
    setEventModalDraft({
      mode: 'edit',
      eventId: item.id.slice(3),
      kind: meta.kind === 'time_off' ? 'time_off' : 'manual',
      eventTimeZone: item.timeZone,
      title: meta.untitled === true ? '' : item.title,
      startsAt: proposedRange?.startsAt ?? item.startsAt,
      endsAt: proposedRange?.endsAt ?? item.endsAt,
      allDay: proposedRange ? false : item.allDay,
      joinUrl: item.joinUrl ?? '',
      syncExternal: Boolean(item.syncExternal),
      attendeeUserIds: (item.attendees ?? []).map((a) => a.userId),
    });
  };

  const handleToggleTeammate = (teammateUserId: string, checked: boolean) => {
    setSelectedTeammateIds((prev) => {
      if (!checked) return prev.filter((id) => id !== teammateUserId);
      if (prev.includes(teammateUserId) || prev.length >= CALENDAR_TEAMMATE_OVERLAY_MAX) return prev;
      return [...prev, teammateUserId];
    });
  };

  const handlePickSharedSlot = (selection: CalendarScheduleSlotSelection) => {
    const viewerIds = new Set(
      (orgQuery.data?.members ?? []).filter((m) => m.role === 'viewer').map((m) => m.userId),
    );
    const invitableAttendees = selection.attendeeUserIds.filter((id) => !viewerIds.has(id));
    openCreateEventModal(
      { startsAt: selection.startsAt, endsAt: selection.endsAt, allDay: false },
      { title: selection.title, attendeeUserIds: invitableAttendees },
    );
  };

  const handleRescheduleConflict = (eventId: string, proposedStart?: string, proposedEnd?: string) => {
    const matched = rawItems.find((it) => it.id === `ev:${eventId}`);
    if (matched) {
      if (matched.editable !== true) return;
      openEditEventModal(
        matched,
        proposedStart && proposedEnd ? { startsAt: proposedStart, endsAt: proposedEnd } : undefined,
      );
      return;
    }
    const conflict = openSlotsQuery.data?.conflicts.find((c) => c.eventId === eventId);
    if (!conflict || !conflict.editable || !canEditCalendar) return;
    setEventModalDraft({
      mode: 'edit',
      eventId: conflict.eventId,
      kind: 'manual',
      eventTimeZone: timeZone,
      title: conflict.title,
      startsAt: proposedStart ?? conflict.startsAt,
      endsAt: proposedEnd ?? conflict.endsAt,
      allDay: false,
      joinUrl: '',
      syncExternal: false,
      attendeeUserIds: [],
      preserveMetadata: true,
    });
  };

  const handleSubmitEventModal = (values: CalendarEventModalSubmit) => {
    if (values.mode === 'edit' && values.eventId) {
      updateEventMutation.mutate(values);
    } else {
      addEventMutation.mutate(values);
    }
  };

  const setRouteSearch = (next: { view?: CalendarViewMode; date?: string }) => {
    void navigate({
      to: '/$slug/calendar',
      params: { slug },
      search: {
        view: next.view ?? view,
        date: next.date ?? anchorYmd,
      },
      replace: true,
    });
  };

  const handleToggleLayer = (layerId: CalendarLayerId, checked: boolean) => {
    setEnabledLayers((prev) => {
      const next = checked
        ? prev.includes(layerId)
          ? prev
          : [...prev, layerId]
        : prev.filter((id) => id !== layerId);
      writeCalendarLayerPrefs(prefsScope, next);
      return next;
    });
  };

  const handleSecondaryTzChange = (nextValue: string) => {
    const trimmed = nextValue.trim();
    const nextTz = trimmed.length > 0 && isValidIanaTimeZone(trimmed) && !areSameTimeZone(trimmed, timeZone) ? trimmed : null;
    setSecondaryTimeZone(nextTz);
    writeCalendarSecondaryTzPref(prefsScope, nextTz);
  };

  // Calendar keyboard shortcuts: T (today), D/W/M (views), C (new event).
  const shortcutHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcutHandlerRef.current = (event: KeyboardEvent) => {
    const domDialogOpen =
      typeof document !== 'undefined' &&
      typeof document.querySelector === 'function' &&
      Boolean(document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]'));
    const action = resolveCalendarShortcut(event, {
      canCreateEvent: canEditCalendar,
      hasOpenDialog: eventModalDraft !== null || selectedItem !== null || mobileFiltersOpen || domDialogOpen,
    });
    if (!action) return;
    event.preventDefault();
    if (action === 'today') {
      setMiniSyncToken((n) => n + 1);
      setRouteSearch({ date: todayYmd });
    } else if (action === 'day' || action === 'week' || action === 'month') {
      setRouteSearch({ view: action });
    } else if (action === 'new_event') {
      openCreateEventModal();
    }
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => shortcutHandlerRef.current(event);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleTogglePin = () => {
    if (!railOrgKey) return;
    const willPin = !isPinned;
    toggleRailHidden('calendar');
    if (!willPin) unpinItem?.(CALENDAR_NAV_PATH);
    toast(willPin ? t('pinnedToast') : t('unpinnedToast'));
  };

  const items = useMemo(() => {
    const ids = Object.keys(pendingTimeOverrides);
    if (ids.length === 0) return rawItems;
    return rawItems.map((item) => {
      if (!item.id.startsWith('ev:')) return item;
      const override = pendingTimeOverrides[item.id.slice(3)];
      if (!override) return item;
      return { ...item, startsAt: override.startsAt, endsAt: override.endsAt };
    });
  }, [rawItems, pendingTimeOverrides]);
  const holidays = unifiedQuery.data?.holidays ?? [];
  const layerMeta = unifiedQuery.data?.layerMeta ?? {};
  const workingHours = unifiedQuery.data?.workingHours ?? DEFAULT_WORKING_HOURS;
  const teammateOverlays = unifiedQuery.data?.teammates ?? [];
  const conflicts = openSlotsQuery.data?.conflicts ?? [];

  const selectedTeammateParticipants = useMemo(() => {
    const members = orgQuery.data?.members ?? [];
    const byId = new Map(members.map((m) => [m.userId, m.displayName?.trim() || m.email]));
    return selectedTeammateIds.map((id) => ({
      userId: id,
      displayName: byId.get(id) ?? teammateOverlays.find((tm) => tm.userId === id)?.displayName ?? id,
    }));
  }, [orgQuery.data?.members, selectedTeammateIds, teammateOverlays]);

  const eventDays = useMemo(() => {
    const byDay = indexItemsByDay(range.days, items, timeZone);
    const set = new Set<string>();
    for (const [day, list] of byDay) {
      if (list.length > 0) set.add(day);
    }
    return set;
  }, [range.days, items, timeZone]);

  const headingLabel = useMemo(
    () => formatRangeHeading(view, range.startYmd, range.endYmd, anchorYmd, locale),
    [view, range.startYmd, range.endYmd, anchorYmd, locale],
  );

  const sidebarNode = (
    <CalendarSidebar
      slug={slug}
      anchorYmd={anchorYmd}
      todayYmd={todayYmd}
      miniSyncToken={miniSyncToken}
      eventDays={eventDays}
      enabledLayers={enabledLayers}
      layerMeta={layerMeta}
      providers={providersQuery.data ?? []}
      connections={connectionsQuery.data ?? []}
      connectionsReady={connectionsQuery.isSuccess}
      connectingGoogle={connectGoogleMutation.isPending}
      canConnectCalendar={canConnectCalendar}
      currentUserId={userId}
      members={orgQuery.data?.members ?? []}
      selectedTeammateIds={selectedTeammateIds}
      onSelectDate={(ymd) => {
        setRouteSearch({ date: ymd });
        setMobileFiltersOpen(false);
      }}
      onToggleLayer={handleToggleLayer}
      onToggleTeammate={handleToggleTeammate}
      onClearTeammates={() => setSelectedTeammateIds([])}
      onConnectGoogle={() => connectGoogleMutation.mutate()}
    />
  );

  return (
    <div
      className="relative flex min-h-[calc(100dvh-var(--shell-topbar-h))] w-full min-w-0 flex-col overflow-x-hidden bg-background md:h-auto md:min-h-0 md:flex-1"
      data-testid="calendar-page"
    >
      <ScreenTitle name={t('title')} />

      {/* Screen-reader polite announcement on range/view/data changes */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="calendar-live-announcer">
        {t('rangeAnnounce', { label: headingLabel, count: String(items.length) })}
      </div>

      {/* Header bar: on <640px give the range heading its own full-width row and group pin with actions to avoid truncation or orphan rows */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-3 py-2 md:px-4">
        <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 sm:w-auto sm:flex-nowrap sm:gap-2">
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:hidden"
              onClick={() => setMobileFiltersOpen(true)}
              data-testid="calendar-mobile-filters-trigger"
            >
              <ProjectIcon name="filters" className="size-4" />
              <span>{t('filtersButton')}</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              aria-keyshortcuts="t"
              onClick={() => {
                setMiniSyncToken((n) => n + 1);
                setRouteSearch({ date: todayYmd });
              }}
              data-testid="calendar-today-btn"
            >
              {t('today')}
            </Button>

            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="max-md:min-h-11 max-md:min-w-11"
                aria-label={t('prevRange')}
                onClick={() => {
                  setMiniSyncToken((n) => n + 1);
                  setRouteSearch({ date: shiftAnchorDate(view, anchorYmd, -1) });
                }}
                data-testid="calendar-prev-btn"
              >
                <ProjectIcon name="chevronLeft" className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="max-md:min-h-11 max-md:min-w-11"
                aria-label={t('nextRange')}
                onClick={() => {
                  setMiniSyncToken((n) => n + 1);
                  setRouteSearch({ date: shiftAnchorDate(view, anchorYmd, 1) });
                }}
                data-testid="calendar-next-btn"
              >
                <ProjectIcon name="chevronRight" className="size-4" />
              </Button>
            </div>
          </div>

          <h1
            className="w-full min-w-0 text-sm font-semibold capitalize text-foreground sm:w-auto sm:truncate sm:text-base"
            data-testid="calendar-range-heading"
          >
            {headingLabel}
          </h1>
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Button
              type="button"
              variant={finderOpen ? 'secondary' : 'outline'}
              size="sm"
              aria-expanded={finderOpen}
              className="max-md:min-h-11"
              onClick={() => setFinderOpen((open) => !open)}
              data-testid="calendar-open-slots-toggle"
            >
              <ProjectIcon name="clock" className="size-4" />
              <span>{t('scheduler.openFinderButton')}</span>
            </Button>

            {canEditCalendar && (
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                aria-keyshortcuts="c"
                onClick={() => openCreateEventModal()}
                data-testid="calendar-new-event-btn"
              >
                <ProjectIcon name="plus" className="size-4" />
                <span>{t('newEvent')}</span>
              </Button>
            )}

            {railOrgKey && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant={isPinned ? 'secondary' : 'outline'}
                      size="sm"
                      aria-label={isPinned ? t('unpinFromRail') : t('pinToRail')}
                      aria-pressed={isPinned}
                      onClick={handleTogglePin}
                      data-testid="calendar-pin-toggle"
                      className="max-md:min-h-11 max-sm:ml-auto max-sm:min-w-11 max-sm:px-2"
                    />
                  }
                >
                  <ProjectIcon name={isPinned ? 'pinOff' : 'pin'} className="size-3.5" />
                  <span className="hidden sm:inline">
                    {isPinned ? t('unpinFromRail') : t('pinToRail')}
                  </span>
                </TooltipTrigger>
                <TooltipContent>{t('pinHint')}</TooltipContent>
              </Tooltip>
            )}
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto">
            <NativeSelect
              size="sm"
              value={effectiveSecondaryTz ?? ''}
              onChange={(e) => handleSecondaryTzChange(e.target.value)}
              aria-label={t('secondaryTz.label')}
              className="w-auto min-w-0 flex-1 sm:w-44 sm:flex-none"
              data-testid="calendar-secondary-tz-select"
            >
              <NativeSelectOption value="">{t('secondaryTz.off')}</NativeSelectOption>
              <NativeSelectOptGroup label={t('secondaryTz.curatedGroup')}>
                {secondaryTzSelectItems.curated.map((opt) => (
                  <NativeSelectOption key={opt.value} value={opt.value}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelectOptGroup>
              {secondaryTzSelectItems.others.length > 0 && (
                <NativeSelectOptGroup label={t('secondaryTz.allGroup')}>
                  {secondaryTzSelectItems.others.map((opt) => (
                    <NativeSelectOption key={opt.value} value={opt.value}>
                      {opt.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelectOptGroup>
              )}
            </NativeSelect>

            <SegmentedControl<CalendarViewMode>
              value={view}
              onValueChange={(nextView) => setRouteSearch({ view: nextView })}
              size="sm"
              aria-label={t('title')}
              className="shrink-0"
              data-testid="calendar-view-switcher"
            >
              <SegmentedControlItem value="day" aria-keyshortcuts="d" className="max-md:min-h-11" data-testid="calendar-view-day">
                {t('views.day')}
              </SegmentedControlItem>
              <SegmentedControlItem value="week" aria-keyshortcuts="w" className="max-md:min-h-11" data-testid="calendar-view-week">
                {t('views.week')}
              </SegmentedControlItem>
              <SegmentedControlItem value="month" aria-keyshortcuts="m" className="max-md:min-h-11" data-testid="calendar-view-month">
                {t('views.month')}
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
        </div>
      </header>

      {/* Optional truncation warning */}
      {unifiedQuery.data?.truncated && (
        <div className="shrink-0 border-b border-border px-3 py-2 md:px-4">
          <Alert>
            <AlertDescription className="text-xs">{t('truncatedBanner')}</AlertDescription>
          </Alert>
        </div>
      )}

      {/* Compact inline conflict banner when finder panel is closed (works 100% with AI off) */}
      {!finderOpen && conflicts.length > 0 && (
        <div
          className="shrink-0 border-b border-border bg-warning/10 px-3 py-2 md:px-4"
          data-testid="calendar-inline-conflict-bar"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <ProjectIcon name="alertTriangle" className="size-4 shrink-0 text-warning" />
              <span className="truncate">
                {t('scheduler.conflictsHeading', { count: String(conflicts.length) })}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => setFinderOpen(true)}
              data-testid="calendar-inline-conflict-open-finder"
            >
              {t('scheduler.openFinderButton')}
            </Button>
          </div>
        </div>
      )}

      {/* Deterministic shared open-slot finder + metered Vy proposals panel (#13333) */}
      {finderOpen && (
        <div className="max-h-[45dvh] shrink-0 overflow-y-auto">
          <CalendarSchedulePanel
            slug={slug}
            timeZone={timeZone}
            canEditCalendar={canEditCalendar}
            durationMin={slotDurationMin}
            onDurationChange={setSlotDurationMin}
            selectedTeammates={selectedTeammateParticipants}
            openSlotsResult={openSlotsQuery.data}
            openSlotsLoading={openSlotsQuery.isPending}
            openSlotsError={openSlotsQuery.isError}
            onRetryOpenSlots={() => void openSlotsQuery.refetch()}
            vyResult={vyScheduleQuery.data}
            vyLoading={vyScheduleQuery.isPending}
            onPickSlot={handlePickSharedSlot}
            onRescheduleConflict={handleRescheduleConflict}
            onClose={() => setFinderOpen(false)}
          />
        </div>
      )}

      {/* Main split workspace: resizable desktop filter sidebar + responsive calendar grid */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          style={filterSidebarResize.cssVarStyle}
          className="relative hidden shrink-0 md:flex md:w-[var(--ludy-sidebar-w)]"
        >
          <aside
            data-testid="calendar-desktop-sidebar"
            className="flex min-h-0 flex-1 flex-col overflow-y-auto border-r border-border/60 bg-background group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20"
          >
            {sidebarNode}
          </aside>
          <SidebarResizeHandle
            controller={filterSidebarResize}
            label={tNav('sidebarResize.calendar')}
            breakpoint="md"
          />
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {enabledLayers.length > 0 && unifiedQuery.isError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-sm text-destructive">{t('loadError')}</p>
              <p className="text-xs text-muted-foreground">{errorMessage(unifiedQuery.error)}</p>
              <Button variant="outline" size="sm" onClick={() => void unifiedQuery.refetch()}>
                {t('retry')}
              </Button>
            </div>
          ) : enabledLayers.length > 0 && unifiedQuery.isPending && !unifiedQuery.data ? (
            <div className="space-y-3 p-4" data-testid="calendar-loading-skeleton">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-64 w-full" />
              <Skeleton className="h-48 w-full" />
            </div>
          ) : (
            <CalendarGrid
              view={view}
              anchorYmd={anchorYmd}
              todayYmd={todayYmd}
              days={range.days}
              timeZone={timeZone}
              secondaryTimeZone={effectiveSecondaryTz}
              workingHours={workingHours}
              holidays={holidays}
              items={items}
              teammates={teammateOverlays}
              canCreateEvent={canEditCalendar}
              canEditEvent={canEditCalendar}
              onCreateRange={(selection) => openCreateEventModal(selection)}
              onMoveItem={(item, next) => handleDragTimeChange('move', item, next)}
              onResizeItem={(item, next) => handleDragTimeChange('resize', item, next)}
              onSelectItem={setSelectedItem}
              onSelectDay={(ymd) => {
                setRouteSearch({
                  date: ymd,
                  ...(view === 'month' ? { view: 'day' } : {}),
                });
              }}
            />
          )}
        </div>
      </div>

      {/* Mobile Filter & Mini-Calendar Sheet (wide enough for 7 x 44px mini-month touch targets on 375px) */}
      <Sheet open={mobileFiltersOpen} onOpenChange={setMobileFiltersOpen}>
        <SheetContent side="left" closeLabel={t('filtersSheetClose')} className="w-[min(96vw,348px)] max-w-none">
          <SheetHeader>
            <SheetTitle>{t('filtersSheetTitle')}</SheetTitle>
          </SheetHeader>
          <SheetBody className="overflow-y-auto p-0">{sidebarNode}</SheetBody>
        </SheetContent>
      </Sheet>

      {/* Event detail dialog */}
      <CalendarEventPopover
        slug={slug}
        item={selectedItem}
        timeZone={timeZone}
        canEditRole={canEditCalendar}
        cancelling={cancelEventMutation.isPending}
        rsvping={rsvpEventMutation.isPending}
        onEdit={openEditEventModal}
        onCancel={(eventId) => cancelEventMutation.mutate(eventId)}
        onRsvp={(eventId, rsvpStatus) => rsvpEventMutation.mutate({ eventId, rsvpStatus })}
        onClose={() => setSelectedItem(null)}
      />

      {/* Create / edit internal event dialog (#13257) */}
      <CalendarEventModal
        open={eventModalDraft !== null}
        draft={eventModalDraft}
        timeZone={timeZone}
        currentUserId={userId}
        members={orgQuery.data?.members ?? []}
        connections={connectionsQuery.data ?? []}
        saving={addEventMutation.isPending || updateEventMutation.isPending}
        onClose={() => setEventModalDraft(null)}
        onSubmit={handleSubmitEventModal}
      />
    </div>
  );
}
