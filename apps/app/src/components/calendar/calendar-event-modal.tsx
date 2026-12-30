// SPDX-License-Identifier: AGPL-3.0-only
// Accessible create/edit modal for internal calendar events (Unified Calendar Slice 2, #13257):
// supports title, all-day toggle, start/end date & time, optional validated join URL,
// internal org-member attendee picker, and an unchecked-by-default Google Calendar write-back toggle
// with explicit human confirmation copy. Works 100% with AI off.
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CALENDAR_EVENT_MAX_ATTENDEES,
  CALENDAR_EVENT_MAX_DAYS,
  safeCalendarJoinUrl,
  type CalendarConnectionView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import {
  addDaysYmd,
  localWallTimeUtcIso,
  parseYmd,
  zonedPartsOf,
} from './calendar-layout.ts';

export interface CalendarOrgMemberOption {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly role: string;
}

export interface CalendarEventModalDraft {
  readonly mode: 'create' | 'edit';
  readonly eventId?: string | undefined;
  readonly kind?: 'manual' | 'time_off' | undefined;
  readonly eventTimeZone?: string | undefined;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly allDay: boolean;
  readonly joinUrl: string;
  readonly syncExternal: boolean;
  readonly attendeeUserIds: readonly string[];
  readonly preserveMetadata?: boolean | undefined;
}

export interface CalendarEventModalSubmit {
  readonly mode: 'create' | 'edit';
  readonly eventId?: string | undefined;
  readonly title: string | null;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeZone: string;
  readonly allDay: boolean;
  readonly joinUrl?: string | null | undefined;
  readonly syncExternal: boolean;
  readonly conference?: boolean | undefined;
  readonly attendeeUserIds: readonly string[];
  readonly preserveMetadata?: boolean | undefined;
}

export interface CalendarEventModalProps {
  readonly open: boolean;
  readonly draft: CalendarEventModalDraft | null;
  readonly timeZone: string;
  readonly currentUserId?: string | undefined;
  readonly members: readonly CalendarOrgMemberOption[];
  readonly connections: readonly CalendarConnectionView[];
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (values: CalendarEventModalSubmit) => void;
}

const DAY_MS = 86_400_000;

function formatHm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function parseHm(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function deriveFormFields(draft: CalendarEventModalDraft, timeZone: string) {
  const startDateObj = new Date(draft.startsAt);
  const endDateObj = new Date(draft.endsAt);
  const startParts = zonedPartsOf(Number.isNaN(startDateObj.getTime()) ? new Date() : startDateObj, timeZone);
  const endParts = zonedPartsOf(Number.isNaN(endDateObj.getTime()) ? new Date() : endDateObj, timeZone);

  let endDate = endParts.ymd;
  let endTime = formatHm(endParts.hour, endParts.minute);
  if (draft.allDay && endParts.hour === 0 && endParts.minute === 0 && endParts.ymd > startParts.ymd) {
    endDate = addDaysYmd(endParts.ymd, -1);
    endTime = '17:00';
  }
  return {
    title: draft.title,
    allDay: draft.allDay,
    startDate: startParts.ymd,
    startTime: formatHm(startParts.hour, startParts.minute),
    endDate,
    endTime,
    joinUrl: draft.joinUrl,
    syncExternal: draft.mode === 'create' ? false : draft.syncExternal,
    attendeeUserIds: [...draft.attendeeUserIds],
  };
}

export function CalendarEventModal({
  open,
  draft,
  timeZone,
  currentUserId,
  members,
  connections,
  saving,
  onClose,
  onSubmit,
}: CalendarEventModalProps) {
  const t = useTranslations('calendarScreen');
  const idPrefix = useId();

  const [title, setTitle] = useState('');
  const [allDay, setAllDay] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('09:00');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('10:00');
  const [joinUrl, setJoinUrl] = useState('');
  const [syncExternal, setSyncExternal] = useState(false);
  const [conference, setConference] = useState(false);
  const [syncAutoEnabledByMeet, setSyncAutoEnabledByMeet] = useState(false);
  const [attendeeIds, setAttendeeIds] = useState<string[]>([]);
  const [memberFilter, setMemberFilter] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);

  const effectiveAllDayZone = draft?.allDay && draft.eventTimeZone ? draft.eventTimeZone : timeZone;

  useEffect(() => {
    if (!open || !draft) return;
    const fields = deriveFormFields(draft, effectiveAllDayZone);
    setTitle(fields.title);
    setAllDay(fields.allDay);
    setStartDate(fields.startDate);
    setStartTime(fields.startTime);
    setEndDate(fields.endDate);
    setEndTime(fields.endTime);
    setJoinUrl(fields.joinUrl);
    setSyncExternal(fields.syncExternal);
    setConference(false);
    setSyncAutoEnabledByMeet(false);
    setAttendeeIds(fields.attendeeUserIds);
    setMemberFilter('');
    setErrorText(null);
  }, [open, draft, effectiveAllDayZone]);

  const initialAttendeeSet = useMemo(
    () => new Set(draft?.attendeeUserIds ?? []),
    [draft],
  );

  const invitableMembers = useMemo(
    () =>
      members
        .filter((m) => m.userId !== currentUserId && (m.role !== 'viewer' || initialAttendeeSet.has(m.userId)))
        .sort((a, b) => (a.displayName ?? a.email).localeCompare(b.displayName ?? b.email)),
    [members, currentUserId, initialAttendeeSet],
  );

  const filteredMembers = useMemo(() => {
    const q = memberFilter.trim().toLowerCase();
    if (!q) return invitableMembers;
    return invitableMembers.filter(
      (m) => (m.displayName ?? '').toLowerCase().includes(q) || m.email.toLowerCase().includes(q),
    );
  }, [invitableMembers, memberFilter]);

  const isTimeOff = draft?.kind === 'time_off';
  const preserveMetadata = draft?.preserveMetadata === true;
  const activeExternalConnections = useMemo(
    () => connections.filter((c) => c.provider === 'google' && c.status === 'active'),
    [connections],
  );
  const hasWritableExternalConnection = useMemo(
    () => activeExternalConnections.some((c) => c.writeBack && c.canWriteBack),
    [activeExternalConnections],
  );
  const showExternalSyncSection = !isTimeOff && !preserveMetadata && (activeExternalConnections.length > 0 || syncExternal);
  const showConferenceSection = draft?.mode === 'create' && !isTimeOff && !preserveMetadata;
  const hasCustomJoinUrl = joinUrl.trim().length > 0;
  const canRequestConference = hasWritableExternalConnection && !hasCustomJoinUrl;

  const selectedSet = useMemo(() => new Set(attendeeIds), [attendeeIds]);

  const toggleAttendee = (userId: string) => {
    setAttendeeIds((prev) => {
      if (prev.includes(userId)) return prev.filter((id) => id !== userId);
      if (prev.length >= CALENDAR_EVENT_MAX_ATTENDEES) return prev;
      return [...prev, userId];
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    setErrorText(null);

    if (!parseYmd(startDate) || !parseYmd(endDate)) {
      setErrorText(t('modal.invalidDateError'));
      return;
    }

    const submitTimeZone = allDay ? effectiveAllDayZone : timeZone;
    let startsAtIso: string;
    let endsAtIso: string;
    if (allDay) {
      if (endDate < startDate) {
        setErrorText(t('modal.endAfterStartError'));
        return;
      }
      startsAtIso = localWallTimeUtcIso(startDate, 0, submitTimeZone);
      endsAtIso = localWallTimeUtcIso(addDaysYmd(endDate, 1), 0, submitTimeZone);
    } else {
      const startMin = parseHm(startTime);
      const endMin = parseHm(endTime);
      if (startMin === null || endMin === null) {
        setErrorText(t('modal.invalidTimeError'));
        return;
      }
      startsAtIso = localWallTimeUtcIso(startDate, startMin, submitTimeZone);
      endsAtIso = localWallTimeUtcIso(endDate, endMin, submitTimeZone);
    }

    const startMs = Date.parse(startsAtIso);
    const endMs = Date.parse(endsAtIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      setErrorText(t('modal.endAfterStartError'));
      return;
    }
    if (endMs - startMs > CALENDAR_EVENT_MAX_DAYS * DAY_MS) {
      setErrorText(t('modal.maxDaysError', { days: String(CALENDAR_EVENT_MAX_DAYS) }));
      return;
    }

    const trimmedJoin = joinUrl.trim();
    const initialJoin = draft.joinUrl.trim();
    const joinUrlUnchangedOnEdit = draft.mode === 'edit' && trimmedJoin === initialJoin;
    let normalizedJoin: string | null = null;
    if (!joinUrlUnchangedOnEdit && trimmedJoin.length > 0) {
      normalizedJoin = safeCalendarJoinUrl(trimmedJoin);
      if (!normalizedJoin) {
        setErrorText(t('modal.invalidJoinUrlError'));
        return;
      }
    }

    const trimmedTitle = title.trim();
    onSubmit({
      mode: draft.mode,
      eventId: draft.eventId,
      title: trimmedTitle.length > 0 ? trimmedTitle : null,
      startsAt: startsAtIso,
      endsAt: endsAtIso,
      timeZone: submitTimeZone,
      allDay,
      ...(joinUrlUnchangedOnEdit ? {} : { joinUrl: normalizedJoin }),
      syncExternal: isTimeOff
        ? false
        : draft.mode === 'edit'
          ? syncExternal
          : hasWritableExternalConnection && syncExternal,
      ...(draft.mode === 'create' &&
      !isTimeOff &&
      !preserveMetadata &&
      hasWritableExternalConnection &&
      normalizedJoin === null &&
      syncExternal &&
      conference
        ? { conference: true }
        : {}),
      attendeeUserIds: attendeeIds,
      ...(preserveMetadata ? { preserveMetadata: true } : {}),
    });
  };

  return (
    <Dialog open={open && draft !== null} onOpenChange={(nextOpen) => { if (!nextOpen && !saving) onClose(); }}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        closeLabel={t('modal.cancel')}
        data-testid="calendar-event-modal"
      >
        {draft && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>
                {draft.mode === 'edit' ? t('modal.editTitle') : t('modal.createTitle')}
              </DialogTitle>
              <DialogDescription>
                {t('modal.timeZoneHint', { zone: allDay ? effectiveAllDayZone : timeZone })}
              </DialogDescription>
            </DialogHeader>

            {errorText && (
              <div
                role="alert"
                data-testid="calendar-event-modal-error"
                className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {errorText}
              </div>
            )}

            {/* Title */}
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-title`}>{t('modal.titleLabel')}</Label>
              <Input
                id={`${idPrefix}-title`}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={200}
                placeholder={t('modal.titlePlaceholder')}
                data-testid="calendar-event-title-input"
              />
            </div>

            {/* All-day switch */}
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
              <Label htmlFor={`${idPrefix}-allday`} className="cursor-pointer text-sm font-medium">
                {t('modal.allDayLabel')}
              </Label>
              <Switch
                id={`${idPrefix}-allday`}
                checked={allDay}
                onCheckedChange={(checked) => {
                  setAllDay(checked);
                  if (checked) {
                    if (endDate < startDate) {
                      setEndDate(startDate);
                    }
                  } else if (draft?.allDay && effectiveAllDayZone !== timeZone) {
                    const startObj = new Date(draft.startsAt);
                    const endObj = new Date(draft.endsAt);
                    const sp = zonedPartsOf(Number.isNaN(startObj.getTime()) ? new Date() : startObj, timeZone);
                    const ep = zonedPartsOf(Number.isNaN(endObj.getTime()) ? new Date() : endObj, timeZone);
                    setStartDate(sp.ymd);
                    setStartTime(formatHm(sp.hour, sp.minute));
                    setEndDate(ep.ymd);
                    setEndTime(formatHm(ep.hour, ep.minute));
                  } else if (startTime === '00:00' && (endTime === '00:00' || endTime === '17:00')) {
                    setStartTime('09:00');
                    setEndTime('10:00');
                  }
                }}
                data-testid="calendar-event-allday-switch"
              />
            </div>

            {/* Date & Time inputs */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-start-date`}>{t('modal.startDateLabel')}</Label>
                <Input
                  id={`${idPrefix}-start-date`}
                  type="date"
                  value={startDate}
                  onChange={(e) => {
                    const nextStart = e.target.value;
                    setStartDate(nextStart);
                    if (nextStart && endDate && endDate < nextStart) {
                      setEndDate(nextStart);
                    }
                  }}
                  required
                  data-testid="calendar-event-start-date"
                />
              </div>
              {!allDay && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-start-time`}>{t('modal.startTimeLabel')}</Label>
                  <Input
                    id={`${idPrefix}-start-time`}
                    type="time"
                    step={900}
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    required
                    data-testid="calendar-event-start-time"
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-end-date`}>{t('modal.endDateLabel')}</Label>
                <Input
                  id={`${idPrefix}-end-date`}
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  required
                  data-testid="calendar-event-end-date"
                />
              </div>
              {!allDay && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-end-time`}>{t('modal.endTimeLabel')}</Label>
                  <Input
                    id={`${idPrefix}-end-time`}
                    type="time"
                    step={900}
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    required
                    data-testid="calendar-event-end-time"
                  />
                </div>
              )}
            </div>

            {/* Optional Join URL */}
            {!preserveMetadata && (
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-join-url`}>{t('modal.joinUrlLabel')}</Label>
                <Input
                  id={`${idPrefix}-join-url`}
                  type="url"
                  value={joinUrl}
                  onChange={(e) => {
                    const nextUrl = e.target.value;
                    setJoinUrl(nextUrl);
                    if (nextUrl.trim().length > 0 && conference) {
                      setConference(false);
                      if (syncAutoEnabledByMeet) {
                        setSyncExternal(false);
                        setSyncAutoEnabledByMeet(false);
                      }
                    }
                  }}
                  placeholder={t('modal.joinUrlPlaceholder')}
                  maxLength={2048}
                  data-testid="calendar-event-join-url-input"
                />
              </div>
            )}

            {/* Google Meet conference creation toggle (create mode only; backed by kernel.calendar.event.add conference flag) */}
            {showConferenceSection && (
              <div
                className="rounded-lg border border-border bg-muted/25 p-3"
                data-testid="calendar-event-conference-section"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <Label
                      htmlFor={`${idPrefix}-conference`}
                      className={`flex items-center gap-1.5 text-sm font-medium text-foreground ${canRequestConference ? 'cursor-pointer' : 'cursor-not-allowed opacity-70'}`}
                    >
                      <ProjectIcon name="video" className="size-3.5 text-primary" />
                      <span>{t('modal.conferenceLabel')}</span>
                    </Label>
                    <p id={`${idPrefix}-conference-hint`} className="text-xs leading-relaxed text-muted-foreground">
                      {!hasWritableExternalConnection
                        ? activeExternalConnections.length > 0
                          ? t('modal.conferenceNeedsWriteBackScope')
                          : t('modal.conferenceNeedsGoogleConnect')
                        : hasCustomJoinUrl
                          ? t('modal.conferenceCustomLinkHint')
                          : t('modal.conferenceEnabledHint')}
                    </p>
                  </div>
                  <Switch
                    id={`${idPrefix}-conference`}
                    aria-describedby={`${idPrefix}-conference-hint`}
                    checked={canRequestConference && conference}
                    disabled={!canRequestConference}
                    onCheckedChange={(checked) => {
                      setConference(checked);
                      if (checked) {
                        if (!syncExternal) {
                          setSyncExternal(true);
                          setSyncAutoEnabledByMeet(true);
                        }
                      } else if (syncAutoEnabledByMeet) {
                        setSyncExternal(false);
                        setSyncAutoEnabledByMeet(false);
                      }
                    }}
                    data-testid="calendar-event-conference-switch"
                  />
                </div>
              </div>
            )}

            {/* Internal org-member attendee picker */}
            {!preserveMetadata && invitableMembers.length > 0 && (
              <div className="space-y-2" data-testid="calendar-event-attendees-section">
                <div className="flex items-center justify-between gap-2">
                  {invitableMembers.length > 6 ? (
                    <Label htmlFor={`${idPrefix}-member-filter`} className="flex items-center gap-1.5">
                      <ProjectIcon name="users" className="size-3.5 text-muted-foreground" />
                      <span>{t('modal.attendeesLabel')}</span>
                    </Label>
                  ) : (
                    <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <ProjectIcon name="users" className="size-3.5 text-muted-foreground" />
                      <span>{t('modal.attendeesLabel')}</span>
                    </span>
                  )}
                  {attendeeIds.length > 0 && (
                    <Badge variant="secondary" className="text-xs tabular-nums">
                      {t('modal.attendeesSelectedCount', { count: String(attendeeIds.length) })}
                    </Badge>
                  )}
                </div>
                {invitableMembers.length > 6 && (
                  <Input
                    id={`${idPrefix}-member-filter`}
                    type="search"
                    value={memberFilter}
                    onChange={(e) => setMemberFilter(e.target.value)}
                    placeholder={t('modal.attendeesSearchPlaceholder')}
                    data-testid="calendar-event-attendees-search"
                  />
                )}
                <div
                  className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-border p-1.5"
                  data-testid="calendar-event-attendees-list"
                >
                  {filteredMembers.length === 0 ? (
                    <p className="px-2 py-2 text-xs text-muted-foreground">{t('modal.attendeesEmpty')}</p>
                  ) : (
                    filteredMembers.map((member) => {
                      const checked = selectedSet.has(member.userId);
                      const memberName = member.displayName?.trim() || member.email;
                      return (
                        <label
                          key={member.userId}
                          className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted/60 max-md:min-h-11"
                          data-testid={`calendar-event-attendee-${member.userId}`}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => toggleAttendee(member.userId)}
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">{memberName}</p>
                            {member.displayName && (
                              <p className="truncate text-xs text-muted-foreground">{member.email}</p>
                            )}
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* Opt-in Google Calendar write-back toggle (unchecked by default on create) */}
            {showExternalSyncSection && (
              <div
                className="rounded-lg border border-border bg-muted/25 p-3"
                data-testid="calendar-event-sync-external-section"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <Label
                      htmlFor={`${idPrefix}-sync-external`}
                      className="cursor-pointer text-sm font-medium text-foreground"
                    >
                      {t('modal.syncExternalLabel')}
                    </Label>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {hasWritableExternalConnection
                        ? t('modal.syncExternalConfirmCopy')
                        : t('modal.syncExternalNeedsScopeHint')}
                    </p>
                  </div>
                  <Switch
                    id={`${idPrefix}-sync-external`}
                    checked={syncExternal}
                    disabled={!hasWritableExternalConnection && !syncExternal}
                    onCheckedChange={(checked) => {
                      setSyncExternal(checked);
                      setSyncAutoEnabledByMeet(false);
                      if (!checked) setConference(false);
                    }}
                    data-testid="calendar-event-sync-external-switch"
                  />
                </div>
              </div>
            )}

            <DialogFooter className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                disabled={saving}
                onClick={onClose}
                data-testid="calendar-event-modal-cancel"
              >
                {t('modal.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="max-md:min-h-11"
                disabled={saving}
                data-testid="calendar-event-modal-submit"
              >
                {saving
                  ? t('modal.saving')
                  : draft.mode === 'edit'
                    ? t('modal.saveChanges')
                    : t('modal.createSubmit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
