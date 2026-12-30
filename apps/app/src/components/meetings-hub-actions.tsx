// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub quick-action grid & dialogs (Start Instant Meeting, Schedule Meeting, Join by Link,
// AI Minutes; Epic #13354, Refs #13501). Displays live provider connection badges
// (Google Meet, Zoom, Microsoft Teams, Manual link, and Sandbox when enabled), auto-generates
// real conference links for connected providers, and offers 1-click OAuth connect/reconnect or
// manual-link / Ludy calendar card fallback with zero errors under defaults.
// Preserves the Vy-only conversational boundary (DESIGN.md 1.1) and works 100% with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CALENDAR_EVENT_MAX_ATTENDEES,
  CALENDAR_EVENT_MAX_DAYS,
  DEFAULT_TIME_ZONE,
  safeMeetingHubHttpsUrl,
  type CalendarConnectionView,
  type MeetingHubJoinByLinkResult,
  type MeetingHubProvider,
  type MeetingHubScheduleResult,
  type MeetingHubStartInstantResult,
  type MeetingPlatformConnectProvider,
  type MeetingPlatformConnectionView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { adminConsentLink, rememberAdminLink } from '../lib/calendar-oauth.ts';
import {
  classifyHubError,
  defaultScheduleFields,
  isConnectableProvider,
  parseSafeHubAuthorizeUrl,
  pickDefaultHubProvider,
  resolveHubProviderOptions,
  validateJoinByLinkInput,
  validateManualJoinUrlInput,
  validateScheduleWindow,
  type HubProviderBadgeStatus,
  type HubProviderOption,
} from '../lib/meetings-hub-dialog.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { toast } from '../lib/toast.ts';
import { meetingsInstalled } from './linked-meetings.tsx';
import { ErrorText } from './ui.tsx';

export interface MeetingsHubMemberOption {
  readonly userId: string;
  readonly role?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly displayName?: string | null | undefined;
  readonly email?: string | null | undefined;
}

export interface MeetingsHubQuickActionsBarProps {
  readonly slug: string;
  readonly orgRole?: string | undefined;
  readonly currentUserId?: string | null | undefined;
  readonly members?: readonly MeetingsHubMemberOption[] | undefined;
  /** What sits beside the grid. It gets the opener of the schedule dialog, or null for a member who may only read. */
  readonly aside?: ((openSchedule: (() => void) | null) => ReactNode) | undefined;
  /** Optional controlled dialog state so callers such as /meetings can open dialogs from a compact overflow menu (#14037). */
  readonly dialogMode?: HubDialogMode | undefined;
  readonly onDialogModeChange?: ((mode: HubDialogMode) => void) | undefined;
  /** When true, hides the 4-tile grid and renders only the dialogs (used by compact /meetings header menu). */
  readonly hideGrid?: boolean | undefined;
}

// The look of one tile of the grid: a full-width outline button with its label over one line of help.
const TILE_CLASS = 'h-auto max-md:min-h-11 w-full flex-col items-start justify-start gap-0.5 whitespace-normal px-3 py-2.5 text-left';

function TileText({ label, hint }: { label: string; hint: string }) {
  return (
    <>
      <span className="block">{label}</span>
      <span className="block text-xs font-normal text-muted-foreground">{hint}</span>
    </>
  );
}

export type HubDialogMode = 'instant' | 'schedule' | 'join' | null;

type CreatedOutcome =
  | { readonly kind: 'instant'; readonly result: MeetingHubStartInstantResult }
  | { readonly kind: 'schedule'; readonly result: MeetingHubScheduleResult }
  | { readonly kind: 'join'; readonly result: MeetingHubJoinByLinkResult };

const DURATION_CHOICES = [15, 30, 45, 60, 90, 120] as const;

function badgeVariantForStatus(status: HubProviderBadgeStatus): 'success' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'ready':
      return 'success';
    case 'calendar_fallback':
    case 'manual':
      return 'secondary';
    case 'reconnect_required':
      return 'destructive';
    case 'not_connected':
    case 'unavailable':
      return 'outline';
  }
}

function browserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.length > 0 && tz.length <= 64) return tz;
  } catch {
    // Fall back to default Vietnam time zone when Intl is restricted.
  }
  return DEFAULT_TIME_ZONE;
}

function memberDisplayName(member: MeetingsHubMemberOption): string {
  const label = member.displayName?.trim() || member.name?.trim() || member.email?.trim() || member.userId;
  return label;
}

function invalidateMeetingsHubQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.today.facts.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.calendar.key() });
}

function isSandboxChannelEnabled(): boolean {
  try {
    return Boolean(getConfig()?.channels?.sandbox);
  } catch {
    return false;
  }
}

interface ProviderPickerProps {
  readonly slug: string;
  readonly options: readonly HubProviderOption[];
  readonly selected: MeetingHubProvider;
  readonly loading: boolean;
  readonly onSelect: (provider: MeetingHubProvider) => void;
  readonly onConnect: (provider: MeetingPlatformConnectProvider) => void;
  readonly connectingProvider: MeetingPlatformConnectProvider | null;
  readonly onCloseDialog: () => void;
  readonly radioGroupId: string;
}

function HubProviderPicker({
  slug,
  options,
  selected,
  loading,
  onSelect,
  onConnect,
  connectingProvider,
  onCloseDialog,
  radioGroupId,
}: ProviderPickerProps) {
  const t = useTranslations('meetings.hub');
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const current = options.find((o) => o.provider === selected) ?? options[options.length - 1];
  const connectableCurrentProvider: MeetingPlatformConnectProvider | null =
    current && current.canConnect && isConnectableProvider(current.provider) ? current.provider : null;
  const providerLabel = (provider: MeetingHubProvider) => t(`providers.${provider}`);

  const handleRadioKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (options.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % options.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + options.length) % options.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = options.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const target = options[nextIndex];
    if (!target) return;
    onSelect(target.provider);
    optionRefs.current[nextIndex]?.focus();
  };

  const hintText = useMemo(() => {
    if (!current) return '';
    switch (current.status) {
      case 'ready':
        return current.accountLabel
          ? t('providerHint.ready', { account: current.accountLabel })
          : t('providerHint.readyNoAccount');
      case 'calendar_fallback':
        return t('providerHint.calendar_fallback');
      case 'reconnect_required':
        return current.reconnectReason === 'expired'
          ? t('providerHint.reconnectExpired')
          : t('providerHint.reconnectScope');
      case 'not_connected':
        return t('providerHint.notConnected', { provider: providerLabel(current.provider) });
      case 'unavailable':
        return t('providerHint.unavailable', { provider: providerLabel(current.provider) });
      case 'manual':
        return t('providerHint.manual');
    }
  }, [current, t]);

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <Label id={radioGroupId} className="text-sm font-medium text-foreground">
          {t('providerLabel')}
        </Label>
        {loading && (
          <span role="status" aria-live="polite" className="text-xs text-subtle-foreground">
            {t('providersLoading')}
          </span>
        )}
      </div>
      <div
        role="radiogroup"
        aria-labelledby={radioGroupId}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        data-testid="meetings-hub-provider-picker"
      >
        {options.map((opt, index) => {
          const isSelected = opt.provider === selected;
          const isConnecting = connectingProvider === opt.provider;
          return (
            <button
              key={opt.provider}
              ref={(el) => {
                optionRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={isSelected}
              tabIndex={isSelected ? 0 : -1}
              data-testid={`meetings-hub-provider-${opt.provider}`}
              data-provider-status={opt.status}
              onClick={() => onSelect(opt.provider)}
              onKeyDown={(e) => handleRadioKeyDown(index, e)}
              className={`flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
                isSelected
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border bg-card text-foreground hover:bg-muted/50'
              }`}
            >
              <span className="min-w-0 truncate font-medium">
                {isConnecting ? t('connecting') : providerLabel(opt.provider)}
              </span>
              <Badge variant={badgeVariantForStatus(opt.status)} className="shrink-0">
                {t(`providerStatus.${opt.status}`)}
              </Badge>
            </button>
          );
        })}
      </div>

      {current && !loading && (
        <div
          className={`rounded-lg border px-3 py-2.5 text-xs ${
            current.status === 'reconnect_required' || current.status === 'not_connected'
              ? 'border-border bg-muted/40 text-foreground'
              : 'border-border/70 bg-muted/20 text-subtle-foreground'
          }`}
          data-testid="meetings-hub-provider-callout"
        >
          <p>{hintText}</p>
          {(current.status === 'not_connected' || current.status === 'reconnect_required' || current.status === 'unavailable') && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {connectableCurrentProvider !== null && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={connectingProvider !== null}
                  onClick={() => onConnect(connectableCurrentProvider)}
                  data-testid={`meetings-hub-connect-${connectableCurrentProvider}`}
                  className="max-md:min-h-11"
                >
                  {connectingProvider === connectableCurrentProvider
                    ? t('connecting')
                    : current.status === 'reconnect_required'
                      ? t('reconnectNow', { provider: providerLabel(connectableCurrentProvider) })
                      : t('connectNow', { provider: providerLabel(connectableCurrentProvider) })}
                </Button>
              )}
              {connectableCurrentProvider === null && (
                <Link
                  to="/$slug/settings/security"
                  params={{ slug }}
                  hash="meeting-platforms"
                  onClick={onCloseDialog}
                  data-testid="meetings-hub-open-settings"
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11' })}
                >
                  {t('openSettings')}
                </Link>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onSelect('manual')}
                data-testid="meetings-hub-switch-manual"
                className="max-md:min-h-11"
              >
                {t('useManualFallback')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface CreatedOutcomePanelProps {
  readonly slug: string;
  readonly outcome: CreatedOutcome;
  readonly onDone: () => void;
}

function CreatedOutcomePanel({ slug, outcome, onDone }: CreatedOutcomePanelProps) {
  const t = useTranslations('meetings.hub');
  const [copied, setCopied] = useState(false);
  const [copyAnnouncement, setCopyAnnouncement] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const rawJoinUrl = outcome.result.joinUrl;
  const safeJoinHref = rawJoinUrl ? safeMeetingHubHttpsUrl(rawJoinUrl) : null;
  const meetingId = outcome.result.meetingId;
  const calendarEventId =
    outcome.kind === 'join' ? outcome.result.calendarEventId : outcome.result.calendarEvent.id;
  const conferencePending = outcome.kind === 'schedule' && outcome.result.conferencePending;
  const isLudyCard =
    (outcome.kind === 'instant' || outcome.kind === 'schedule') && outcome.result.fallbackMode === 'ludy_card';

  const heading =
    outcome.kind === 'instant'
      ? t('created.instantTitle')
      : outcome.kind === 'schedule'
        ? t('created.scheduleTitle')
        : t('created.joinTitle');

  const handleCopy = async () => {
    if (!safeJoinHref) return;
    try {
      await navigator.clipboard.writeText(safeJoinHref);
      setCopied(true);
      setCopyAnnouncement(t('created.copiedStatus'));
      toast(t('created.copiedStatus'), 'success');
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyAnnouncement(t('created.copyFailed'));
    }
  };

  return (
    <div className="space-y-4" data-testid="meetings-hub-created-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium text-foreground">{heading}</p>
          {safeJoinHref && (
            <p className="truncate font-mono text-xs text-subtle-foreground" data-testid="meetings-hub-created-url">
              {safeJoinHref}
            </p>
          )}
          {!safeJoinHref && conferencePending && (
            <p className="text-xs text-subtle-foreground">{t('created.calendarPendingHint')}</p>
          )}
          {!safeJoinHref && !conferencePending && isLudyCard && (
            <p className="text-xs text-subtle-foreground">{t('created.ludyCardHint')}</p>
          )}
        </div>
        <Badge variant="success" className="shrink-0">
          {t(`providers.${outcome.result.meetingProvider}`)}
        </Badge>
      </div>

      {copyAnnouncement && (
        <p role="status" aria-live="polite" className="text-xs text-subtle-foreground">
          {copyAnnouncement}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {safeJoinHref && (
          <Button
            type="button"
            variant="outline"
            onClick={() => void handleCopy()}
            data-testid="meetings-hub-copy-link"
            className="max-md:min-h-11"
          >
            {copied ? t('created.copiedLink') : t('created.copyLink')}
          </Button>
        )}
        {safeJoinHref && (
          <a
            href={safeJoinHref}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonVariants({ variant: 'secondary', className: 'max-md:min-h-11' })}
            data-testid="meetings-hub-open-link"
          >
            {t('created.openMeeting')}
          </a>
        )}
        {meetingId && (
          <Link
            to="/$slug/meetings/$id"
            params={{ slug, id: meetingId }}
            onClick={onDone}
            className={buttonVariants({ variant: 'outline', className: 'max-md:min-h-11' })}
            data-testid="meetings-hub-open-minutes"
          >
            {t('created.openMinutes')}
          </Link>
        )}
        {!meetingId && (
          <Link
            to="/$slug/meetings/record"
            params={{ slug }}
            search={calendarEventId ? { calendarEventId } : {}}
            onClick={onDone}
            className={buttonVariants({ variant: 'outline', className: 'max-md:min-h-11' })}
            data-testid="meetings-hub-open-record"
          >
            {t('created.openRecord')}
          </Link>
        )}
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} className="max-md:min-h-11">
          {t('created.done')}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function MeetingsHubQuickActionsBar({
  slug,
  orgRole,
  currentUserId,
  members = [],
  aside,
  dialogMode,
  onDialogModeChange,
  hideGrid = false,
}: MeetingsHubQuickActionsBarProps) {
  const t = useTranslations('meetings.hub');
  const locale = useLocale();
  const meetingsOn = meetingsInstalled();
  const canCreate = orgRole === 'owner' || orgRole === 'admin' || orgRole === 'member';
  const language: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';

  const [internalActiveDialog, setInternalActiveDialog] = useState<HubDialogMode>(null);
  const activeDialog = dialogMode !== undefined ? dialogMode : internalActiveDialog;
  const setActiveDialog = (mode: HubDialogMode) => {
    if (dialogMode === undefined) setInternalActiveDialog(mode);
    onDialogModeChange?.(mode);
  };
  const [outcome, setOutcome] = useState<CreatedOutcome | null>(null);
  const [formError, setFormError] = useState<unknown>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [connectingProvider, setConnectingProvider] = useState<MeetingPlatformConnectProvider | null>(null);
  const mountedRef = useRef(true);
  const activeDialogRef = useRef<HubDialogMode>(null);
  const slugRef = useRef(slug);
  const connectSeqRef = useRef(0);
  const dialogSessionRef = useRef(0);
  const prevControlledDialogRef = useRef<HubDialogMode>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeDialogRef.current = activeDialog;
  }, [activeDialog]);

  useEffect(() => {
    slugRef.current = slug;
  }, [slug]);

  // Instant meeting form state (autoAttachMinutes defaults off so recording consent is explicit when opted in)
  const [instantTitle, setInstantTitle] = useState('');
  const [instantDuration, setInstantDuration] = useState<number>(60);
  const [instantProvider, setInstantProvider] = useState<MeetingHubProvider>('manual');
  const [instantProviderTouched, setInstantProviderTouched] = useState(false);
  const [instantManualUrl, setInstantManualUrl] = useState('');
  const [instantAutoMinutes, setInstantAutoMinutes] = useState(false);
  const [instantConsentConfirmed, setInstantConsentConfirmed] = useState(false);

  // Schedule meeting form state
  const timeZone = useMemo(() => browserTimeZone(), []);
  const [scheduleTitle, setScheduleTitle] = useState('');
  const [scheduleDates, setScheduleDates] = useState(() => defaultScheduleFields(new Date(), timeZone));
  const [scheduleProvider, setScheduleProvider] = useState<MeetingHubProvider>('manual');
  const [scheduleProviderTouched, setScheduleProviderTouched] = useState(false);
  const [scheduleManualUrl, setScheduleManualUrl] = useState('');
  const [scheduleAutoMinutes, setScheduleAutoMinutes] = useState(false);
  const [scheduleConsentConfirmed, setScheduleConsentConfirmed] = useState(false);
  const [scheduleAttendees, setScheduleAttendees] = useState<string[]>([]);

  // Join by link form state
  const [joinUrlInput, setJoinUrlInput] = useState('');
  const [joinTitle, setJoinTitle] = useState('');
  const [joinAutoMinutes, setJoinAutoMinutes] = useState(false);
  const [joinConsentConfirmed, setJoinConsentConfirmed] = useState(false);

  const instantGroupId = useId();
  const scheduleGroupId = useId();
  const instantTitleId = useId();
  const instantDurationId = useId();
  const instantManualUrlId = useId();
  const instantAutoId = useId();
  const instantConsentId = useId();
  const scheduleTitleId = useId();
  const scheduleStartDateId = useId();
  const scheduleStartTimeId = useId();
  const scheduleEndDateId = useId();
  const scheduleEndTimeId = useId();
  const scheduleManualUrlId = useId();
  const scheduleAutoId = useId();
  const scheduleConsentId = useId();
  const joinUrlId = useId();
  const joinTitleId = useId();
  const joinAutoId = useId();
  const joinConsentId = useId();

  const providerDialogOpen = activeDialog === 'instant' || activeDialog === 'schedule';

  // Fetch provider connection states lazily only when a conference dialog opens so MeetingsPage mount stays zero-overhead.
  const connectionsQuery = useQuery({
    ...orpc.meetingPlatform.connections.queryOptions(),
    enabled: meetingsOn && canCreate && providerDialogOpen,
  });
  const offeredProvidersQuery = useQuery({
    ...orpc.meetingPlatform.providers.queryOptions(),
    enabled: meetingsOn && canCreate && providerDialogOpen,
  });
  const calendarConnectionsQuery = useQuery({
    ...orpc.calendar.connections.queryOptions(),
    enabled: meetingsOn && canCreate && activeDialog === 'schedule',
  });

  const providersLoading = connectionsQuery.isLoading || offeredProvidersQuery.isLoading;
  const sandboxEnabled = isSandboxChannelEnabled();
  const connections: readonly MeetingPlatformConnectionView[] = Array.isArray(connectionsQuery.data)
    ? connectionsQuery.data
    : [];
  const offeredProviders: readonly MeetingPlatformConnectProvider[] = Array.isArray(offeredProvidersQuery.data)
    ? offeredProvidersQuery.data
    : [];
  const calendarConnections: readonly CalendarConnectionView[] = Array.isArray(calendarConnectionsQuery.data)
    ? calendarConnectionsQuery.data
    : [];

  const instantProviderOptions = useMemo(
    () =>
      resolveHubProviderOptions({
        connections,
        offeredProviders,
        calendarConnections: [],
        sandboxEnabled,
        mode: 'instant',
      }),
    [connections, offeredProviders, sandboxEnabled],
  );

  const scheduleProviderOptions = useMemo(
    () =>
      resolveHubProviderOptions({
        connections,
        offeredProviders,
        calendarConnections,
        sandboxEnabled,
        mode: 'scheduled',
      }),
    [connections, offeredProviders, calendarConnections, sandboxEnabled],
  );

  // Sync default provider automatically until the member explicitly picks one.
  useEffect(() => {
    if (activeDialog === 'instant' && !instantProviderTouched) {
      setInstantProvider(pickDefaultHubProvider(instantProviderOptions));
    }
  }, [activeDialog, instantProviderOptions, instantProviderTouched]);

  useEffect(() => {
    if (activeDialog === 'schedule' && !scheduleProviderTouched) {
      setScheduleProvider(pickDefaultHubProvider(scheduleProviderOptions));
    }
  }, [activeDialog, scheduleProviderOptions, scheduleProviderTouched]);

  const startInstantMutation = useMutation({
    mutationFn: ({ payload }: { payload: Parameters<typeof orpc.meetings.hub.startInstant.call>[0]; session: number }) =>
      orpc.meetings.hub.startInstant.call(payload),
    onSuccess: (result, vars) => {
      invalidateMeetingsHubQueries();
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(null);
      setValidationError(null);
      setOutcome({ kind: 'instant', result });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(err);
    },
  });

  const scheduleMutation = useMutation({
    mutationFn: ({ payload }: { payload: Parameters<typeof orpc.meetings.hub.schedule.call>[0]; session: number }) =>
      orpc.meetings.hub.schedule.call(payload),
    onSuccess: (result, vars) => {
      invalidateMeetingsHubQueries();
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(null);
      setValidationError(null);
      setOutcome({ kind: 'schedule', result });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(err);
    },
  });

  const joinByLinkMutation = useMutation({
    mutationFn: ({ payload }: { payload: Parameters<typeof orpc.meetings.hub.joinByLink.call>[0]; session: number }) =>
      orpc.meetings.hub.joinByLink.call(payload),
    onSuccess: (result, vars) => {
      invalidateMeetingsHubQueries();
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(null);
      setValidationError(null);
      setOutcome({ kind: 'join', result });
    },
    onError: (err, vars) => {
      if (!mountedRef.current || dialogSessionRef.current !== vars.session) return;
      setFormError(err);
    },
  });

  const startConnectFlow = async (provider: MeetingPlatformConnectProvider) => {
    if (connectingProvider !== null) return;
    const seq = ++connectSeqRef.current;
    const startedSlug = slug;
    const startedDialog = activeDialog;
    setConnectingProvider(provider);
    setFormError(null);
    setValidationError(null);
    try {
      const attempt = await orpc.meetingPlatform.connectStart.call({ provider, createMeeting: true });
      if (
        !mountedRef.current ||
        connectSeqRef.current !== seq ||
        slugRef.current !== startedSlug ||
        activeDialogRef.current !== startedDialog
      ) {
        return;
      }
      const safeUrl = parseSafeHubAuthorizeUrl(attempt?.authorizeUrl);
      const state = typeof attempt?.state === 'string' && attempt.state.trim() !== '' ? attempt.state : null;
      if (!safeUrl || !state) {
        setFormError(new Error(t('providerHint.unavailable', { provider: t(`providers.${provider}`) })));
        return;
      }
      rememberOAuthAttempt(state, startedSlug);
      const adminLink = adminConsentLink(safeUrl);
      if (adminLink) rememberAdminLink(state, adminLink);
      window.location.assign(safeUrl);
    } catch (err) {
      if (mountedRef.current && connectSeqRef.current === seq) {
        setFormError(err);
      }
    } finally {
      if (mountedRef.current && connectSeqRef.current === seq) {
        setConnectingProvider(null);
      }
    }
  };

  const resetAndClose = () => {
    connectSeqRef.current += 1;
    dialogSessionRef.current += 1;
    setActiveDialog(null);
    setOutcome(null);
    setFormError(null);
    setValidationError(null);
    setConnectingProvider(null);
  };

  const openDialog = (mode: Exclude<HubDialogMode, null>) => {
    dialogSessionRef.current += 1;
    setOutcome(null);
    setFormError(null);
    setValidationError(null);
    if (mode === 'instant') {
      setInstantTitle('');
      setInstantDuration(60);
      setInstantManualUrl('');
      setInstantAutoMinutes(false);
      setInstantConsentConfirmed(false);
      setInstantProviderTouched(false);
      setInstantProvider(pickDefaultHubProvider(instantProviderOptions));
    } else if (mode === 'schedule') {
      setScheduleTitle('');
      setScheduleDates(defaultScheduleFields(new Date(), timeZone));
      setScheduleManualUrl('');
      setScheduleAutoMinutes(false);
      setScheduleConsentConfirmed(false);
      setScheduleAttendees([]);
      setScheduleProviderTouched(false);
      setScheduleProvider(pickDefaultHubProvider(scheduleProviderOptions));
    } else {
      setJoinUrlInput('');
      setJoinTitle('');
      setJoinAutoMinutes(false);
      setJoinConsentConfirmed(false);
    }
    setActiveDialog(mode);
  };

  useEffect(() => {
    if (dialogMode && dialogMode !== prevControlledDialogRef.current) {
      dialogSessionRef.current += 1;
      setOutcome(null);
      setFormError(null);
      setValidationError(null);
      if (dialogMode === 'instant') {
        setInstantTitle('');
        setInstantDuration(60);
        setInstantManualUrl('');
        setInstantAutoMinutes(false);
        setInstantConsentConfirmed(false);
        setInstantProviderTouched(false);
        setInstantProvider(pickDefaultHubProvider(instantProviderOptions));
      } else if (dialogMode === 'schedule') {
        setScheduleTitle('');
        setScheduleDates(defaultScheduleFields(new Date(), timeZone));
        setScheduleManualUrl('');
        setScheduleAutoMinutes(false);
        setScheduleConsentConfirmed(false);
        setScheduleAttendees([]);
        setScheduleProviderTouched(false);
        setScheduleProvider(pickDefaultHubProvider(scheduleProviderOptions));
      } else {
        setJoinUrlInput('');
        setJoinTitle('');
        setJoinAutoMinutes(false);
        setJoinConsentConfirmed(false);
      }
    }
    prevControlledDialogRef.current = dialogMode ?? null;
  }, [dialogMode, instantProviderOptions, scheduleProviderOptions, timeZone]);

  const handleInstantSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setValidationError(null);

    const selectedOption = instantProviderOptions.find((o) => o.provider === instantProvider);
    let manualUrl: string | null | undefined;
    if (instantProvider === 'manual') {
      const checked = validateManualJoinUrlInput(instantManualUrl);
      if (!checked.ok) {
        setValidationError(t('manualJoinUrlInvalid'));
        return;
      }
      manualUrl = checked.url;
    }

    if (instantAutoMinutes && !instantConsentConfirmed) {
      setValidationError(t('consentRequired'));
      return;
    }

    const trimmedTitle = instantTitle.trim();
    const session = dialogSessionRef.current;
    startInstantMutation.mutate({
      session,
      payload: {
        ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
        durationMinutes: instantDuration,
        timeZone,
        provider: instantProvider,
        ...(selectedOption?.connectionId ? { connectionId: selectedOption.connectionId } : {}),
        ...(instantProvider === 'manual' ? { joinUrl: manualUrl ?? null } : {}),
        autoAttachMinutes: instantAutoMinutes,
        ...(instantAutoMinutes ? { consentMethod: 'in_invite' as const } : {}),
        language,
      },
    });
  };

  const handleScheduleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setValidationError(null);

    const trimmedTitle = scheduleTitle.trim();
    if (trimmedTitle === '') {
      setValidationError(t('scheduleDialog.titleRequired'));
      return;
    }

    const windowCheck = validateScheduleWindow(scheduleDates, timeZone, scheduleProvider);
    if (!windowCheck.ok) {
      if (windowCheck.reason === 'order') {
        setValidationError(t('scheduleDialog.timeOrderError'));
      } else if (windowCheck.reason === 'too_long') {
        setValidationError(t('scheduleDialog.timeTooLong', { days: String(CALENDAR_EVENT_MAX_DAYS) }));
      } else if (windowCheck.reason === 'provider_duration') {
        setValidationError(t('scheduleDialog.providerDurationError'));
      } else {
        setValidationError(t('scheduleDialog.timeInvalid'));
      }
      return;
    }

    const selectedOption = scheduleProviderOptions.find((o) => o.provider === scheduleProvider);
    let manualUrl: string | null | undefined;
    if (scheduleProvider === 'manual') {
      const checked = validateManualJoinUrlInput(scheduleManualUrl);
      if (!checked.ok) {
        setValidationError(t('manualJoinUrlInvalid'));
        return;
      }
      manualUrl = checked.url;
    }

    if (scheduleAutoMinutes && !scheduleConsentConfirmed) {
      setValidationError(t('consentRequired'));
      return;
    }

    const session = dialogSessionRef.current;
    scheduleMutation.mutate({
      session,
      payload: {
        title: trimmedTitle,
        startsAt: windowCheck.startsAt,
        endsAt: windowCheck.endsAt,
        timeZone,
        ...(scheduleAttendees.length > 0 ? { attendeeUserIds: scheduleAttendees } : {}),
        provider: scheduleProvider,
        ...(selectedOption?.connectionId ? { connectionId: selectedOption.connectionId } : {}),
        ...(scheduleProvider === 'manual' ? { joinUrl: manualUrl ?? null } : {}),
        ...(selectedOption?.usesCalendarConference ? { syncExternal: true, requestCalendarConference: true } : {}),
        autoAttachMinutes: scheduleAutoMinutes,
        ...(scheduleAutoMinutes ? { consentMethod: 'in_invite' as const } : {}),
        language,
      },
    });
  };

  const handleJoinSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setValidationError(null);

    const checked = validateJoinByLinkInput(joinUrlInput);
    if (!checked.ok) {
      setValidationError(t('joinDialog.urlInvalid'));
      return;
    }

    if (joinAutoMinutes && !joinConsentConfirmed) {
      setValidationError(t('consentRequired'));
      return;
    }

    const trimmedTitle = joinTitle.trim();
    const session = dialogSessionRef.current;
    joinByLinkMutation.mutate({
      session,
      payload: {
        joinUrl: checked.url,
        ...(trimmedTitle !== '' ? { title: trimmedTitle } : {}),
        timeZone,
        autoAttachMinutes: joinAutoMinutes,
        ...(joinAutoMinutes ? { consentMethod: 'in_invite' as const } : {}),
        language,
      },
    });
  };

  const toggleAttendee = (userId: string, checked: boolean) => {
    setScheduleAttendees((prev) => {
      if (checked) {
        if (prev.includes(userId) || prev.length >= CALENDAR_EVENT_MAX_ATTENDEES) return prev;
        return [...prev, userId];
      }
      return prev.filter((id) => id !== userId);
    });
  };

  const classifiedError = useMemo(() => (formError ? classifyHubError(formError) : null), [formError]);
  const joinDetected = useMemo(() => {
    const trimmed = joinUrlInput.trim();
    if (trimmed === '') return null;
    const checked = validateJoinByLinkInput(trimmed);
    return checked.ok ? checked.service : null;
  }, [joinUrlInput]);

  // Exclude current user and viewer-only members so selections match resolveValidatedAttendeeIds() on the server.
  const selectableMembers = useMemo(
    () =>
      members.filter(
        (m) =>
          m.userId !== currentUserId &&
          (m.role === undefined || m.role === 'owner' || m.role === 'admin' || m.role === 'member'),
      ),
    [members, currentUserId],
  );

  if (!meetingsOn) return null;
  // Nothing until the role is known, so a member never sees the read-only panel first.
  if (!canCreate) return aside && orgRole !== undefined ? <>{aside(null)}</> : null;

  const currentProviderForError =
    activeDialog === 'instant'
      ? instantProvider
      : activeDialog === 'schedule'
        ? scheduleProvider
        : 'manual';
  const currentOptionsForError = activeDialog === 'schedule' ? scheduleProviderOptions : instantProviderOptions;
  const errorProviderOpt = currentOptionsForError.find((o) => o.provider === currentProviderForError);
  const connectableErrorProvider: MeetingPlatformConnectProvider | null =
    errorProviderOpt?.canConnect && isConnectableProvider(currentProviderForError)
      ? currentProviderForError
      : null;

  return (
    <>
      {!hideGrid && (
        <div className={aside ? 'grid items-start gap-3 lg:grid-cols-2' : undefined}>
          <div
            role="group"
            aria-label={t('quickActionsLabel')}
            data-testid="meetings-hub-quick-actions"
            className="grid min-w-0 gap-2 sm:grid-cols-2"
          >
            <Button
              type="button"
              variant="outline"
              onClick={() => openDialog('instant')}
              data-testid="meetings-hub-start-instant"
              className={TILE_CLASS}
            >
              <TileText label={t('startInstant')} hint={t('tileHints.startInstant')} />
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => openDialog('join')}
              data-testid="meetings-hub-join-by-link"
              className={TILE_CLASS}
            >
              <TileText label={t('joinByLink')} hint={t('tileHints.joinByLink')} />
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => openDialog('schedule')}
              data-testid="meetings-hub-schedule"
              className={TILE_CLASS}
            >
              <TileText label={t('scheduleMeeting')} hint={t('tileHints.scheduleMeeting')} />
            </Button>
            <Link
              to="/$slug/meetings/record"
              params={{ slug }}
              data-testid="meetings-hub-ai-minutes"
              className={buttonVariants({ variant: 'outline', className: TILE_CLASS })}
            >
              <TileText label={t('aiMinutes')} hint={t('tileHints.aiMinutes')} />
            </Link>
          </div>
          {aside?.(() => openDialog('schedule'))}
        </div>
      )}

      {/* Start Instant Meeting Dialog */}
      <Dialog
        open={activeDialog === 'instant'}
        onOpenChange={(next) => {
          if (!next) resetAndClose();
        }}
      >
        <DialogContent closeLabel={t('close')} data-testid="meetings-hub-instant-dialog" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('instantDialog.title')}</DialogTitle>
            <DialogDescription>{t('instantDialog.description')}</DialogDescription>
          </DialogHeader>

          {outcome?.kind === 'instant' ? (
            <CreatedOutcomePanel slug={slug} outcome={outcome} onDone={resetAndClose} />
          ) : (
            <form onSubmit={handleInstantSubmit} className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={instantTitleId}>{t('instantDialog.titleLabel')}</Label>
                  <Input
                    id={instantTitleId}
                    value={instantTitle}
                    onChange={(e) => setInstantTitle(e.target.value)}
                    placeholder={t('instantDialog.titlePlaceholder')}
                    maxLength={200}
                    className="max-md:min-h-11"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={instantDurationId}>{t('instantDialog.durationLabel')}</Label>
                  <NativeSelect
                    id={instantDurationId}
                    value={String(instantDuration)}
                    onChange={(e) => setInstantDuration(Number(e.target.value))}
                    className="w-full [&_select]:max-md:min-h-11"
                  >
                    {DURATION_CHOICES.map((minutes) => (
                      <NativeSelectOption key={minutes} value={String(minutes)}>
                        {t('instantDialog.durationOption', { minutes: String(minutes) })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              <HubProviderPicker
                slug={slug}
                options={instantProviderOptions}
                selected={instantProvider}
                loading={providersLoading}
                onSelect={(provider) => {
                  setInstantProviderTouched(true);
                  setInstantProvider(provider);
                  setFormError(null);
                  setValidationError(null);
                }}
                onConnect={(provider) => void startConnectFlow(provider)}
                connectingProvider={connectingProvider}
                onCloseDialog={resetAndClose}
                radioGroupId={instantGroupId}
              />

              {instantProvider === 'manual' && (
                <div className="space-y-1.5">
                  <Label htmlFor={instantManualUrlId}>{t('manualJoinUrlLabel')}</Label>
                  <Input
                    id={instantManualUrlId}
                    type="url"
                    value={instantManualUrl}
                    onChange={(e) => {
                      setInstantProviderTouched(true);
                      setInstantManualUrl(e.target.value);
                    }}
                    placeholder={t('manualJoinUrlPlaceholder')}
                    className="max-md:min-h-11"
                  />
                </div>
              )}

              <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <Label htmlFor={instantAutoId} className="text-sm font-medium text-foreground">
                      {t('autoAttachMinutes')}
                    </Label>
                    <p className="text-xs text-subtle-foreground">{t('autoAttachMinutesHint')}</p>
                  </div>
                  <Switch
                    id={instantAutoId}
                    checked={instantAutoMinutes}
                    onCheckedChange={(checked) => {
                      setInstantAutoMinutes(checked);
                      if (!checked) setInstantConsentConfirmed(false);
                      setValidationError(null);
                    }}
                    data-testid="meetings-hub-instant-auto-minutes"
                  />
                </div>
                {instantAutoMinutes && (
                  <div className="space-y-1.5 border-t border-border/60 pt-2">
                    <p className="text-xs text-subtle-foreground">{t('consentNotice')}</p>
                    <label
                      htmlFor={instantConsentId}
                      className="flex min-h-9 max-md:min-h-11 cursor-pointer items-start gap-2 text-xs text-foreground"
                    >
                      <Checkbox
                        id={instantConsentId}
                        checked={instantConsentConfirmed}
                        onCheckedChange={(val) => {
                          setInstantConsentConfirmed(val === true);
                          setValidationError(null);
                        }}
                        data-testid="meetings-hub-instant-consent"
                      />
                      <span>{t('consentAcknowledge')}</span>
                    </label>
                  </div>
                )}
              </div>

              <p className="text-xs text-subtle-foreground">{t('outboundNote')}</p>

              {validationError && (
                <p role="alert" className="text-sm text-destructive">
                  {validationError}
                </p>
              )}

              {formError !== null && (
                <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                  <ErrorText>{errorMessage(formError)}</ErrorText>
                  {(classifiedError?.kind === 'not_connected' ||
                    classifiedError?.kind === 'reconnect_required' ||
                    classifiedError?.kind === 'unavailable') && (
                    <div className="flex flex-wrap items-center gap-2">
                      {connectableErrorProvider !== null && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void startConnectFlow(connectableErrorProvider)}
                          className="max-md:min-h-11"
                        >
                          {classifiedError.kind === 'reconnect_required'
                            ? t('reconnectNow', { provider: t(`providers.${connectableErrorProvider}`) })
                            : t('connectNow', { provider: t(`providers.${connectableErrorProvider}`) })}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setInstantProviderTouched(true);
                          setInstantProvider('manual');
                          setFormError(null);
                        }}
                        className="max-md:min-h-11"
                      >
                        {t('useManualFallback')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={resetAndClose} className="max-md:min-h-11">
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={startInstantMutation.isPending}
                  data-testid="meetings-hub-instant-submit"
                  className="max-md:min-h-11"
                >
                  {startInstantMutation.isPending ? t('instantDialog.submitting') : t('instantDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Schedule Meeting Dialog */}
      <Dialog
        open={activeDialog === 'schedule'}
        onOpenChange={(next) => {
          if (!next) resetAndClose();
        }}
      >
        <DialogContent
          closeLabel={t('close')}
          data-testid="meetings-hub-schedule-dialog"
          className="sm:max-w-lg max-h-[90vh] overflow-y-auto"
        >
          <DialogHeader>
            <DialogTitle>{t('scheduleDialog.title')}</DialogTitle>
            <DialogDescription>{t('scheduleDialog.description')}</DialogDescription>
          </DialogHeader>

          {outcome?.kind === 'schedule' ? (
            <CreatedOutcomePanel slug={slug} outcome={outcome} onDone={resetAndClose} />
          ) : (
            <form onSubmit={handleScheduleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor={scheduleTitleId}>{t('scheduleDialog.titleLabel')}</Label>
                <Input
                  id={scheduleTitleId}
                  value={scheduleTitle}
                  onChange={(e) => setScheduleTitle(e.target.value)}
                  placeholder={t('scheduleDialog.titlePlaceholder')}
                  maxLength={200}
                  required
                  className="max-md:min-h-11"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={scheduleStartDateId}>{t('scheduleDialog.startDateLabel')}</Label>
                  <Input
                    id={scheduleStartDateId}
                    type="date"
                    value={scheduleDates.startDate}
                    onChange={(e) => setScheduleDates((cur) => ({ ...cur, startDate: e.target.value }))}
                    className="max-md:min-h-11"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={scheduleStartTimeId}>{t('scheduleDialog.startTimeLabel')}</Label>
                  <Input
                    id={scheduleStartTimeId}
                    type="time"
                    value={scheduleDates.startTime}
                    onChange={(e) => setScheduleDates((cur) => ({ ...cur, startTime: e.target.value }))}
                    className="max-md:min-h-11"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={scheduleEndDateId}>{t('scheduleDialog.endDateLabel')}</Label>
                  <Input
                    id={scheduleEndDateId}
                    type="date"
                    value={scheduleDates.endDate}
                    onChange={(e) => setScheduleDates((cur) => ({ ...cur, endDate: e.target.value }))}
                    className="max-md:min-h-11"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={scheduleEndTimeId}>{t('scheduleDialog.endTimeLabel')}</Label>
                  <Input
                    id={scheduleEndTimeId}
                    type="time"
                    value={scheduleDates.endTime}
                    onChange={(e) => setScheduleDates((cur) => ({ ...cur, endTime: e.target.value }))}
                    className="max-md:min-h-11"
                  />
                </div>
              </div>

              <HubProviderPicker
                slug={slug}
                options={scheduleProviderOptions}
                selected={scheduleProvider}
                loading={providersLoading}
                onSelect={(provider) => {
                  setScheduleProviderTouched(true);
                  setScheduleProvider(provider);
                  setFormError(null);
                  setValidationError(null);
                }}
                onConnect={(provider) => void startConnectFlow(provider)}
                connectingProvider={connectingProvider}
                onCloseDialog={resetAndClose}
                radioGroupId={scheduleGroupId}
              />

              {scheduleProvider === 'manual' && (
                <div className="space-y-1.5">
                  <Label htmlFor={scheduleManualUrlId}>{t('manualJoinUrlLabel')}</Label>
                  <Input
                    id={scheduleManualUrlId}
                    type="url"
                    value={scheduleManualUrl}
                    onChange={(e) => {
                      setScheduleProviderTouched(true);
                      setScheduleManualUrl(e.target.value);
                    }}
                    placeholder={t('manualJoinUrlPlaceholder')}
                    className="max-md:min-h-11"
                  />
                </div>
              )}

              {selectableMembers.length > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-foreground">{t('scheduleDialog.attendeesLabel')}</p>
                  <div className="max-h-32 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2">
                    {selectableMembers.map((member) => {
                      const checked = scheduleAttendees.includes(member.userId);
                      const checkboxId = `hub-attendee-${member.userId}`;
                      return (
                        <label
                          key={member.userId}
                          htmlFor={checkboxId}
                          className="flex min-h-9 max-md:min-h-11 cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-sm text-foreground hover:bg-muted/50"
                        >
                          <Checkbox
                            id={checkboxId}
                            checked={checked}
                            onCheckedChange={(val) => toggleAttendee(member.userId, val === true)}
                          />
                          <span className="truncate">{memberDisplayName(member)}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <Label htmlFor={scheduleAutoId} className="text-sm font-medium text-foreground">
                      {t('autoAttachMinutes')}
                    </Label>
                    <p className="text-xs text-subtle-foreground">{t('autoAttachMinutesHint')}</p>
                  </div>
                  <Switch
                    id={scheduleAutoId}
                    checked={scheduleAutoMinutes}
                    onCheckedChange={(checked) => {
                      setScheduleAutoMinutes(checked);
                      if (!checked) setScheduleConsentConfirmed(false);
                      setValidationError(null);
                    }}
                    data-testid="meetings-hub-schedule-auto-minutes"
                  />
                </div>
                {scheduleAutoMinutes && (
                  <div className="space-y-1.5 border-t border-border/60 pt-2">
                    <p className="text-xs text-subtle-foreground">{t('consentNotice')}</p>
                    <label
                      htmlFor={scheduleConsentId}
                      className="flex min-h-9 max-md:min-h-11 cursor-pointer items-start gap-2 text-xs text-foreground"
                    >
                      <Checkbox
                        id={scheduleConsentId}
                        checked={scheduleConsentConfirmed}
                        onCheckedChange={(val) => {
                          setScheduleConsentConfirmed(val === true);
                          setValidationError(null);
                        }}
                        data-testid="meetings-hub-schedule-consent"
                      />
                      <span>{t('consentAcknowledge')}</span>
                    </label>
                  </div>
                )}
              </div>

              <p className="text-xs text-subtle-foreground">{t('outboundNote')}</p>

              {validationError && (
                <p role="alert" className="text-sm text-destructive">
                  {validationError}
                </p>
              )}

              {formError !== null && (
                <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                  <ErrorText>{errorMessage(formError)}</ErrorText>
                  {(classifiedError?.kind === 'not_connected' ||
                    classifiedError?.kind === 'reconnect_required' ||
                    classifiedError?.kind === 'unavailable') && (
                    <div className="flex flex-wrap items-center gap-2">
                      {connectableErrorProvider !== null && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void startConnectFlow(connectableErrorProvider)}
                          className="max-md:min-h-11"
                        >
                          {classifiedError.kind === 'reconnect_required'
                            ? t('reconnectNow', { provider: t(`providers.${connectableErrorProvider}`) })
                            : t('connectNow', { provider: t(`providers.${connectableErrorProvider}`) })}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setScheduleProviderTouched(true);
                          setScheduleProvider('manual');
                          setFormError(null);
                        }}
                        className="max-md:min-h-11"
                      >
                        {t('useManualFallback')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={resetAndClose} className="max-md:min-h-11">
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={scheduleMutation.isPending}
                  data-testid="meetings-hub-schedule-submit"
                  className="max-md:min-h-11"
                >
                  {scheduleMutation.isPending ? t('scheduleDialog.submitting') : t('scheduleDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Join by Link Dialog */}
      <Dialog
        open={activeDialog === 'join'}
        onOpenChange={(next) => {
          if (!next) resetAndClose();
        }}
      >
        <DialogContent closeLabel={t('close')} data-testid="meetings-hub-join-dialog" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('joinDialog.title')}</DialogTitle>
            <DialogDescription>{t('joinDialog.description')}</DialogDescription>
          </DialogHeader>

          {outcome?.kind === 'join' ? (
            <CreatedOutcomePanel slug={slug} outcome={outcome} onDone={resetAndClose} />
          ) : (
            <form onSubmit={handleJoinSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor={joinUrlId}>{t('joinDialog.urlLabel')}</Label>
                <Input
                  id={joinUrlId}
                  type="url"
                  value={joinUrlInput}
                  onChange={(e) => setJoinUrlInput(e.target.value)}
                  placeholder={t('joinDialog.urlPlaceholder')}
                  required
                  className="max-md:min-h-11"
                />
                {joinDetected && (
                  <p className="text-xs text-subtle-foreground" data-testid="meetings-hub-join-detected">
                    {t('joinDialog.detectedPlatform', {
                      platform:
                        joinDetected === 'meet'
                          ? t('providers.google_meet')
                          : joinDetected === 'zoom'
                            ? t('providers.zoom')
                            : t('providers.microsoft_teams'),
                    })}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={joinTitleId}>{t('joinDialog.titleLabel')}</Label>
                <Input
                  id={joinTitleId}
                  value={joinTitle}
                  onChange={(e) => setJoinTitle(e.target.value)}
                  placeholder={t('joinDialog.titlePlaceholder')}
                  maxLength={200}
                  className="max-md:min-h-11"
                />
              </div>

              <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <Label htmlFor={joinAutoId} className="text-sm font-medium text-foreground">
                      {t('autoAttachMinutes')}
                    </Label>
                    <p className="text-xs text-subtle-foreground">{t('autoAttachMinutesHint')}</p>
                  </div>
                  <Switch
                    id={joinAutoId}
                    checked={joinAutoMinutes}
                    onCheckedChange={(checked) => {
                      setJoinAutoMinutes(checked);
                      if (!checked) setJoinConsentConfirmed(false);
                      setValidationError(null);
                    }}
                    data-testid="meetings-hub-join-auto-minutes"
                  />
                </div>
                {joinAutoMinutes && (
                  <div className="space-y-1.5 border-t border-border/60 pt-2">
                    <p className="text-xs text-subtle-foreground">{t('consentNotice')}</p>
                    <label
                      htmlFor={joinConsentId}
                      className="flex min-h-9 max-md:min-h-11 cursor-pointer items-start gap-2 text-xs text-foreground"
                    >
                      <Checkbox
                        id={joinConsentId}
                        checked={joinConsentConfirmed}
                        onCheckedChange={(val) => {
                          setJoinConsentConfirmed(val === true);
                          setValidationError(null);
                        }}
                        data-testid="meetings-hub-join-consent"
                      />
                      <span>{t('consentAcknowledge')}</span>
                    </label>
                  </div>
                )}
              </div>

              {validationError && (
                <p role="alert" className="text-sm text-destructive">
                  {validationError}
                </p>
              )}

              {formError !== null && (
                <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                  <ErrorText>{errorMessage(formError)}</ErrorText>
                </div>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={resetAndClose} className="max-md:min-h-11">
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={joinByLinkMutation.isPending}
                  data-testid="meetings-hub-join-submit"
                  className="max-md:min-h-11"
                >
                  {joinByLinkMutation.isPending ? t('joinDialog.submitting') : t('joinDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
