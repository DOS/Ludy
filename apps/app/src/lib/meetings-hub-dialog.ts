// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Meetings Hub Slice 2 quick-action dialogs (Start Instant Meeting,
// Schedule Meeting, Join by Link; Epic #13354, Refs #13501): live provider status
// resolution, safe default selection, error-to-fallback classification, and URL/time validation.
import {
  CALENDAR_EVENT_MAX_DAYS,
  isPrivateOrLoopbackHost,
  joinServiceFromUrl,
  safeJoinUrl,
  safeMeetingHubHttpsUrl,
  type CalendarConnectionView,
  type MeetingHubProvider,
  type MeetingPlatform,
  type MeetingPlatformConnectProvider,
  type MeetingPlatformConnectionView,
} from '@ludy/kernel-contract';
import { localWallTimeUtcIso, parseYmd, zonedPartsOf } from '../components/calendar/calendar-layout.ts';

export type HubProviderBadgeStatus =
  | 'ready'
  | 'calendar_fallback'
  | 'reconnect_required'
  | 'not_connected'
  | 'unavailable'
  | 'manual';

export interface HubProviderOption {
  readonly provider: MeetingHubProvider;
  readonly status: HubProviderBadgeStatus;
  readonly connectionId: string | null;
  readonly accountLabel: string | null;
  readonly canConnect: boolean;
  readonly reconnectReason: 'expired' | 'scope_missing' | null;
  readonly usesCalendarConference: boolean;
}

export interface ResolveHubProvidersParams {
  readonly connections: readonly MeetingPlatformConnectionView[];
  readonly offeredProviders: readonly MeetingPlatformConnectProvider[];
  readonly calendarConnections: readonly CalendarConnectionView[];
  readonly sandboxEnabled: boolean;
  readonly mode: 'instant' | 'scheduled';
}

export type HubErrorKind = 'not_connected' | 'reconnect_required' | 'unavailable' | 'invalid_url' | 'other';

export interface ClassifiedHubError {
  readonly kind: HubErrorKind;
  readonly code: string | null;
}

export interface ScheduleWindowFields {
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
}

const CONNECTABLE_PROVIDERS: readonly MeetingPlatformConnectProvider[] = [
  'google_meet',
  'zoom',
  'microsoft_teams',
];

const DAY_MS = 86_400_000;

export function isConnectableProvider(provider: MeetingHubProvider): provider is MeetingPlatformConnectProvider {
  return provider === 'google_meet' || provider === 'zoom' || provider === 'microsoft_teams';
}

/**
 * Computes live connection status for each selectable meeting provider so dialogs
 * display accurate badges, auto-generate links when connected, and show a 1-click
 * connect/reconnect prompt or manual fallback when unconnected.
 */
export function resolveHubProviderOptions(params: ResolveHubProvidersParams): HubProviderOption[] {
  const { connections, offeredProviders, calendarConnections, sandboxEnabled, mode } = params;
  const hasGoogleCalendarConference =
    mode === 'scheduled' &&
    calendarConnections.some(
      (conn) =>
        conn.provider === 'google' &&
        conn.status === 'active' &&
        conn.writeBack === true &&
        conn.canWriteBack === true,
    );

  const options: HubProviderOption[] = [];

  for (const provider of CONNECTABLE_PROVIDERS) {
    const providerConns = connections.filter((c) => c.provider === provider);
    const readyConn = providerConns.find((c) => c.status === 'active' && c.canCreateMeetings === true);
    const offered = offeredProviders.includes(provider);

    if (readyConn && offered) {
      options.push({
        provider,
        status: 'ready',
        connectionId: readyConn.id,
        accountLabel: readyConn.displayName,
        canConnect: true,
        reconnectReason: null,
        usesCalendarConference: false,
      });
      continue;
    }

    const activeMissingScope = providerConns.find((c) => c.status === 'active');
    const expiredConn = providerConns.find((c) => c.status !== 'active');
    const existingConn = activeMissingScope ?? expiredConn ?? null;

    if (provider === 'google_meet' && hasGoogleCalendarConference) {
      options.push({
        provider,
        status: 'calendar_fallback',
        connectionId: null,
        accountLabel: existingConn?.displayName ?? null,
        canConnect: offered,
        reconnectReason: existingConn ? (existingConn.status !== 'active' ? 'expired' : 'scope_missing') : null,
        usesCalendarConference: true,
      });
      continue;
    }

    if (!offered) {
      options.push({
        provider,
        status: 'unavailable',
        connectionId: null,
        accountLabel: existingConn?.displayName ?? null,
        canConnect: false,
        reconnectReason: null,
        usesCalendarConference: false,
      });
      continue;
    }

    if (existingConn) {
      options.push({
        provider,
        status: 'reconnect_required',
        connectionId: existingConn.id,
        accountLabel: existingConn.displayName,
        canConnect: true,
        reconnectReason: existingConn.status !== 'active' ? 'expired' : 'scope_missing',
        usesCalendarConference: false,
      });
      continue;
    }

    options.push({
      provider,
      status: 'not_connected',
      connectionId: null,
      accountLabel: null,
      canConnect: true,
      reconnectReason: null,
      usesCalendarConference: false,
    });
  }

  // Only surface Sandbox when the server explicitly enables CHANNEL_SANDBOX (matching Settings ST-4).
  if (sandboxEnabled) {
    const sandboxConn = connections.find((c) => c.provider === 'sandbox' && c.status === 'active');
    options.push({
      provider: 'sandbox',
      status: 'ready',
      connectionId: sandboxConn?.id ?? null,
      accountLabel: sandboxConn?.displayName ?? null,
      canConnect: false,
      reconnectReason: null,
      usesCalendarConference: false,
    });
  }

  options.push({
    provider: 'manual',
    status: 'manual',
    connectionId: null,
    accountLabel: null,
    canConnect: false,
    reconnectReason: null,
    usesCalendarConference: false,
  });

  return options;
}

/**
 * Chooses a default provider that works immediately with zero errors and no setup:
 * prefers a connected live provider, then Google Calendar conference fallback,
 * and otherwise falls back cleanly to Manual / Ludy card (never auto-selects Sandbox).
 */
export function pickDefaultHubProvider(options: readonly HubProviderOption[]): MeetingHubProvider {
  const realReady = options.find((o) => o.status === 'ready' && o.provider !== 'sandbox');
  if (realReady) return realReady.provider;
  const calFallback = options.find((o) => o.status === 'calendar_fallback');
  if (calFallback) return calFallback.provider;
  return 'manual';
}

function readErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const rec = error as { code?: unknown; data?: { code?: unknown } };
  if (typeof rec.data?.code === 'string' && rec.data.code.length > 0) return rec.data.code;
  if (typeof rec.code === 'string' && rec.code.length > 0) return rec.code;
  return null;
}

/** Classifies Meetings Hub backend errors so the UI renders targeted connect/reconnect or manual fallback CTAs. */
export function classifyHubError(error: unknown): ClassifiedHubError {
  const code = readErrorCode(error);
  switch (code) {
    case 'MEETING_PROVIDER_NOT_CONNECTED':
      return { kind: 'not_connected', code };
    case 'MEETING_PROVIDER_RECONNECT_REQUIRED':
    case 'MEETING_PLATFORM_EXPIRED':
    case 'MEETING_PLATFORM_WRITE_SCOPE_MISSING':
      return { kind: 'reconnect_required', code };
    case 'MEETING_PROVIDER_CREATE_UNAVAILABLE':
    case 'MEETING_PROVIDER_UNAVAILABLE':
      return { kind: 'unavailable', code };
    case 'MEETING_PROVIDER_INVALID_URL':
    case 'INVALID_JOIN_URL':
    case 'JOIN_URL_PROVIDER_MISMATCH':
      return { kind: 'invalid_url', code };
    default:
      return { kind: 'other', code };
  }
}

/** Validates an optional manual meeting join URL (empty string is allowed for a Ludy invite card). */
export function validateManualJoinUrlInput(raw: string): { ok: true; url: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, url: null };
  const safe = safeMeetingHubHttpsUrl(trimmed);
  return safe === null ? { ok: false } : { ok: true, url: safe };
}

/** Validates a Meet/Zoom/Teams join URL for the Join by Link flow. */
export function validateJoinByLinkInput(
  raw: string,
): { ok: true; url: string; service: MeetingPlatform } | { ok: false } {
  const safe = safeJoinUrl(raw);
  if (safe === null) return { ok: false };
  const service = joinServiceFromUrl(safe);
  return service === null ? { ok: false } : { ok: true, url: safe, service };
}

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

/** Builds a default 60-minute schedule window starting at the next half-hour boundary. */
export function defaultScheduleFields(now: Date, timeZone: string): ScheduleWindowFields {
  const halfHourMs = 30 * 60_000;
  const roundedStartMs = Math.ceil((now.getTime() + 60_000) / halfHourMs) * halfHourMs;
  const startDateObj = new Date(roundedStartMs);
  const endDateObj = new Date(roundedStartMs + 60 * 60_000);
  const startParts = zonedPartsOf(startDateObj, timeZone);
  const endParts = zonedPartsOf(endDateObj, timeZone);
  return {
    startDate: startParts.ymd,
    startTime: formatHm(startParts.hour, startParts.minute),
    endDate: endParts.ymd,
    endTime: formatHm(endParts.hour, endParts.minute),
  };
}

export type ScheduleWindowValidation =
  | { readonly ok: true; readonly startsAt: string; readonly endsAt: string }
  | { readonly ok: false; readonly reason: 'invalid' | 'order' | 'too_long' | 'provider_duration' };

/**
 * Validates an OAuth authorize URL before redirecting: allows public https:, or http: only for
 * localhost/127.0.0.1 test origins, rejecting control/BiDi/surrogate chars, private/loopback https hosts,
 * non-HTTP(S) schemes, and embedded credentials.
 */
export function parseSafeHubAuthorizeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hostname === '') return null;
  if (parsed.protocol === 'https:') {
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    return parsed.toString();
  }
  if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    return parsed.toString();
  }
  return null;
}

const PROVIDER_MIN_DURATION_MINUTES = 5;
const PROVIDER_MAX_DURATION_MINUTES = 1440;

/** Validates schedule date/time fields and converts them to UTC ISO timestamps in the selected IANA time zone. */
export function validateScheduleWindow(
  fields: ScheduleWindowFields,
  timeZone: string,
  provider?: MeetingHubProvider,
): ScheduleWindowValidation {
  if (!parseYmd(fields.startDate) || !parseYmd(fields.endDate)) {
    return { ok: false, reason: 'invalid' };
  }
  const startMinute = parseHm(fields.startTime);
  const endMinute = parseHm(fields.endTime);
  if (startMinute === null || endMinute === null) {
    return { ok: false, reason: 'invalid' };
  }
  const startsAt = localWallTimeUtcIso(fields.startDate, startMinute, timeZone);
  const endsAt = localWallTimeUtcIso(fields.endDate, endMinute, timeZone);
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { ok: false, reason: 'invalid' };
  }
  if (endMs <= startMs) {
    return { ok: false, reason: 'order' };
  }
  if (endMs - startMs > CALENDAR_EVENT_MAX_DAYS * DAY_MS) {
    return { ok: false, reason: 'too_long' };
  }
  if (provider === 'zoom' || provider === 'microsoft_teams') {
    const durationMin = Math.round((endMs - startMs) / 60_000);
    if (durationMin < PROVIDER_MIN_DURATION_MINUTES || durationMin > PROVIDER_MAX_DURATION_MINUTES) {
      return { ok: false, reason: 'provider_duration' };
    }
  }
  return { ok: true, startsAt, endsAt };
}
