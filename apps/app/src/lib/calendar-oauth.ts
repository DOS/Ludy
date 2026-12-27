// SPDX-License-Identifier: AGPL-3.0-only
// Small facts about the calendar providers the screens need (Meetings B3, #3167): which OAuth dialog a stored connection belongs to, and whether an answer that came back through the
// address bar means the member's Microsoft tenant needs its administrator to allow the app first.
import type { CalendarConnectionView, CalendarOAuthProvider } from '@ludy/kernel-contract';
import { takeMigratedItem, writeMigratedItem } from './storage-migrate.ts';

const MICROSOFT_AUTH_HOST = 'login.microsoftonline.com';
const MICROSOFT_ADMIN_CONSENT_PATH = '/organizations/adminconsent';
const MICROSOFT_ADMIN_CONSENT_BASE = `https://${MICROSOFT_AUTH_HOST}${MICROSOFT_ADMIN_CONSENT_PATH}`;

const MAX_URL_LENGTH = 4096;
const MAX_CLIENT_ID_LENGTH = 128;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_STATE_LENGTH = 256;
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_ERROR_DESCRIPTION_LENGTH = 2048;

const CONTROL_OR_INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const WHITESPACE_RE = /\s/;
const ADMIN_CONSENT_AADSTS_RE = /\bAADSTS(?:65001|90094|90095)\b/;
const WORD_CHAR_RE = /\w/;

function parseClientId(raw: string | null): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CLIENT_ID_LENGTH) return null;
  if (CONTROL_OR_INVISIBLE_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || WHITESPACE_RE.test(trimmed)) return null;
  return trimmed;
}

function parseSafeRedirectUri(raw: string | null): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_REDIRECT_URI_LENGTH) return null;
  if (CONTROL_OR_INVISIBLE_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hostname === '') return null;
  if (parsed.protocol === 'https:') {
    const canonical = parsed.toString();
    return canonical.length <= MAX_REDIRECT_URI_LENGTH ? canonical : null;
  }
  if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    const canonical = parsed.toString();
    return canonical.length <= MAX_REDIRECT_URI_LENGTH ? canonical : null;
  }
  return null;
}

function extractMicrosoftConsentParams(url: URL): { clientId: string; redirectUri: string } | null {
  const clientIds = url.searchParams.getAll('client_id');
  const redirectUris = url.searchParams.getAll('redirect_uri');
  if (clientIds.length !== 1 || redirectUris.length !== 1) return null;
  const clientId = parseClientId(clientIds[0] ?? null);
  const redirectUri = parseSafeRedirectUri(redirectUris[0] ?? null);
  if (clientId === null || redirectUri === null) return null;
  return { clientId, redirectUri };
}

function parseOAuthState(state: unknown): string | null {
  if (typeof state !== 'string' || state.length === 0 || state.length > MAX_STATE_LENGTH) return null;
  if (CONTROL_OR_INVISIBLE_RE.test(state) || WHITESPACE_RE.test(state)) return null;
  return state;
}

function validateAdminConsentUrl(link: unknown): string | null {
  if (typeof link !== 'string' || link.length === 0 || link.length > MAX_URL_LENGTH) return null;
  if (CONTROL_OR_INVISIBLE_RE.test(link)) return null;
  const trimmed = link.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== MICROSOFT_AUTH_HOST ||
    parsed.pathname !== MICROSOFT_ADMIN_CONSENT_PATH ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== '' ||
    trimmed.includes('#')
  ) {
    return null;
  }
  for (const key of parsed.searchParams.keys()) {
    if (key !== 'client_id' && key !== 'redirect_uri') return null;
  }
  const consent = extractMicrosoftConsentParams(parsed);
  if (consent === null) return null;
  const canonical = new URL(MICROSOFT_ADMIN_CONSENT_BASE);
  canonical.searchParams.set('client_id', consent.clientId);
  canonical.searchParams.set('redirect_uri', consent.redirectUri);
  const serialized = canonical.toString();
  return serialized.length <= MAX_URL_LENGTH ? serialized : null;
}

// The OAuth provider id of the connect dialog for a stored connection's provider.
export function oauthProviderOf(provider: string): CalendarOAuthProvider | null {
  return provider === 'google' ? 'google_calendar' : provider === 'microsoft' ? 'microsoft_calendar' : null;
}

// Whether a connection's write-back switch is shown to the member: they edit, the connection works, and for Google and Microsoft it is shown even without the grant (the screen then offers to connect
// again and ask for it). CalDAV has no grant to ask for (its label is set by the connect), so a CalDAV connection without it shows nothing: there is nothing to reconnect and no switch that could succeed.
export function offersWriteBack(
  connection: { provider: string; status: string; canWriteBack: boolean } | null | undefined,
  canEdit: boolean,
): boolean {
  if (canEdit !== true || connection === null || typeof connection !== 'object') return false;
  try {
    const { provider, status, canWriteBack } = connection;
    if (status !== 'active') return false;
    if (provider === 'google' || provider === 'microsoft') return true;
    if (provider === 'caldav') return canWriteBack === true;
    return false;
  } catch {
    return false;
  }
}

// The error a Microsoft tenant sends back to the redirect address when its administrator has not allowed the app: consent_required, or an AADSTS65001 (not consented) or AADSTS90094 (the grant
// requires admin permission) or AADSTS90095 (admin approval is required, a tenant with an admin-consent workflow) in the description. A member's own "no" (access_denied with AADSTS65004) is not this.
export function needsAdminConsent(provider: string, params: URLSearchParams): boolean {
  // The calendar's OAuth provider id and the Teams recording import's connect provider (C4, #3176): both go through a Microsoft tenant's administrator consent.
  if (provider !== 'microsoft_calendar' && provider !== 'microsoft_teams') return false;
  if (!(params instanceof URLSearchParams)) return false;
  try {
    const error = params.get('error');
    if (typeof error === 'string' && error.length <= MAX_ERROR_CODE_LENGTH && error.trim().toLowerCase() === 'consent_required') {
      return true;
    }
    const description = params.get('error_description');
    if (typeof description !== 'string' || description === '') return false;
    const truncated = description.length > MAX_ERROR_DESCRIPTION_LENGTH;
    const bounded = truncated ? description.slice(0, MAX_ERROR_DESCRIPTION_LENGTH) : description;
    const match = ADMIN_CONSENT_AADSTS_RE.exec(bounded);
    if (match === null) return false;
    if (truncated && match.index + match[0].length === MAX_ERROR_DESCRIPTION_LENGTH && WORD_CHAR_RE.test(description.charAt(MAX_ERROR_DESCRIPTION_LENGTH))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

// The address an administrator opens to allow the app for their whole Microsoft 365 organization, built from the authorize address the connect used (its application id and return address,
// both public): Microsoft's admin consent endpoint on the generic `organizations` tenant. Null for anything that is not a Microsoft authorize address.
export function adminConsentLink(authorizeUrl: string): string | null {
  if (typeof authorizeUrl !== 'string' || authorizeUrl.length === 0 || authorizeUrl.length > MAX_URL_LENGTH) return null;
  if (CONTROL_OR_INVISIBLE_RE.test(authorizeUrl)) return null;
  const trimmed = authorizeUrl.trim();
  if (trimmed === '') return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== MICROSOFT_AUTH_HOST ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return null;
  }
  const consent = extractMicrosoftConsentParams(url);
  if (consent === null) return null;
  const link = new URL(MICROSOFT_ADMIN_CONSENT_BASE);
  link.searchParams.set('client_id', consent.clientId);
  link.searchParams.set('redirect_uri', consent.redirectUri);
  return validateAdminConsentUrl(link.toString());
}

// The link is kept with the attempt (under its state) so the callback page, which comes back through the provider's redirect, can show it; read once, like the attempt itself.
const LINK_PREFIX = 'ludy.oauth.admin-link.';
const LEGACY_LINK_PREFIX = 'crove.oauth.admin-link.';
export function rememberAdminLink(state: string, link: string): void {
  const safeState = parseOAuthState(state);
  const safeLink = validateAdminConsentUrl(link);
  if (safeState === null || safeLink === null) return;
  try {
    writeMigratedItem(sessionStorage, LINK_PREFIX + safeState, LEGACY_LINK_PREFIX + safeState, safeLink);
  } catch {
    // Storage off: the page then says what to ask without a link.
  }
}
export function takeAdminLink(state: string): string | null {
  const safeState = parseOAuthState(state);
  if (safeState === null) return null;
  try {
    const link = takeMigratedItem(sessionStorage, LINK_PREFIX + safeState, LEGACY_LINK_PREFIX + safeState);
    if (link === null) return null;
    // Only the address this module builds is shown back: the right host, path, and validated params, nothing else.
    return validateAdminConsentUrl(link);
  } catch {
    return null;
  }
}

// Connecting again grants exactly what is asked, so reconnect asks for the capabilities the member's connection already has
// (it must not silently drop write-back or the read of meetings).
export function keepOf(
  rows: readonly CalendarConnectionView[],
  provider: 'google' | 'microsoft',
): { writeBack?: boolean; readEvents?: boolean } {
  const own = rows.find((c) => c.provider === provider);
  return { ...(own?.canWriteBack ? { writeBack: true } : {}), ...(own?.canReadEvents ? { readEvents: true } : {}) };
}
