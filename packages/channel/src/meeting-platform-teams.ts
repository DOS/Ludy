// SPDX-License-Identifier: AGPL-3.0-only
// The Microsoft Teams adapter of the recording import (meetings integrations C4, issue #3176, plan docs/plan/meetings-integrations.md section 6.4), written from Microsoft's own Graph and Entra documentation
// (read 2026-11-18, quoted on the issue) and tested only against recorded fixtures and a mocked fetch: nothing here has ever called a real Microsoft host. It plugs into the C1 core (`meeting-platform.ts`):
// the member's connection lists the Teams meetings of the last days that have a recording or a transcript, and the worker job downloads a recording only after the member's click.
//
// - A DELEGATED work or school account (authorization code with PKCE, the multi-tenant `organizations` endpoint). Graph's bulk lists (`getAllRecordings`, `getAllTranscripts`) take application permissions
//   only, so the list goes the supported delegated way: the member's calendar (`/me/calendarView`), each online meeting by its join address (`/me/onlineMeetings?$filter=JoinWebUrl eq ...`), then that
//   meeting's `recordings` and `transcripts`. Only SCHEDULED meetings (an event on the calendar) can be reached this way; a "Meet now" call never appears.
// - Scopes, the narrowest the calls above need: `Calendars.ReadBasic`, `OnlineMeetings.Read` (a member may consent to both), `OnlineMeetingRecording.Read.All` and `OnlineMeetingTranscript.Read.All` (these
//   two need a tenant ADMIN's consent), `offline_access` for the refresh token, `openid profile` for the id_token that names the account (so no `User.Read` and no Graph call to find out who connected).
// - A recording downloads only for its ORGANIZER ("Meeting participants don't have permission to download meeting recordings"), so a recording is offered only for a meeting the member organized. A
//   meeting with more than one recording (the host stopped and started) is not offered: importing one segment would hand over a partial recording with no sign of it (the same rule as Zoom's).
// - The adapter only DESCRIBES a download (the worker job performs it through the egress guard, so an address that is not Graph's is refused): the first host is exactly `graph.microsoft.com`, the bearer
//   goes only there, and a redirect may go to `sharepoint.com` or its subdomains and nowhere else. Microsoft does not document a redirect for this call; the allowance is the documented OneDrive pattern.
// - The transcript is read by the adapter itself (`text/vtt` with `<v Speaker>` voice tags): it is MICROSOFT's transcription, never Ludy's, and the result says so.
// - Tokens live only in the credential the job opens (ADR-0025); an error carries a short code, never a token, Microsoft's response body or its words.
import { MEETING_PLATFORM_LIST_MAX, MeetingPlatformConsentError, MeetingPlatformError, cutAtUnits, dropVariationSelectors, meetingPlatformCallOf, safeProviderJoinUrl } from './meeting-platform.ts';
import type {
  MeetingPlatformAccount,
  MeetingPlatformAdapter,
  MeetingPlatformAuthorizeInput,
  MeetingPlatformCreateInput,
  MeetingPlatformCreated,
  MeetingPlatformCreator,
  MeetingPlatformCredential,
  MeetingPlatformDownload,
  MeetingPlatformFormat,
  MeetingPlatformListed,
  MeetingPlatformOAuth,
  MeetingPlatformTranscript,
  MeetingPlatformTranscriptEntry,
  MeetingPlatformUpdateInput,
} from './meeting-platform.ts';
import { allowlistedFetch, type Fetch } from './oauth.ts';

export const TEAMS_GRAPH_HOST = 'graph.microsoft.com';
export const TEAMS_LOGIN_HOST = 'login.microsoftonline.com';
// The hosts the adapter's own calls may reach: Graph and the Entra token endpoint.
export const TEAMS_HOSTS = [TEAMS_GRAPH_HOST, TEAMS_LOGIN_HOST] as const;
// A recording's bytes may be handed over by a redirect to the organizer's OneDrive or the channel's SharePoint; nothing else is allowed.
export const TEAMS_DOWNLOAD_SUFFIX = 'sharepoint.com';
// Opt-in write scope for creating, updating, and deleting Teams online meetings via Graph (#13369).
export const TEAMS_ONLINE_MEETING_WRITE_SCOPE = 'OnlineMeetings.ReadWrite';
// The Graph permissions the listing and the import need (the others of TEAMS_SCOPES are for sign-in and the refresh token).
export const TEAMS_GRAPH_SCOPES = ['Calendars.ReadBasic', 'OnlineMeetings.Read', 'OnlineMeetingRecording.Read.All', 'OnlineMeetingTranscript.Read.All'] as const;
// The delegated permissions of the app, in the order the consent dialog shows them. Two of them need a tenant administrator (docs/runbooks/meetings-teams.md).
export const TEAMS_SCOPES = ['openid', 'profile', 'offline_access', 'Calendars.ReadBasic', 'OnlineMeetings.Read', 'OnlineMeetingRecording.Read.All', 'OnlineMeetingTranscript.Read.All'] as const;
export const TEAMS_SCOPES_WITH_CREATE = [...TEAMS_SCOPES, TEAMS_ONLINE_MEETING_WRITE_SCOPE] as const;

const GRAPH = `https://${TEAMS_GRAPH_HOST}/v1.0`;
const AUTHORITY = `https://${TEAMS_LOGIN_HOST}/organizations/oauth2/v2.0`;
// How far back a list may reach: a meeting is reachable until 60 days after its scheduled time.
const MAX_RANGE_DAYS = 60;
const EVENT_PAGES = 4;
const EVENT_PAGE_SIZE = 50;
// The meetings looked up one by one (three calls each); the newest ones first.
const LOOKUP_MAX = 60;
const LOOKUP_PARALLEL = 4;
// The pages read of one meeting's recordings or transcripts: a daily series keeps the files of every occurrence in one meeting object, so a long one can span pages.
const FILE_PAGES = 5;
const TITLE_MAX = 200;
export const TEAMS_TRANSCRIPT_MAX_ENTRIES = 5000;
// A transcript file larger than this is refused unread (5000 lines of 4000 characters would be about 20 MB; a real one is far smaller).
export const TEAMS_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
const ENTRY_TEXT_MAX = 4000;
const NAME_MAX = 100;
const SECONDS_MAX = 24 * 3600;
// A Graph id in a path: letters, digits, `_`, `-` and `=` (base64url), never a separator.
const GRAPH_ID = /^[A-Za-z0-9_=-]{1,1024}$/;

export interface TeamsAppConfig {
  clientId: string;
  clientSecret: string;
}

export interface TeamsMeetingPlatformOptions {
  // Tests: the transport. Every call goes through the host allowlist whatever this is.
  fetch?: Fetch | undefined;
  now?: (() => Date) | undefined;
  timeoutMs?: number | undefined;
  // Tests: the wait before the one retry of a busy answer (429); it must end early when the signal aborts.
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

// A 429 from Graph says when to come back in Retry-After (seconds, or a date). One retry is made when that is within this wait; a longer wait is the member's next pass, not this one's.
const RETRY_MAX_WAIT_MS = 5_000;
const RETRY_DEFAULT_WAIT_MS = 1_000;
function retryWaitMs(header: string | null, nowMs: number): number {
  const value = (header ?? '').trim();
  if (value === '') return RETRY_DEFAULT_WAIT_MS;
  if (/^\d{1,6}$/.test(value)) return Number(value) * 1000;
  // An HTTP date has letters in it; "-1" or "1.5" is not a date and gets the default wait.
  const at = /[A-Za-z]/.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? RETRY_DEFAULT_WAIT_MS : Math.max(0, at - nowMs);
}
// All the waits of one list (its signal) together: a list of 60 meetings must not wait 5 seconds on every read.
const RETRY_BUDGET_MS = 15_000;
const retryBudgets = new WeakMap<AbortSignal, number>();
const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const cleaned = (value: string, max: number): string => cutAtUnits(dropVariationSelectors(value.replace(CONTROL, '').replace(LONE_SURROGATE, '\uFFFD')).trim(), max);

// What the member sees as the title: no control character, cut at TITLE_MAX UTF-16 units without splitting a surrogate pair (#5877).
const titleOf = (subject: unknown): string => cleaned(text(subject), TITLE_MAX);

// The short code for a Graph answer. 401 is the token (the job expires the connection), 404 a meeting or file that is gone, 429 and 5xx a service that is busy or down. A 403 names its reason when Microsoft
// does: the tenant switch for transcripts (`GraphAccessToTranscriptsDisabled`) and the speaker names switch (`SpeakerAttributionNotAllowed`) are the two a person can fix, by asking their administrator;
// any other 403 (a consent that is missing, a recording of a meeting someone else organized) is a refusal and does NOT expire the connection.
function statusError(status: number, inner: string): MeetingPlatformError {
  if (status === 401) return new MeetingPlatformError('connection_expired');
  if (status === 403 && inner === 'GraphAccessToTranscriptsDisabled') return new MeetingPlatformError('transcripts_disabled');
  if (status === 403 && inner === 'SpeakerAttributionNotAllowed') return new MeetingPlatformError('speakers_disabled');
  if (status === 404) return new MeetingPlatformError('recording_gone');
  if (status === 429 || status >= 500) return new MeetingPlatformError('platform_unavailable');
  return new MeetingPlatformError('platform_refused');
}

// The inner error code of a Graph error body (`error.innerError.code`), or '' when there is none.
function innerCodeOf(body: unknown): string {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const inner = error !== null && isRecord(error.innerError) ? error.innerError : null;
  return inner !== null ? text(inner.code).slice(0, 100) : '';
}

// ---- The transcript in WebVTT, read by linear scans (no backtracking pattern runs on text Microsoft sent) ----
function seconds(stamp: string): number | null {
  const parts = stamp.trim().split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isFinite(n) || n < 0) return null;
    total = total * 60 + n;
  }
  return total;
}
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&lrm;': '', '&rlm;': '' };
// Voice tags (`<v Name>`) are read first; every other tag is dropped, then the entities Teams writes are decoded (the five of WebVTT, the apostrophe, no-break space and the two direction marks).
function cueBody(lines: string[]): { speaker: string | null; said: string } {
  let speaker: string | null = null;
  let out = '';
  for (const line of lines) {
    let rest = line;
    let plain = '';
    while (rest.length > 0) {
      const open = rest.indexOf('<');
      if (open < 0) {
        plain += rest;
        break;
      }
      plain += rest.slice(0, open);
      const close = rest.indexOf('>', open);
      if (close < 0) {
        plain += rest.slice(open);
        break;
      }
      const tag = rest.slice(open + 1, close);
      if (speaker === null && (tag.startsWith('v ') || tag.startsWith('v\t'))) speaker = cleaned(tag.slice(2).replace(/&[a-z#0-9]+;/g, (e) => ENTITIES[e] ?? e), NAME_MAX) || null;
      rest = rest.slice(close + 1);
    }
    out += `${out === '' ? '' : ' '}${plain}`;
  }
  return { speaker, said: cleaned(out.replace(/&[a-z#0-9]+;/g, (e) => ENTITIES[e] ?? e).replace(/\s+/g, ' '), ENTRY_TEXT_MAX) };
}

/** The lines of a WebVTT transcript: seconds from its start, the speaker where a voice tag names one, and the text. A cue with no text or no readable time is skipped; more than `max` lines are cut and `truncated` says so. */
export function parseTeamsVtt(vtt: string, max: number = TEAMS_TRANSCRIPT_MAX_ENTRIES): { entries: MeetingPlatformTranscriptEntry[]; truncated: boolean } {
  const entries: MeetingPlatformTranscriptEntry[] = [];
  const lines = vtt.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  let truncated = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const arrow = line.indexOf('-->');
    if (arrow < 0) {
      i += 1;
      continue;
    }
    const start = seconds(line.slice(0, arrow));
    // The end stamp may be followed by cue settings (`align:start`): only the first word is the time.
    const end = seconds(line.slice(arrow + 3).trim().split(/\s+/)[0] ?? '');
    const body: string[] = [];
    i += 1;
    while (i < lines.length && (lines[i] as string).trim() !== '') {
      body.push(lines[i] as string);
      i += 1;
    }
    if (start === null) continue;
    const { speaker, said } = cueBody(body);
    if (said === '') continue;
    if (entries.length >= max) {
      truncated = true;
      break;
    }
    const startSeconds = Math.min(SECONDS_MAX, Math.max(0, Math.round(start)));
    entries.push({ startSeconds, endSeconds: Math.min(SECONDS_MAX, Math.max(startSeconds, Math.round(end ?? start))), speaker, text: said });
  }
  return { entries, truncated };
}

/** What the redirect back to the app says about a refusal at Microsoft's own consent page: `admin_consent_required` (AADSTS90094, AADSTS90095, AADSTS65001 or `consent_required`), `denied` (the member said no) or `other`. */
export function teamsConnectProblem(error: string | null, description: string | null): 'admin_consent_required' | 'denied' | 'other' {
  const e = (error ?? '').toLowerCase();
  const d = description ?? '';
  if (e === 'consent_required' || /AADSTS(90094|90095|65001)\b/.test(d)) return 'admin_consent_required';
  if (e === 'access_denied') return 'denied';
  return 'other';
}

// The claims of an id_token that the token endpoint just gave over TLS (no signature check is needed for a token received directly from the issuer, OIDC Core 3.1.3.7): the account's ids and names.
function claimsOf(idToken: unknown): Json | null {
  if (typeof idToken !== 'string') return null;
  const part = idToken.split('.')[1];
  if (!part || part.length > 20_000) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Graph's next-page link of the calendar, or a refusal: the bearer goes with it, so it must be Graph's own calendar view over https, with no port and no credentials in the address.
function nextCalendarPage(link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new MeetingPlatformError('platform_unavailable');
  }
  if (url.protocol !== 'https:' || url.hostname !== TEAMS_GRAPH_HOST || url.port !== '' || url.username !== '' || url.password !== '' || url.pathname !== '/v1.0/me/calendarView') throw new MeetingPlatformError('platform_unavailable');
  return url.toString();
}

// Graph's next-page link of one meeting's files, or a refusal: the bearer goes with it, so it must be Graph's own over https and the same path as the first page, with no port or credentials.
function nextFilesPage(link: string, path: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new MeetingPlatformError('platform_unavailable');
  }
  if (url.protocol !== 'https:' || url.hostname !== TEAMS_GRAPH_HOST || url.port !== '' || url.username !== '' || url.password !== '' || url.pathname !== path) throw new MeetingPlatformError('platform_unavailable');
  return url.toString();
}

// What identifies one meeting in the list: the online meeting object, and the occurrence (start and end, whole seconds). A recurring series has one join address and one object whose files are those of
// every occurrence, so a file belongs to an occurrence by the time it was made. `~` is outside the characters of a Graph id.
// A meeting with both a recording and a transcript is offered as two suggestions, so the member can take Microsoft's free speaker-labelled transcript instead of the video: the video keeps the occurrence's
// key, the transcript's is that key plus this suffix (`~` is outside the characters of a Graph id, so no id can end with it).
// The same text as the contract's PLATFORM_TRANSCRIPT_KEY_SUFFIX (the channel does not depend on the contract; a kernel test keeps the two equal).
export const TEAMS_TRANSCRIPT_KEY_SUFFIX = '~transcript';
const TRANSCRIPT_SUFFIX = TEAMS_TRANSCRIPT_KEY_SUFFIX;
const OCCURRENCE = /^([A-Za-z0-9_=-]{1,900})~(\d{9,11})~(\d{9,11})(~transcript)?$/;
const SLACK_MS = 30 * 60_000;
const keyOf = (meeting: string, start: number, end: number): string => `${meeting}~${Math.round(start / 1000)}~${Math.round(end / 1000)}`;
function parseKey(key: string): { meeting: string; start: number; end: number; transcript: boolean } {
  const m = OCCURRENCE.exec(key);
  const start = Number(m?.[2]) * 1000;
  const end = Number(m?.[3]) * 1000;
  if (!m?.[1] || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 24 * 3_600_000) throw new MeetingPlatformError('recording_gone');
  return { meeting: m[1], start, end, transcript: m[4] !== undefined };
}
// The files (recordings or transcripts) of an answer that were made during the occurrence, give or take the slack.
function madeDuring(body: Json | null, occurrence: { start: number; end: number }): Json[] {
  return list(body?.value).filter((file) => {
    const made = Date.parse(text(file.createdDateTime));
    return Number.isFinite(made) && made >= occurrence.start - SLACK_MS && made <= occurrence.end + SLACK_MS;
  });
}

// How long a recording or a transcript ran, in whole seconds, from its own start and end; null when either is missing or the span is not one the platform could have made (empty, or over a day).
function lengthOf(file: Json | undefined): number | null {
  if (!file) return null;
  const from = Date.parse(text(file.createdDateTime));
  const to = Date.parse(text(file.endDateTime));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 24 * 3_600_000) return null;
  return Math.round((to - from) / 1000);
}

export class TeamsMeetingPlatform implements MeetingPlatformAdapter, MeetingPlatformOAuth, MeetingPlatformCreator {
  readonly provider = 'microsoft_teams' as const;
  readonly oauthProvider = 'teams_recordings' as const;
  // A confidential multi-tenant app takes PKCE beside its secret; the verifier is kept in the attempt like Zoom's.
  readonly pkce = true;
  readonly hosts: readonly string[] = TEAMS_HOSTS;
  private readonly config: TeamsAppConfig;
  private readonly http: Fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(config: TeamsAppConfig, options: TeamsMeetingPlatformOptions = {}) {
    this.config = config;
    this.http = allowlistedFetch(TEAMS_HOSTS, options.fetch, options.timeoutMs);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? abortableSleep;
  }

  // One Graph read. `status` and the parsed body come back whatever the status, so the caller decides; a network failure is `platform_unavailable`. The body is read only to find a code, never kept in an error.
  // A busy answer (429) is retried once after the wait Graph names, when that is short; the second answer is the caller's.
  private async read(url: string, credential: MeetingPlatformCredential, signal?: AbortSignal, accept = 'application/json'): Promise<{ status: number; response: Response }> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        // The caller's signal replaces the transport's own timeout, so the request's timeout is joined to it here: one stalled Graph answer cannot hold a whole listing.
        const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : undefined;
        response = await this.http(url, { method: 'GET', headers: { authorization: `Bearer ${credential.accessToken}`, accept, prefer: 'outlook.timezone="UTC"' }, ...(bounded ? { signal: bounded } : {}) });
      } catch {
        throw new MeetingPlatformError('platform_unavailable');
      }
      if (response.status !== 429 || attempt > 0) return { status: response.status, response };
      const wait = retryWaitMs(response.headers.get('retry-after'), this.now().getTime());
      await response.body?.cancel().catch(() => undefined);
      const left = signal ? (retryBudgets.get(signal) ?? RETRY_BUDGET_MS) : RETRY_MAX_WAIT_MS;
      if (wait > RETRY_MAX_WAIT_MS || wait > left || signal?.aborted) return { status: 429, response: new Response(null, { status: 429 }) };
      if (signal) retryBudgets.set(signal, left - wait);
      await this.sleep(wait, signal);
      if (signal?.aborted) return { status: 429, response: new Response(null, { status: 429 }) };
    }
  }

  private async json(url: string, credential: MeetingPlatformCredential, signal?: AbortSignal): Promise<Json> {
    const { status, response } = await this.read(url, credential, signal);
    if (status < 200 || status >= 300) throw statusError(status, innerCodeOf(await response.json().catch(() => null)));
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) throw new MeetingPlatformError('platform_unavailable');
    return body;
  }

  // `null` for a 403 or 404 (and, where asked, a 400) on this one resource (one meeting's files are not the member's, or are gone), so one meeting cannot hide the others; a 401 or a busy service still fails the whole call.
  private async jsonOrNull(url: string, credential: MeetingPlatformCredential, signal?: AbortSignal, alsoSkip400 = false): Promise<Json | null> {
    const { status, response } = await this.read(url, credential, signal);
    if (status === 403 || status === 404 || (alsoSkip400 && status === 400)) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (status < 200 || status >= 300) throw statusError(status, innerCodeOf(await response.json().catch(() => null)));
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body)) throw new MeetingPlatformError('platform_unavailable');
    return body;
  }

  // The recordings or transcripts of one online meeting, every page up to FILE_PAGES, as one `{ value }`. A result that is not the whole list (a page refused or gone after the first, a next link
  // that is not Graph's own, more pages than the cap) is never returned as if it were: with `skipMissing` (the list) it is `null`, so the meeting is not offered (an occurrence with several
  // recordings must not look like one); without it (a download or a transcript read) it is a refusal.
  private async files(path: string, credential: MeetingPlatformCredential, signal: AbortSignal | undefined, skipMissing: boolean): Promise<Json | null> {
    const first = `${GRAPH}${path}`;
    const expected = new URL(first).pathname;
    const value: Json[] = [];
    let url: string | null = first;
    for (let page = 0; url !== null; page += 1) {
      if (page >= FILE_PAGES) {
        if (skipMissing) return null;
        throw new MeetingPlatformError('platform_unavailable');
      }
      const body: Json | null = skipMissing ? await this.jsonOrNull(url, credential, signal) : await this.json(url, credential, signal);
      if (body === null) return null;
      value.push(...list(body.value));
      const next = text(body['@odata.nextLink']);
      if (next === '') {
        url = null;
        continue;
      }
      try {
        url = nextFilesPage(next, expected);
      } catch (error) {
        if (skipMissing) return null;
        throw error;
      }
    }
    return { value };
  }

  // The finished online meetings of the member's calendar in the window, newest first: the calendar event (title, times, whether the member organized it) and the join address.
  private async events(credential: MeetingPlatformCredential, since: Date, signal?: AbortSignal) {
    const now = this.now();
    const earliest = new Date(now.getTime() - MAX_RANGE_DAYS * 86_400_000);
    const from = since.getTime() < earliest.getTime() ? earliest : since;
    const query = new URLSearchParams({
      startDateTime: from.toISOString(),
      endDateTime: now.toISOString(),
      $select: 'subject,start,end,isOnlineMeeting,onlineMeetingProvider,isOrganizer,isCancelled,onlineMeeting',
      $orderby: 'start/dateTime desc',
      $top: String(EVENT_PAGE_SIZE),
    });
    let url: string | null = `${GRAPH}/me/calendarView?${query.toString()}`;
    const found: Array<{ title: string; start: number; end: number; organizer: boolean; joinUrl: string }> = [];
    for (let page = 0; page < EVENT_PAGES && url !== null; page += 1) {
      const body = await this.json(url, credential, signal);
      for (const event of list(body.value)) {
        // Only a Teams meeting: another provider's join address (Skype, a webinar service) is not an online meeting Graph can look up.
        if (event.isOnlineMeeting !== true || event.isCancelled === true || event.onlineMeetingProvider !== 'teamsForBusiness') continue;
        const joinUrl = text(isRecord(event.onlineMeeting) ? event.onlineMeeting.joinUrl : '');
        // The start and end are UTC wall times without an offset (the request asks for UTC).
        const start = Date.parse(`${text(isRecord(event.start) ? event.start.dateTime : '').replace(/\.\d+$/, '')}Z`);
        const end = Date.parse(`${text(isRecord(event.end) ? event.end.dateTime : '').replace(/\.\d+$/, '')}Z`);
        if (joinUrl === '' || joinUrl.length > 2000 || !Number.isFinite(start) || !Number.isFinite(end) || end < start || end > now.getTime()) continue;
        found.push({ title: titleOf(event.subject), start, end, organizer: event.isOrganizer === true, joinUrl });
      }
      const next = text(body['@odata.nextLink']);
      url = next === '' ? null : nextCalendarPage(next);
    }
    return found.sort((a, b) => b.start - a.start).slice(0, LOOKUP_MAX);
  }

  // The online meeting object of a join address, or null.
  private async meetingId(credential: MeetingPlatformCredential, joinUrl: string, signal?: AbortSignal): Promise<string | null> {
    const filter = `JoinWebUrl eq '${joinUrl.replaceAll("'", "''")}'`;
    const body = await this.jsonOrNull(`${GRAPH}/me/onlineMeetings?${new URLSearchParams({ $filter: filter, $select: 'id' }).toString()}`, credential, signal, true);
    const id = text(list(body?.value)[0]?.id);
    return GRAPH_ID.test(id) ? id : null;
  }

  async list(credential: MeetingPlatformCredential, since: Date, signal?: AbortSignal): Promise<MeetingPlatformListed[]> {
    const events = await this.events(credential, since, signal);
    // One failure stops the other lookups: they share an abort that follows the caller's.
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) stop.abort();
    // A series has one join address and one object: its look-ups are made once and shared by its occurrences.
    const meetings = new Map<string, Promise<string | null>>();
    const files = new Map<string, Promise<Json | null>>();
    const once = <T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> => {
      let found = cache.get(key);
      if (found === undefined) {
        found = make();
        cache.set(key, found);
      }
      return found;
    };
    const found: MeetingPlatformListed[][] = Array.from({ length: events.length }, () => []);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        const event = events[index];
        if (event === undefined) return;
        const meeting = await once(meetings, event.joinUrl, () => this.meetingId(credential, event.joinUrl, stop.signal));
        if (meeting === null) continue;
        // A recording only for a meeting the member organized (Microsoft lets only the organizer download it). A transcript is looked for in every meeting; a refusal there is not an error of the list.
        const recordings = event.organizer ? await once(files, `${meeting}/recordings`, () => this.files(`/me/onlineMeetings/${meeting}/recordings`, credential, stop.signal, true)) : null;
        const transcripts = await once(files, `${meeting}/transcripts`, () => this.files(`/me/onlineMeetings/${meeting}/transcripts`, credential, stop.signal, true));
        const occurrence = { start: event.start, end: event.end };
        const videos = madeDuring(recordings, occurrence);
        const transcriptFiles = madeDuring(transcripts, occurrence);
        const hasVideo = videos.length === 1;
        const hasTranscript = transcriptFiles.length === 1;
        if (!hasVideo && !hasTranscript) continue;
        const parsedCall = meetingPlatformCallOf(event.joinUrl);
        const call = parsedCall?.platform === 'microsoft_teams' ? parsedCall : null;
        // What was recorded: the recording's own span, else the transcript's, else the calendar slot (a two hour slot may hold forty minutes). The start and the length come from the SAME file, so
        // they stay one interval (a call that began late is not placed at the slot's start), which is what the "already recorded" match and the imported meeting's end read.
        const spanFile = [hasVideo ? videos[0] : undefined, hasTranscript ? transcriptFiles[0] : undefined].find((file) => lengthOf(file) !== null);
        const length = lengthOf(spanFile);
        const row: MeetingPlatformListed = {
          // The id stays the occurrence's (meeting, slot start, slot end): the sweep keys its rows on it.
          id: keyOf(meeting, event.start, event.end),
          title: event.title,
          startedAt: new Date(spanFile && length !== null ? Date.parse(text(spanFile.createdDateTime)) : event.start).toISOString(),
          lengthSeconds: length ?? Math.round((event.end - event.start) / 1000),
          sizeBytes: null,
          // A Teams recording is one MP4 with the sound in it; there is no audio-only file.
          hasAudio: false,
          hasVideo,
          hasTranscript,
          ...(call ? { call } : {}),
        };
        // Both files: two suggestions (the video, and the transcript alone), so Microsoft's own transcript can be taken without the video processing the video needs. The video's row keeps its key and says it
        // has no transcript, so each row offers one thing.
        found[index] = hasVideo && hasTranscript ? [{ ...row, hasTranscript: false }, { ...row, id: `${row.id}${TRANSCRIPT_SUFFIX}`, hasVideo: false }] : [row];
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(LOOKUP_PARALLEL, events.length) }, () => worker()));
    } catch (error) {
      stop.abort();
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    const seen = new Set<string>();
    // Whole meetings only: a cut at the list's maximum never separates the two suggestions of one meeting.
    const rows: MeetingPlatformListed[] = [];
    for (const group of found) {
      const fresh = group.filter((x) => !seen.has(x.id));
      if (rows.length + fresh.length > MEETING_PLATFORM_LIST_MAX) break;
      for (const x of fresh) {
        seen.add(x.id);
        rows.push(x);
      }
    }
    return rows;
  }

  async prepareDownload(credential: MeetingPlatformCredential, recordingId: string, format: MeetingPlatformFormat, signal?: AbortSignal): Promise<MeetingPlatformDownload> {
    const occurrence = parseKey(recordingId);
    if (occurrence.transcript) throw new MeetingPlatformError('platform_refused', 'this suggestion is the transcript, not the recording');
    if (format === 'audio') throw new MeetingPlatformError('no_audio', 'a Teams recording has no audio-only file');
    // The recording of this occurrence, asked again at the click: exactly one (an occurrence with several is not offered, nor imported).
    const body = await this.files(`/me/onlineMeetings/${occurrence.meeting}/recordings`, credential, signal, false);
    const recordings = madeDuring(body, occurrence);
    const only = recordings.length === 1 ? recordings[0] : undefined;
    const file = text(only?.id);
    if (!GRAPH_ID.test(file)) throw new MeetingPlatformError('platform_refused', 'the meeting has no single recording');
    return {
      url: `${GRAPH}/me/onlineMeetings/${occurrence.meeting}/recordings/${file}/content`,
      headers: { authorization: `Bearer ${credential.accessToken}` },
      format,
      contentType: 'video/mp4',
      sizeBytes: null,
      // The guard's first host is exactly Graph's; a redirect may go to SharePoint and nowhere else.
      hosts: [TEAMS_GRAPH_HOST],
      hostSuffixes: [TEAMS_DOWNLOAD_SUFFIX],
    };
  }

  // Microsoft's transcript of one meeting: its lines, in order, with the speakers' names where the tenant lets Graph give them.
  async transcript(credential: MeetingPlatformCredential, recordingId: string, signal?: AbortSignal): Promise<MeetingPlatformTranscript> {
    const occurrence = parseKey(recordingId);
    const body = await this.files(`/me/onlineMeetings/${occurrence.meeting}/transcripts`, credential, signal, false);
    const transcripts = madeDuring(body, occurrence);
    const only = transcripts.length === 1 ? transcripts[0] : undefined;
    const file = text(only?.id);
    if (!GRAPH_ID.test(file)) throw new MeetingPlatformError('platform_refused', 'the meeting has no single transcript');
    const { status, response } = await this.read(`${GRAPH}/me/onlineMeetings/${occurrence.meeting}/transcripts/${file}/content`, credential, signal, 'text/vtt');
    if (status < 200 || status >= 300) throw statusError(status, innerCodeOf(await response.json().catch(() => null)));
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > TEAMS_TRANSCRIPT_MAX_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new MeetingPlatformError('too_large');
    }
    // Read in pieces, so a file with no declared size cannot fill the memory.
    const reader = response.body?.getReader();
    if (!reader) throw new MeetingPlatformError('platform_unavailable');
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let piece: Awaited<ReturnType<typeof reader.read>>;
      try {
        piece = await reader.read();
      } catch {
        throw new MeetingPlatformError('platform_unavailable');
      }
      if (piece.done) break;
      total += piece.value.byteLength;
      if (total > TEAMS_TRANSCRIPT_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new MeetingPlatformError('too_large');
      }
      chunks.push(piece.value);
    }
    const { entries, truncated } = parseTeamsVtt(Buffer.concat(chunks).toString('utf8'));
    if (entries.length === 0) throw new MeetingPlatformError('platform_refused', 'the transcript has no lines');
    return { source: 'microsoft_teams', language: null, truncated, entries };
  }

  // The Entra authorize address (multi-tenant work and school accounts). `prompt` is left out: the consent dialog shows by itself for what the member may consent to, and Microsoft sends a member whose
  // tenant needs an administrator's consent to its own "need admin approval" page.
  authorizeUrl(input: MeetingPlatformAuthorizeInput): string {
    const scopes = input.createMeeting ? TEAMS_SCOPES_WITH_CREATE : TEAMS_SCOPES;
    const query = new URLSearchParams({
      client_id: this.config.clientId,
      response_type: 'code',
      redirect_uri: input.redirectUri,
      response_mode: 'query',
      scope: scopes.join(' '),
      state: input.state,
    });
    if (input.codeChallenge) {
      query.set('code_challenge', input.codeChallenge);
      query.set('code_challenge_method', 'S256');
    }
    return `${AUTHORITY}/authorize?${query.toString()}`;
  }

  private async mutateGraph(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, credential: MeetingPlatformCredential, body?: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; json: Json | null }> {
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.http(`${GRAPH}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${credential.accessToken}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: bounded,
      });
    } catch {
      throw new MeetingPlatformError('platform_unavailable');
    }
    if (response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 204, json: null };
    }
    const parsed: unknown = await response.json().catch(() => null);
    return { status: response.status, json: isRecord(parsed) ? parsed : null };
  }

  private parseOnlineMeeting(body: Json | null): MeetingPlatformCreated {
    const id = text(body?.id);
    if (!GRAPH_ID.test(id)) {
      throw new MeetingPlatformError('platform_unavailable', 'Microsoft Graph returned an invalid onlineMeeting id');
    }
    const joinUrl = safeProviderJoinUrl('microsoft_teams', body?.joinWebUrl);
    if (joinUrl === null) {
      throw new MeetingPlatformError('platform_refused', 'Microsoft Graph returned an invalid Teams join URL');
    }
    return {
      provider: 'microsoft_teams',
      externalMeetingId: id,
      joinUrl,
      passcode: null,
      call: meetingPlatformCallOf(joinUrl),
    };
  }

  // Creates an instant Teams online meeting via Microsoft Graph (requires OnlineMeetings.ReadWrite).
  async createInstantMeeting(credential: MeetingPlatformCredential, input: MeetingPlatformCreateInput, signal?: AbortSignal): Promise<MeetingPlatformCreated> {
    const startMs = input.startsAt ? Date.parse(input.startsAt) : this.now().getTime();
    const safeStartMs = Number.isFinite(startMs) ? startMs : this.now().getTime();
    const durationMin = Math.min(1440, Math.max(5, Math.round(input.durationMinutes ?? 60)));
    const payload = {
      subject: titleOf(input.topic.trim() || 'Ludy meeting'),
      startDateTime: new Date(safeStartMs).toISOString(),
      endDateTime: new Date(safeStartMs + durationMin * 60_000).toISOString(),
    };
    const { status, json } = await this.mutateGraph('POST', '/me/onlineMeetings', credential, payload, signal);
    if (status < 200 || status >= 300) throw statusError(status, innerCodeOf(json));
    return this.parseOnlineMeeting(json);
  }

  // Creates a scheduled Teams online meeting via Microsoft Graph (requires OnlineMeetings.ReadWrite).
  async scheduleMeeting(credential: MeetingPlatformCredential, input: MeetingPlatformCreateInput, signal?: AbortSignal): Promise<MeetingPlatformCreated> {
    return this.createInstantMeeting(credential, input, signal);
  }

  // Updates an existing Teams online meeting via PATCH /v1.0/me/onlineMeetings/{id}.
  async updateMeeting(credential: MeetingPlatformCredential, input: MeetingPlatformUpdateInput, signal?: AbortSignal): Promise<MeetingPlatformCreated> {
    if (!GRAPH_ID.test(input.externalMeetingId)) throw new MeetingPlatformError('recording_gone');
    const path = `/me/onlineMeetings/${encodeURIComponent(input.externalMeetingId)}`;
    const payload: Record<string, unknown> = {};
    if (input.topic !== undefined) payload.subject = titleOf(input.topic.trim() || 'Ludy meeting');
    if (input.startsAt !== undefined) {
      const startMs = Date.parse(input.startsAt);
      if (Number.isFinite(startMs)) {
        payload.startDateTime = new Date(startMs).toISOString();
        const durationMin = Math.min(1440, Math.max(5, Math.round(input.durationMinutes ?? 60)));
        payload.endDateTime = new Date(startMs + durationMin * 60_000).toISOString();
      }
    } else if (input.durationMinutes !== undefined) {
      // Duration-only update: read existing startDateTime via bounded Graph call and map 404 to recording_gone.
      const got = await this.mutateGraph('GET', path, credential, undefined, signal);
      if (got.status === 404) throw new MeetingPlatformError('recording_gone');
      if (got.status < 200 || got.status >= 300) throw statusError(got.status, innerCodeOf(got.json));
      const existingStartMs = Date.parse(text(got.json?.startDateTime));
      if (!Number.isFinite(existingStartMs)) {
        throw new MeetingPlatformError('platform_refused', 'Microsoft Graph onlineMeeting has no valid startDateTime');
      }
      const durationMin = Math.min(1440, Math.max(5, Math.round(input.durationMinutes)));
      payload.endDateTime = new Date(existingStartMs + durationMin * 60_000).toISOString();
    }
    const { status, json } = await this.mutateGraph('PATCH', path, credential, payload, signal);
    if (status < 200 || status >= 300) throw statusError(status, innerCodeOf(json));
    return this.parseOnlineMeeting(json);
  }

  // Deletes a Teams online meeting via DELETE /v1.0/me/onlineMeetings/{id}; HTTP 404 is treated idempotently.
  async cancelMeeting(credential: MeetingPlatformCredential, externalMeetingId: string, signal?: AbortSignal): Promise<{ cancelled: true }> {
    if (!GRAPH_ID.test(externalMeetingId)) throw new MeetingPlatformError('recording_gone');
    const { status, json } = await this.mutateGraph('DELETE', `/me/onlineMeetings/${encodeURIComponent(externalMeetingId)}`, credential, undefined, signal);
    if (status === 404 || (status >= 200 && status < 300)) return { cancelled: true };
    throw statusError(status, innerCodeOf(json));
  }

  // One call to the token endpoint. The answer is `{ status, body }`: Entra reports a grant it will not honour as a 400 with `error: invalid_grant`, the caller maps it.
  private async token(form: URLSearchParams, signal?: AbortSignal): Promise<{ status: number; body: Json }> {
    let response: Response;
    try {
      response = await this.http(`${AUTHORITY}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        ...(signal ? { signal } : {}),
      });
    } catch {
      throw new MeetingPlatformError('platform_unavailable');
    }
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 429 || response.status >= 500) throw new MeetingPlatformError('platform_unavailable');
    return { status: response.status, body: isRecord(body) ? body : {} };
  }

  // The code grant. A code Microsoft refuses (used, expired, a redirect address that is not the app's) or a client it does not know is `platform_refused`. The account is keyed by the tenant and the user
  // object ids from the id_token (stable when the address changes), lowercased because the connection's key is stored lowercased and the tokens are sealed for it.
  async exchange(input: { code: string; redirectUri: string; codeVerifier: string | null }, signal?: AbortSignal): Promise<MeetingPlatformAccount> {
    // Omit `scope` on Entra v2.0 authorization_code exchange so all consented scopes (including optional OnlineMeetings.ReadWrite) are preserved.
    const form = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
    });
    if (input.codeVerifier) form.set('code_verifier', input.codeVerifier);
    const { status, body } = await this.token(form, signal);
    // A tenant that needs its administrator's consent can answer here as well as at the redirect: said apart, so the member is told whom to ask.
    if (status >= 400 && teamsConnectProblem(text(body.error), text(body.error_description)) === 'admin_consent_required') throw new MeetingPlatformConsentError();
    if (status < 200 || status >= 300) throw new MeetingPlatformError('platform_refused');
    const accessToken = text(body.access_token);
    const refreshToken = text(body.refresh_token);
    // Without a refresh token (the `offline_access` scope was not granted) the connection would die in an hour, so the member is told now.
    if (accessToken === '' || refreshToken === '') throw new MeetingPlatformError('platform_refused', 'Microsoft sent no refresh token');
    const claims = claimsOf(body.id_token);
    const oid = text(claims?.oid).trim().toLowerCase();
    const tid = text(claims?.tid).trim().toLowerCase();
    if (claims === null || !/^[0-9a-f-]{36}$/.test(oid) || !/^[0-9a-f-]{36}$/.test(tid)) throw new MeetingPlatformError('platform_refused', 'Microsoft did not name the account');
    const name = [text(claims.name), text(claims.preferred_username), text(claims.email)].map((n) => cleaned(n, 200)).find((n) => n !== '') ?? `${tid}:${oid}`;
    const lifetime = Number(body.expires_in);
    const expiresAt = new Date(this.now().getTime() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000);
    const scopes = text(body.scope)
      .split(/\s+/)
      .filter((s) => s !== '' && s.length <= 200)
      .slice(0, 20);
    // A grant without one of the Graph permissions would connect and then show empty lists (a 403 on the files reads as "none"), so it is refused now. Microsoft may name a scope with its resource in front.
    const granted = new Set(text(body.scope).split(/\s+/).map((s) => (s.split('/').pop() ?? '').toLowerCase()));
    if (TEAMS_GRAPH_SCOPES.some((needed) => !granted.has(needed.toLowerCase()))) throw new MeetingPlatformError('platform_refused', 'Microsoft did not grant every permission this app needs');
    return {
      externalAccount: `${tid}:${oid}`,
      displayName: name,
      scopes,
      expiresAt,
      secret: JSON.stringify({ accessToken, refreshToken, expiresAt: expiresAt.toISOString() }),
    };
  }

  // Entra gives a new refresh token with every refresh ("discard the old refresh token"), so the new one is returned and replaces the old; one that is not sent keeps the old. A grant Entra no longer honours
  // (revoked, expired, the password changed, consent withdrawn, the app removed) is `refused`: the job expires the connection and the member connects again.
  async refresh(credential: MeetingPlatformCredential, signal?: AbortSignal): Promise<MeetingPlatformCredential | { refused: true }> {
    if (!credential.refreshToken) return { refused: true };
    // Omit `scope` on Entra v2.0 refresh so previously consented scopes (including optional OnlineMeetings.ReadWrite) are retained.
    const { status, body } = await this.token(
      new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret, grant_type: 'refresh_token', refresh_token: credential.refreshToken }),
      signal,
    );
    // Only a grant Entra will not honour expires the connection. A client Entra rejects (`invalid_client`: the operator's secret expired, say) is the operator's to fix and must not expire every member's connection.
    const error = text(body.error);
    if ((status === 400 || status === 401) && (error === 'invalid_grant' || error === 'interaction_required')) return { refused: true };
    if (status < 200 || status >= 300) throw new MeetingPlatformError('platform_unavailable');
    const accessToken = text(body.access_token);
    if (accessToken === '') throw new MeetingPlatformError('platform_unavailable');
    const lifetime = Number(body.expires_in);
    return {
      accessToken,
      refreshToken: text(body.refresh_token) || credential.refreshToken,
      expiresAt: new Date(this.now().getTime() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000),
    };
  }
}
