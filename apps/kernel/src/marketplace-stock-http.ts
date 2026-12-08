// SPDX-License-Identifier: AGPL-3.0-only
// Shared write-only HTTP transport, rate-limit backoff, and partner-app credential wrapper for marketplace
// stock write-back (#7361, Build 14e-2, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Strictly enforces HTTPS, allowlisted host, zero redirects, bounded response size, and fail-closed fate
// classification: timeouts, 5xx, network errors, redirects, malformed 2xx JSON, and exhausted 429 retries
// always end as `ambiguous` and are NEVER blindly retried after the platform may have accepted the write.
import type { MarketplaceStockWriteOutcome, MarketplaceStockWriteRequest, MarketplaceStockWriter } from '@ludy/mod-finance';
import { readCappedAnswer, type Fetch } from './marketplace-adapter-kit.ts';
import { resolvePartnerSecret, type PartnerApp } from './marketplace-partner-app.ts';

export const STOCK_WRITE_MAX_ANSWER_BYTES = 64_000;
export const STOCK_WRITE_TIMEOUT_MS = 15_000;
export const STOCK_WRITE_MAX_429_RETRIES = 2;
export const STOCK_WRITE_MAX_RETRY_AFTER_MS = 15_000;
export const STOCK_WRITE_BASE_BACKOFF_MS = 1_000;
export const STOCK_WRITE_MAX_QUANTITY = 10_000_000;

const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Sanitizes a platform error code or request id into a bounded, safe token (<= 128 chars, zero PII/credentials).
export function sanitizeStockErrorCode(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  if (SAFE_CODE_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .replace(/[^A-Za-z0-9_.:-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 128);
  return cleaned.length > 0 && SAFE_CODE_RE.test(cleaned) ? cleaned : fallback;
}

// Parses an HTTP Retry-After header (delta-seconds or HTTP-date) and clamps to [0, maxMs].
export function parseRetryAfterMs(header: string | null, nowMs: number, maxMs = STOCK_WRITE_MAX_RETRY_AFTER_MS): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (trimmed.length === 0) return null;
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Math.min(maxMs, Math.max(0, seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(maxMs, Math.max(0, dateMs - nowMs));
  }
  return null;
}

export interface StockHttpRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type StockHttpResult =
  | { readonly kind: 'json'; readonly status: number; readonly ok: boolean; readonly body: Record<string, unknown> }
  | { readonly kind: 'http_error'; readonly status: number }
  | { readonly kind: 'ambiguous'; readonly errorCode: string };

export interface StockHttpOptions {
  // Already bound to the platform's allowlisted host via hostBoundFetch.
  readonly fetch: Fetch;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly max429Retries?: number;
  readonly maxAnswerBytes?: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Executes a signed POST stock update request with bounded retry ONLY on explicit HTTP 429.
// Never retries on timeout, network error, redirect, or 5xx. Never logs or echoes URLs, tokens, or secrets.
export async function executeStockWriteHttp(options: StockHttpOptions, buildRequest: () => StockHttpRequest): Promise<StockHttpResult> {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = options.max429Retries ?? STOCK_WRITE_MAX_429_RETRIES;
  const maxAnswerBytes = options.maxAnswerBytes ?? STOCK_WRITE_MAX_ANSWER_BYTES;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const req = buildRequest();
    let response: Response;
    try {
      response = await options.fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { kind: 'ambiguous', errorCode: 'TIMEOUT' };
      }
      return { kind: 'ambiguous', errorCode: 'NETWORK_ERROR' };
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel?.().catch(() => undefined);
      return { kind: 'ambiguous', errorCode: 'REDIRECT_REFUSED' };
    }

    if (response.status === 429) {
      const retryAfterHeader = response.headers.get('retry-after');
      await response.body?.cancel?.().catch(() => undefined);
      if (attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader, now().getTime());
        const backoffMs = Math.min(STOCK_WRITE_MAX_RETRY_AFTER_MS, STOCK_WRITE_BASE_BACKOFF_MS * 2 ** attempt);
        await sleep(retryAfterMs !== null ? retryAfterMs : backoffMs);
        continue;
      }
      return { kind: 'ambiguous', errorCode: 'HTTP_429_EXHAUSTED' };
    }

    if (response.status >= 500) {
      await response.body?.cancel?.().catch(() => undefined);
      return { kind: 'ambiguous', errorCode: `HTTP_${response.status}` };
    }

    let text: string;
    try {
      text = await readCappedAnswer(response, () => new Error('RESPONSE_TOO_LARGE'), maxAnswerBytes);
    } catch {
      return { kind: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (response.status >= 400 && response.status < 500) {
        return { kind: 'http_error', status: response.status };
      }
      return { kind: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
    }

    if (!isPlainRecord(parsed)) {
      if (response.status >= 400 && response.status < 500) {
        return { kind: 'http_error', status: response.status };
      }
      return { kind: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
    }

    return { kind: 'json', status: response.status, ok: response.ok, body: parsed };
  }

  return { kind: 'ambiguous', errorCode: 'HTTP_429_EXHAUSTED' };
}

// Wraps a MarketplaceStockWriter so partner-app connections have deployment credentials resolved before signing,
// while own-app connections pass through untouched.
export function withPartnerAppStockWriter(writer: MarketplaceStockWriter, app: PartnerApp): MarketplaceStockWriter {
  return Object.freeze({
    id: writer.id,
    offline: writer.offline,
    minSpacingMs: writer.minSpacingMs,
    async updateStock(credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome> {
      const resolved = resolvePartnerSecret(credential, app);
      if ('problem' in resolved) {
        return { outcome: 'failed', errorCode: resolved.problem };
      }
      return writer.updateStock(resolved.secret, req);
    },
  });
}
