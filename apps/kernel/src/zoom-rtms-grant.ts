// SPDX-License-Identifier: AGPL-3.0-only
// The stream grant of the meeting bot (L4b-3b, issue #6152, ADR-0052): what the kernel hands the bot container for ONE stream of ONE Zoom meeting, and nothing it must not hold.
//   - The stream addresses (`server_urls`) a Zoom Realtime Media Streams notice carries are checked against a FIXED Zoom host list before anything is minted: a wss:// address, port 443, no credentials, a host
//     of zoom.us or below it. One address that is not makes the whole grant refused, and nothing is minted. The addresses are never logged, never in an audit row and never in an error message; only the
//     session that holds the grant is given the one it connects to.
//   - The handshake signature Zoom's signaling server asks for (HMAC-SHA256 of `client_id,meeting_uuid,rtms_stream_id` under the app's client secret, hex) is computed HERE, so the bot container never holds the
//     Zoom client secret. The container checks the same host list again on its side (apps/bot/src/grant.ts); the two lists are the same on purpose.
//   - The result is the JSON the container reads once from its standard input (the BotGrant of apps/bot/src/grant.ts): the stream, the Ludy meeting it records into, the one-time token the bot redeems at
//     /api/bot/exchange, and when it ends. The meeting and the token come from the bot session, never from the webhook body (#7099). Nothing calls this yet: the doorbell (zoom-rtms-doorbell.ts) only binds a stream to its session (#7112); the kernel makes a fresh grant when an agent launches the stream (the launch slice, which waits for the owner decision on ADR-0052), and then uses this.
//     The test apps/bot/test/grant-contract.test.ts feeds this output through the container's own parser and exchange, so the two sides cannot drift apart again.
// Pure functions: no clock but the one passed in, no network, no database. Wiring them to the doorbell's notice (#6091) and to the bot session is a later step of #6152.
import { createHmac } from 'node:crypto';

// The only hosts a stream may come from: zoom.us and everything below it. A fixed list on purpose (an operator cannot widen it from the environment; a new Zoom domain is a code change and a review).
export const ZOOM_RTMS_HOST_SUFFIXES: readonly string[] = ['.zoom.us'];
// A notice names a few addresses at most; more is a malformed or hostile one.
export const MAX_RTMS_SERVER_URLS = 8;
// A grant is short-lived by design: the longest meeting the kernel accepts, and a quarter of an hour of grace (ADR-0052). The same number as the container's MAX_GRANT_SECONDS.
export const MAX_STREAM_GRANT_SECONDS = 4 * 3600 + 900;

type StreamGrantErrorCode = 'RTMS_URLS_INVALID' | 'RTMS_HOST_REFUSED' | 'RTMS_FIELD_INVALID' | 'RTMS_SECRET_MISSING';
export class StreamGrantError extends Error {
  readonly code: StreamGrantErrorCode;
  constructor(code: StreamGrantErrorCode) {
    // The message is the code and never a value of the notice: an address or an id can ride in an error.
    super(code);
    this.name = 'StreamGrantError';
    this.code = code;
  }
}

const ID = /^[A-Za-z0-9_=+/.-]{1,200}$/;
const CLIENT_ID = /^[A-Za-z0-9_.-]{1,200}$/;
// The token the container redeems at /api/bot/exchange: exactly what that route accepts (32 random bytes, base64url; BOT_SECRET_FORMAT in auth-bot.ts, the same shape as the grant of meetings.bot.start). A looser rule here
// would mint a grant the exchange refuses (#7099).
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MEETING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Whether one address is one a Zoom stream may use: wss, port 443 (or none), no credentials, and a host that is zoom.us or under it. Lower case on the host; an IP literal never matches a suffix.
export function rtmsAddressAllowed(address: unknown): boolean {
  if (typeof address !== 'string' || address.length === 0 || address.length > 2048) return false;
  // A fragment never reaches the server and Node's WebSocket throws on it (the bot checks the same): refused, `#` alone included.
  if (address.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== 'wss:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) return false;
  const host = url.hostname.toLowerCase();
  return ZOOM_RTMS_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

// Drops only `srt://` transport entries from a notice's `server_urls` (Zoom sends both `wss://` and `srt://` per stream); all other entries stay so `ws://`, `http://` or non-Zoom hosts still fail closed in `checkRtmsServerUrls`.
export function selectRtmsWsUrls(serverUrls: readonly string[]): string[] {
  return serverUrls.filter((entry) => !/^srt:/i.test(entry));
}

// The first address of a notice's `server_urls`, once every one of them has passed. Throws StreamGrantError (never with an address in it) for a value that is not a short list of strings, or when any one address is refused.
export function checkRtmsServerUrls(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RTMS_SERVER_URLS) throw new StreamGrantError('RTMS_URLS_INVALID');
  for (const address of value) {
    if (typeof address !== 'string') throw new StreamGrantError('RTMS_URLS_INVALID');
    if (!rtmsAddressAllowed(address)) throw new StreamGrantError('RTMS_HOST_REFUSED');
  }
  return value[0] as string;
}

// The handshake signature of a Zoom RTMS stream: HMAC-SHA256, hex, of `client_id,meeting_uuid,rtms_stream_id` under the Zoom app's client secret.
export function rtmsHandshakeSignature(clientId: string, clientSecret: string, meetingUuid: string, streamId: string): string {
  if (!CLIENT_ID.test(clientId) || !ID.test(meetingUuid) || !ID.test(streamId)) throw new StreamGrantError('RTMS_FIELD_INVALID');
  if (clientSecret.length === 0) throw new StreamGrantError('RTMS_SECRET_MISSING');
  return createHmac('sha256', clientSecret).update(`${clientId},${meetingUuid},${streamId}`).digest('hex');
}

export interface StreamGrantInput {
  // The `server_urls` of the verified notice, as it came.
  serverUrls: unknown;
  // Zoom's own id of the meeting (the signature and the media handshake use it).
  meetingUuid: string;
  streamId: string;
  // Ludy's meeting the bot session records into: the container sends it with the token to the exchange.
  meetingId: string;
  // Zoom app credentials of the kernel (ZOOM_OAUTH_CLIENT_ID and _SECRET); the secret never leaves this function but as the signature it makes.
  clientId: string;
  clientSecret: string;
  // The one-time token of the bot session (meetings.bot.start), which the container redeems at /api/bot/exchange for the token its chunk sink presents.
  sinkToken: string;
  nowMs: number;
  // How long the grant lasts, at most MAX_STREAM_GRANT_SECONDS.
  maxSeconds: number;
}

// The text of the grant for the bot container, or a StreamGrantError. Nothing is minted unless every address of the notice is a Zoom one.
export function mintStreamGrant(input: StreamGrantInput): string {
  const serverUrl = checkRtmsServerUrls(input.serverUrls);
  if (!TOKEN.test(input.sinkToken) || !MEETING_ID.test(input.meetingId) || !Number.isInteger(input.maxSeconds) || input.maxSeconds < 1 || input.maxSeconds > MAX_STREAM_GRANT_SECONDS) throw new StreamGrantError('RTMS_FIELD_INVALID');
  const signature = rtmsHandshakeSignature(input.clientId, input.clientSecret, input.meetingUuid, input.streamId);
  return JSON.stringify({
    version: 1,
    stream: { serverUrl, meetingUuid: input.meetingUuid, streamId: input.streamId, signature },
    sinkToken: input.sinkToken,
    meetingId: input.meetingId,
    expiresAtMs: input.nowMs + input.maxSeconds * 1000,
    maxSeconds: input.maxSeconds,
  });
}
