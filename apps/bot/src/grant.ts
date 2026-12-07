// SPDX-License-Identifier: AGPL-3.0-only
// The grant crove-bot is started with (L4b-4, #6082, ADR-0052): everything the container knows. It names one stream of one meeting, carries the handshake signature the kernel already computed (the Zoom app's client
// secret never reaches this container: the kernel signs `client_id,meeting_uuid,rtms_stream_id` and puts the result here), an opaque token for the chunk endpoint, and when it ends. It is read once from standard
// input at start, never from an environment variable or an argument (those show in `docker inspect` and `ps`), and nothing of it is ever logged.
//
// The egress allowlist is checked here as well as by the network the container runs on: the stream address of the grant, and the media address Zoom's signaling server answers with, must be a wss:// address on an allowed
// host (default: Zoom's own domain), on port 443, with no credentials in it. An address that is not is refused before a socket is opened, so a forged or confused grant cannot point the reader at another host.

export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['.zoom.us'];
// A grant is short-lived by design: nothing here runs for longer than the longest meeting the kernel accepts (ADR-0052: 4 hours and a quarter of an hour of grace).
export const MAX_GRANT_SECONDS = 4 * 3600 + 900;
export const MAX_GRANT_BYTES = 16 * 1024;

type GrantErrorCode = 'GRANT_MALFORMED' | 'GRANT_EXPIRED' | 'GRANT_HOST_REFUSED';
export class GrantError extends Error {
  readonly code: GrantErrorCode;
  constructor(code: GrantErrorCode) {
    // The message is the code and never a value of the grant.
    super(code);
    this.name = 'GrantError';
    this.code = code;
  }
}

export interface BotGrant {
  stream: {
    serverUrl: string;
    meetingUuid: string;
    streamId: string;
    signature: string;
  };
  // Opaque to this package: the chunk sink (the kernel's endpoint, #6081) takes it.
  sinkToken: string;
  expiresAtMs: number;
  maxSeconds: number;
  // Optional on stdin when BOT_KERNEL_URL is unset (keeps --network none image checks returning 78); required once wired.
  meetingId?: string;
}

const ID = /^[A-Za-z0-9_=+/.-]{1,200}$/;
const SIGNATURE = /^[A-Za-z0-9_=+/.-]{16,512}$/;
const TOKEN = /^[A-Za-z0-9_=+/.-]{16,2048}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

export class KernelUrlError extends Error {
  readonly code = 'KERNEL_URL_INVALID' as const;
  constructor() {
    // The message is a fixed word: the address is never repeated.
    super('KERNEL_URL_INVALID');
    this.name = 'KernelUrlError';
  }
}

export function parseKernelUrl(value: string | undefined): URL | null {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new KernelUrlError();
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new KernelUrlError();
  }
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url;
}

// `.zoom.us` allows zoom.us and every host under it; `media.example.test` allows that host alone. IP addresses are allowed only by an exact entry. Empty entries are dropped. Setting the variable REPLACES the Zoom
// default (it does not add to it): an operator who sets it lists every host the stream may come from, Zoom's included. An entry must have at least two labels after any leading dot (`.com`, `.us` and a lone `.` would
// allow a whole registry), only letters, digits and hyphens in each label, and no scheme, port, path or wildcard: an entry that does not is refused and the bot does not start.
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export class AllowlistError extends Error {
  constructor() {
    // The message is a fixed word: the entry is not repeated.
    super('ALLOWLIST_INVALID');
    this.name = 'AllowlistError';
  }
}
export function parseAllowedHosts(value: string | undefined): readonly string[] {
  const list = (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  for (const entry of list) {
    const suffix = entry.startsWith('.');
    const labels = (suffix ? entry.slice(1) : entry).split('.');
    if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) throw new AllowlistError();
    // A suffix whose last label is all digits (`.0.0.1`, `.169.254`) is the tail of an IPv4 address, not a registry: it would allow a whole range of addresses. An exact entry may still be an IPv4 address.
    if (suffix && /^[0-9]+$/.test(labels[labels.length - 1] as string)) throw new AllowlistError();
  }
  return list.length > 0 ? list : DEFAULT_ALLOWED_HOSTS;
}

// An IPv4 address as the URL parser writes it (it turns 0x7f.1 and 2130706433 into 127.0.0.1 first) or an IPv6 one in brackets: such a host is never matched by a suffix, only by an exact entry.
const IP_HOST = /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|\[[0-9a-f:.]+\])$/;
export function hostAllowed(address: string, allowed: readonly string[]): boolean {
  // A fragment never reaches the server and Node's WebSocket throws on it: refused here, so the bot ends BAD_SERVER_URL at once and not after a minute of reconnects. `#` alone leaves url.hash empty, so the text is read.
  if (address.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== 'wss:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  if (IP_HOST.test(host)) return allowed.some((entry) => !entry.startsWith('.') && entry === host);
  return allowed.some((entry) => (entry.startsWith('.') ? host === entry.slice(1) || host.endsWith(entry) : host === entry));
}

// Reads the text of a grant. Throws GrantError, never with a value of the grant in it.
export function parseGrant(text: string, nowMs: number, allowed: readonly string[]): BotGrant {
  if (text.length === 0 || text.length > MAX_GRANT_BYTES) throw new GrantError('GRANT_MALFORMED');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GrantError('GRANT_MALFORMED');
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.stream)) throw new GrantError('GRANT_MALFORMED');
  // Strict: a key the bot does not know is a grant it was not written for.
  if (!hasOnly(parsed, ['version', 'stream', 'sinkToken', 'expiresAtMs', 'maxSeconds', 'meetingId']) || !hasOnly(parsed.stream, ['serverUrl', 'meetingUuid', 'streamId', 'signature'])) throw new GrantError('GRANT_MALFORMED');
  const { serverUrl, meetingUuid, streamId, signature } = parsed.stream;
  const { sinkToken, expiresAtMs, maxSeconds, meetingId } = parsed;
  if (typeof serverUrl !== 'string' || typeof meetingUuid !== 'string' || !ID.test(meetingUuid) || typeof streamId !== 'string' || !ID.test(streamId)) throw new GrantError('GRANT_MALFORMED');
  if (typeof signature !== 'string' || !SIGNATURE.test(signature) || typeof sinkToken !== 'string' || !TOKEN.test(sinkToken)) throw new GrantError('GRANT_MALFORMED');
  if (meetingId !== undefined && (typeof meetingId !== 'string' || !UUID.test(meetingId))) throw new GrantError('GRANT_MALFORMED');
  if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs) || typeof maxSeconds !== 'number' || !Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > MAX_GRANT_SECONDS) {
    throw new GrantError('GRANT_MALFORMED');
  }
  if (expiresAtMs <= nowMs || expiresAtMs - nowMs > MAX_GRANT_SECONDS * 1000) throw new GrantError('GRANT_EXPIRED');
  if (!hostAllowed(serverUrl, allowed)) throw new GrantError('GRANT_HOST_REFUSED');
  return {
    stream: { serverUrl, meetingUuid, streamId, signature },
    sinkToken,
    expiresAtMs,
    maxSeconds,
    ...(meetingId !== undefined ? { meetingId } : {}),
  };
}
