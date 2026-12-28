// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 1 contract (Epic #13354, Refs #13369, plan docs/plan/meetings-integrations.md section 12):
// scheduling, instant calls, join-by-link validation, provider write-scope checks, and AI Minutes auto-attach.
// Safety boundary (Owner Decision A2): safe internal linkage and AI Minutes attachment run automatically when
// enabled by the member; outbound invites/messages are never sent automatically (outboundInvitesSent: false).
import { z } from 'zod';
import {
  CALENDAR_EVENT_MAX_ATTENDEES,
  CALENDAR_EVENT_MAX_DAYS,
  CALENDAR_JOIN_URL_MAX,
  DEFAULT_TIME_ZONE,
  safeCalendarJoinUrl,
  zCalendarEventView,
  zTimeZone,
} from './calendar.ts';
import { joinServiceFromUrl, safeJoinUrl, zMeetingPlatform } from './meeting-agenda.ts';
import { CAPTURE_PLATFORMS } from './meeting-capture.ts';
import { MEETING_PLATFORM_PROVIDERS, type MeetingPlatformProvider } from './meeting-platform.ts';
import {
  CONSENT_NOTICE_VERSION,
  IMPORT_CONSENT_NOTICE_VERSIONS,
  KNOWN_CONSENT_NOTICE_VERSIONS,
  zConsentMethod,
  zMeetingLanguage,
  zMeetingVisibility,
} from './meetings.ts';
import { zBuiltInSummaryTemplate } from './meeting-templates.ts';
import { zId } from './schemas.ts';

const DAY_MS = 86_400_000;
const zInstant = z.iso.datetime({ offset: true });

export const MEETING_HUB_PROVIDERS = [...MEETING_PLATFORM_PROVIDERS, 'manual'] as const;
export type MeetingHubProvider = (typeof MEETING_HUB_PROVIDERS)[number];
export const zMeetingHubProvider = z.enum(MEETING_HUB_PROVIDERS);

// OAuth write scopes required to create/update/cancel meetings directly on each external provider (#13369).
export const MEETING_HUB_WRITE_SCOPES = {
  google_meet: 'https://www.googleapis.com/auth/meetings.space.created',
  zoom: 'meeting:write:meeting',
  microsoft_teams: 'OnlineMeetings.ReadWrite',
} as const;

/** Whether a meeting platform connection's granted scopes permit creating meetings directly via the provider API. */
export function canCreateMeetingsWith(provider: MeetingPlatformProvider, scopes: readonly string[]): boolean {
  if (provider === 'sandbox') return true;
  if (provider === 'google_meet') {
    return scopes.includes(MEETING_HUB_WRITE_SCOPES.google_meet);
  }
  if (provider === 'zoom') {
    return scopes.includes(MEETING_HUB_WRITE_SCOPES.zoom);
  }
  if (provider === 'microsoft_teams') {
    return scopes.some((s) => (s.split('/').pop() ?? '').toLowerCase() === MEETING_HUB_WRITE_SCOPES.microsoft_teams.toLowerCase());
  }
  return false;
}

const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Returns true if a URL hostname is a loopback, private, link-local, unspecified, reserved IP literal,
 * IPv6 literal, single-label host, trailing-dot host, or internal-only suffix (.localhost, .local, .internal, .home.arpa).
 * Canonicalizes through the WHATWG URL parser so non-standard IPv4 forms (127.1, octal, hex, decimal integer) are rejected.
 */
export function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const trimmed = rawHostname.trim().toLowerCase();
  if (trimmed === '' || trimmed.startsWith('[') || trimmed.endsWith(']') || trimmed.endsWith('.')) return true;
  if (trimmed.includes(':') || /[\s/@\\?#]/.test(trimmed)) return true;

  let host: string;
  try {
    host = new URL(`https://${trimmed}/`).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (host === '' || host.startsWith('[') || host.endsWith(']') || host.endsWith('.') || host.includes(':')) {
    return true;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => label.length === 0)) return true;

  const ipv4 = IPV4_LITERAL_RE.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (RFC1918), 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback),
    // 169.254.0.0/16 (link-local/metadata), 172.16.0.0/12 (RFC1918), 192.0.0.0/24 (IETF),
    // 192.0.2.0/24 + 198.51.100.0/24 + 203.0.113.0/24 (RFC5737 TEST-NET), 192.168.0.0/16 (RFC1918),
    // 198.18.0.0/15 (RFC2544 benchmark), 224.0.0.0/4+ (multicast/reserved).
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a strict HTTPS meeting join URL for Meetings Hub schedule/instant flows.
 * Rejects http://, javascript:, data:, private/loopback hosts, embedded credentials, explicit ports,
 * control/BiDi characters, and URLs over 2048 chars.
 */
export function safeMeetingHubHttpsUrl(raw: string | null | undefined): string | null {
  const safe = safeCalendarJoinUrl(raw);
  if (safe === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '') return null;
  if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
  return parsed.href;
}

export const zMeetingHubHttpsUrl = z
  .union([z.string(), z.null()])
  .transform((raw, ctx): string | null => {
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const normalized = safeMeetingHubHttpsUrl(trimmed);
    if (normalized === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'joinUrl must be a valid https:// URL without credentials or unsafe characters',
      });
      return z.NEVER;
    }
    return normalized;
  });

// Strict provider join URL for joinByLink: allows only https:// Meet, Zoom, or Teams links.
export const zMeetingHubProviderJoinUrl = z.string().transform((raw, ctx): string => {
  const normalized = safeJoinUrl(raw);
  if (normalized === null || joinServiceFromUrl(normalized) === null) {
    ctx.addIssue({
      code: 'custom',
      message: 'joinUrl must be a valid https:// Google Meet, Zoom, or Microsoft Teams URL',
    });
    return z.NEVER;
  }
  return normalized;
});

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const zMeetingHubExternalId = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((v) => !hasControlChar(v) && v.isWellFormed(), {
    message: 'externalMeetingId must not contain control characters',
  });

const zHubConsentMethod = zConsentMethod.exclude(['platform_notice']);
const zHubConsentNoticeVersion = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .refine((v) => !IMPORT_CONSENT_NOTICE_VERSIONS.includes(v) && KNOWN_CONSENT_NOTICE_VERSIONS.includes(v), {
    message: 'Unknown notice version',
  });

export const zMeetingHubScheduleInput = z
  .strictObject({
    title: z.string().trim().min(1).max(200),
    startsAt: zInstant,
    endsAt: zInstant,
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    attendeeUserIds: z.array(zId).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
    provider: zMeetingHubProvider.default('manual'),
    connectionId: zId.optional(),
    joinUrl: zMeetingHubHttpsUrl.optional(),
    externalMeetingId: zMeetingHubExternalId.nullable().optional(),
    syncExternal: z.boolean().optional(),
    requestCalendarConference: z.boolean().optional(),
    allowManualFallback: z.boolean().optional(),
    autoAttachMinutes: z.boolean().default(true),
    language: zMeetingLanguage.default('vi'),
    visibility: zMeetingVisibility.default('attendees'),
    summaryTemplate: zBuiltInSummaryTemplate.default('general'),
    consentMethod: zHubConsentMethod.default('in_invite'),
    consentNoticeVersion: zHubConsentNoticeVersion.default(CONSENT_NOTICE_VERSION),
  })
  .refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), {
    message: 'endsAt must be after startsAt',
    path: ['endsAt'],
  })
  .refine((v) => Date.parse(v.endsAt) - Date.parse(v.startsAt) <= CALENDAR_EVENT_MAX_DAYS * DAY_MS, {
    message: `a scheduled meeting lasts at most ${CALENDAR_EVENT_MAX_DAYS} days`,
    path: ['endsAt'],
  });
export type MeetingHubScheduleInput = z.infer<typeof zMeetingHubScheduleInput>;

export const zMeetingHubScheduleResult = z.strictObject({
  calendarEvent: zCalendarEventView,
  meetingId: zId.nullable(),
  meetingProvider: zMeetingHubProvider,
  externalMeetingId: z.string().max(1024).nullable(),
  joinUrl: z.string().max(CALENDAR_JOIN_URL_MAX).nullable(),
  joinService: zMeetingPlatform.nullable(),
  autoAttachMinutes: z.boolean(),
  conferencePending: z.boolean(),
  fallbackMode: z.enum(['provider', 'calendar_conference', 'manual_link', 'ludy_card']),
  outboundInvitesSent: z.literal(false),
});
export type MeetingHubScheduleResult = z.infer<typeof zMeetingHubScheduleResult>;

export const zMeetingHubStartInstantInput = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  durationMinutes: z.number().int().min(5).max(480).default(60),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  attendeeUserIds: z.array(zId).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
  provider: zMeetingHubProvider.default('manual'),
  connectionId: zId.optional(),
  joinUrl: zMeetingHubHttpsUrl.optional(),
  externalMeetingId: zMeetingHubExternalId.nullable().optional(),
  allowManualFallback: z.boolean().optional(),
  autoAttachMinutes: z.boolean().default(true),
  language: zMeetingLanguage.default('vi'),
  visibility: zMeetingVisibility.default('attendees'),
  summaryTemplate: zBuiltInSummaryTemplate.default('general'),
  consentMethod: zHubConsentMethod.default('in_invite'),
  consentNoticeVersion: zHubConsentNoticeVersion.default(CONSENT_NOTICE_VERSION),
});
export type MeetingHubStartInstantInput = z.infer<typeof zMeetingHubStartInstantInput>;

export const zMeetingHubStartInstantResult = z.strictObject({
  calendarEvent: zCalendarEventView,
  meetingId: zId.nullable(),
  meetingProvider: zMeetingHubProvider,
  externalMeetingId: z.string().max(1024).nullable(),
  joinUrl: z.string().max(CALENDAR_JOIN_URL_MAX).nullable(),
  joinService: zMeetingPlatform.nullable(),
  autoAttachMinutes: z.boolean(),
  fallbackMode: z.enum(['provider', 'manual_link', 'ludy_card']),
  outboundInvitesSent: z.literal(false),
});
export type MeetingHubStartInstantResult = z.infer<typeof zMeetingHubStartInstantResult>;

export const zMeetingHubJoinByLinkInput = z.strictObject({
  joinUrl: zMeetingHubProviderJoinUrl,
  title: z.string().trim().min(1).max(200).optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  calendarEventId: zId.optional(),
  meetingId: zId.optional(),
  autoAttachMinutes: z.boolean().default(true),
  language: zMeetingLanguage.default('vi'),
  visibility: zMeetingVisibility.default('attendees'),
  summaryTemplate: zBuiltInSummaryTemplate.default('general'),
  consentMethod: zHubConsentMethod.default('in_invite'),
  consentNoticeVersion: zHubConsentNoticeVersion.default(CONSENT_NOTICE_VERSION),
});
export type MeetingHubJoinByLinkInput = z.infer<typeof zMeetingHubJoinByLinkInput>;

export const zMeetingHubJoinByLinkResult = z.strictObject({
  calendarEventId: zId,
  meetingId: zId.nullable(),
  createdMeeting: z.boolean(),
  createdEvent: z.boolean(),
  joinUrl: z.string().max(CALENDAR_JOIN_URL_MAX),
  joinService: zMeetingPlatform,
  meetingProvider: z.enum(CAPTURE_PLATFORMS),
  call: z
    .strictObject({
      platform: z.enum(CAPTURE_PLATFORMS),
      id: z.string().min(1).max(256),
    })
    .nullable(),
  autoAttachMinutes: z.boolean(),
});
export type MeetingHubJoinByLinkResult = z.infer<typeof zMeetingHubJoinByLinkResult>;
