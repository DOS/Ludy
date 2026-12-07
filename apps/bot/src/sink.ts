// SPDX-License-Identifier: AGPL-3.0-only
// Where the pieces go: the kernel's bot endpoints (L4b-3, #6081). `exchangeGrant` redeems the single-use grant token once for a session bearer token, and `createHttpSink` posts each WAV piece in order and maps the HTTP answer to stored, duplicate, refused or retry.
import type { BotGrant } from './grant.ts';
import type { ChunkSink, Piece, SinkReply } from './session.ts';

export const EXCHANGE_TIMEOUT_MS = 10_000;
// Strictly below SINK_TIMEOUT_MS (15_000 ms) in session.ts so a timed-out HTTP call settles cleanly before the session piece timer fires.
export const CHUNK_TIMEOUT_MS = 12_000;
export const EXCHANGE_TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
// What the kernel's busy answers (429, and 503 UPLOAD_BUSY) ask for with `retry-after` is honoured up to this: a longer ask is read as this long, so a hostile or broken answer cannot hold a piece for ever.
export const RETRY_AFTER_CAP_MS = 30_000;

// `retry-after` as a whole number of seconds (the form the kernel sends), as milliseconds within the cap; null for a missing, dated or malformed one, which falls back to the backoff.
export function retryAfterMs(header: string | null): number | null {
  if (header === null || !/^[0-9]{1,6}$/.test(header.trim())) return null;
  return Math.min(Number(header.trim()) * 1000, RETRY_AFTER_CAP_MS);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const baseOf = (kernelUrl: URL): string => kernelUrl.toString().replace(/\/+$/, '');
const discardBody = (response: Response): void => {
  void response.body?.cancel().catch(() => undefined);
};

export type ExchangeResult = { ok: true; token: string } | { ok: false; reason: 'GRANT_REFUSED' | 'SINK_FAILED' };

export async function exchangeGrant(grant: BotGrant, kernelUrl: URL, fetchImpl: typeof fetch = fetch): Promise<ExchangeResult> {
  if (!grant.meetingId || !EXCHANGE_TOKEN_FORMAT.test(grant.sinkToken)) {
    return { ok: false, reason: 'GRANT_REFUSED' };
  }
  const url = `${baseOf(kernelUrl)}/api/bot/exchange`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant: grant.sinkToken, meetingId: grant.meetingId }),
      redirect: 'error',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: 'SINK_FAILED' };
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    discardBody(response);
    return { ok: false, reason: 'GRANT_REFUSED' };
  }
  if (response.status !== 200) {
    discardBody(response);
    return { ok: false, reason: 'SINK_FAILED' };
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: 'SINK_FAILED' };
  }
  if (!isRecord(data) || typeof data.token !== 'string' || !EXCHANGE_TOKEN_FORMAT.test(data.token)) {
    return { ok: false, reason: 'SINK_FAILED' };
  }
  return { ok: true, token: data.token };
}

export interface HttpSinkOptions {
  kernelUrl: URL;
  token: string;
  fetchImpl?: typeof fetch | undefined;
}

export function createHttpSink({ kernelUrl, token, fetchImpl = fetch }: HttpSinkOptions): ChunkSink {
  const baseUrl = baseOf(kernelUrl);
  return {
    async send(piece: Piece, startedAgoMs: number): Promise<SinkReply> {
      // `startedAgoMs` is how long before this call the audio began: the kernel reads it against the moment the recorder confirmed the notice, so no clock of the bot's is compared with the kernel's.
      const url = `${baseUrl}/api/bot/chunk?seq=${piece.seq}&lengthSeconds=${piece.lengthSeconds}&startedAgoMs=${Math.max(0, Math.round(startedAgoMs))}`;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'audio/wav',
            'content-length': String(piece.bytes.byteLength),
          },
          // Fixed Buffer view so Node fetch sends Content-Length without chunked Transfer-Encoding.
          body: Buffer.from(piece.bytes.buffer, piece.bytes.byteOffset, piece.bytes.byteLength) as unknown as NonNullable<RequestInit['body']>,
          redirect: 'error',
          signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
        });
      } catch {
        return 'retry';
      }
      if (response.status === 200) {
        let data: unknown;
        try {
          data = await response.json();
        } catch {
          return 'retry';
        }
        if (!isRecord(data)) return 'retry';
        if (data.duplicate === true) return 'duplicate';
        if (data.duplicate === false) return 'stored';
        return 'retry';
      }
      // A request the kernel calls malformed (400) is not a refused grant: it ends the run with its own reason, so an operator can tell a spent grant from a piece the kernel would not read.
      if (response.status === 400) {
        discardBody(response);
        return 'rejected';
      }
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404 ||
        response.status === 410 ||
        response.status === 413 ||
        response.status === 422
      ) {
        discardBody(response);
        return 'refused';
      }
      if (response.status === 409) {
        let data: unknown;
        try {
          data = await response.json();
        } catch {
          return 'refused';
        }
        // The notice is not confirmed yet, or the piece began before it: not a failure to try again (the same audio would be refused or would hold the audio of before the notice), an answer for the session to drop it.
        return isRecord(data) && (data.code === 'BOT_NOTICE_PENDING' || data.code === 'BOT_PIECE_BEFORE_NOTICE') ? 'notice' : 'refused';
      }
      const afterMs = response.status === 429 || response.status === 503 ? retryAfterMs(response.headers.get('retry-after')) : null;
      discardBody(response);
      return afterMs === null ? 'retry' : { answer: 'retry', afterMs };
    },
  };
}

export function createSink(kernelUrl: URL | null, token: string, fetchImpl?: typeof fetch): ChunkSink | null {
  if (kernelUrl === null) return null;
  return createHttpSink({ kernelUrl, token, fetchImpl });
}
