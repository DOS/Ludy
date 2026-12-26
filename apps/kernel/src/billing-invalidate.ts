// SPDX-License-Identifier: AGPL-3.0-only
// Signed internal billing cache-invalidation route verifier and Postgres LISTEN listener (#12738 Slice 1D,
// docs/plan/ludy-cloud-billing-entitlements.md Section 4.5).
// Self-host deployments leave BILLING_ENTITLEMENTS_URL unset so POST /api/internal/billing/invalidate returns opaque 404.
import { createHmac, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { z } from 'zod';
import {
  BILLING_HEADER_KEY_ID,
  BILLING_HEADER_SIGNATURE,
  BILLING_HEADER_TIMESTAMP,
  ENTITLEMENT_REPLAY_WINDOW_SECONDS,
  normalizeCanonicalOrgId,
  sha256Hex,
  signBillingCanonical,
} from './billing-http.ts';

export const BILLING_INVALIDATE_PATH = '/api/internal/billing/invalidate';
export const BILLING_INVALIDATE_CHANNEL = 'ludy_billing_invalidate';
export const BILLING_INVALIDATE_MAX_BYTES = 4 * 1024;
export const BILLING_INVALIDATE_PER_MINUTE = 120;

const UNIX_SECONDS_RE = /^\d{1,12}$/;
const SIGNATURE_V1_RE = /^v1=([0-9a-f]{64})$/;

const zInvalidateBody = z.strictObject({
  orgId: z.string().min(1).max(64),
});

export interface BillingInvalidateKeyConfig {
  readonly keyId: string;
  readonly secret: string;
  readonly previousKeyId?: string | undefined;
  readonly previousSecret?: string | undefined;
}

export interface BillingInvalidateRequest {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly rawBody: Uint8Array;
}

export type BillingInvalidateVerifyResult =
  | { readonly ok: true; readonly orgId: string }
  | { readonly ok: false; readonly status: 400 | 401; readonly code: 'INVALID_PAYLOAD' | 'UNAUTHORIZED' };

export function buildBillingInvalidateCanonical(timestamp: string, bodyHash: string): string {
  return `POST\n${BILLING_INVALIDATE_PATH}\n${timestamp}\n${bodyHash}`;
}

export function signBillingInvalidateRequest(
  secret: string,
  timestamp: string,
  rawBody: Uint8Array | Buffer | string,
): string {
  return signBillingCanonical(secret, buildBillingInvalidateCanonical(timestamp, sha256Hex(rawBody)));
}

function headerValue(headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const direct = headers[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function verifyHmac(secret: string, canonical: string, signatureHeader: string | undefined): boolean {
  if (!signatureHeader) return false;
  const match = SIGNATURE_V1_RE.exec(signatureHeader.trim());
  if (!match || !match[1]) return false;
  const provided = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(canonical).digest();
  if (provided.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(expected, provided);
}

export function verifyBillingInvalidateRequest(
  config: BillingInvalidateKeyConfig,
  request: BillingInvalidateRequest,
  nowMs: number = Date.now(),
): BillingInvalidateVerifyResult {
  const keyRing = new Map<string, string>();
  keyRing.set(config.keyId, config.secret);
  if (config.previousKeyId && config.previousSecret) {
    keyRing.set(config.previousKeyId, config.previousSecret);
  }

  const kid = headerValue(request.headers, BILLING_HEADER_KEY_ID)?.trim() ?? '';
  const secret = keyRing.get(kid);
  if (!secret) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }

  const tsRaw = headerValue(request.headers, BILLING_HEADER_TIMESTAMP)?.trim() ?? '';
  if (!UNIX_SECONDS_RE.test(tsRaw)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }
  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > ENTITLEMENT_REPLAY_WINDOW_SECONDS) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }

  const bodyHash = sha256Hex(request.rawBody);
  const canonical = buildBillingInvalidateCanonical(tsRaw, bodyHash);
  const sig = headerValue(request.headers, BILLING_HEADER_SIGNATURE);
  if (!verifyHmac(secret, canonical, sig)) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(request.rawBody).toString('utf8'));
  } catch {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD' };
  }
  const parsed = zInvalidateBody.safeParse(parsedJson);
  if (!parsed.success) {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD' };
  }
  const orgId = normalizeCanonicalOrgId(parsed.data.orgId);
  if (!orgId) {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD' };
  }
  return { ok: true, orgId };
}

export interface BillingInvalidateListener {
  close(): Promise<void>;
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Starts a dedicated PostgreSQL LISTEN client on ludy_billing_invalidate with automatic reconnect backoff.
 * On each valid canonical UUID orgId payload, invokes onInvalidate(orgId) so all 4 in-process caches are cleared.
 */
export async function startBillingInvalidateListener(options: {
  connectionString: string;
  onInvalidate: (orgId: string) => void;
  warn?: (message: string) => void;
  failFastOnInitialConnect?: boolean;
}): Promise<BillingInvalidateListener> {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let closed = false;
  let client: pg.Client | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = RECONNECT_INITIAL_MS;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect().catch((error: unknown) => {
        warn(
          `[billing-invalidate] reconnect failed: ${error instanceof Error ? error.name : 'unknown'}`,
        );
        scheduleReconnect();
      });
    }, delay);
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    const next = new pg.Client({
      connectionString: options.connectionString,
      application_name: 'ludy-billing-invalidate-listen',
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    next.on('error', (error) => {
      warn(`[billing-invalidate] listen connection error: ${error.name}`);
      if (client === next) {
        client = null;
        void next.end().catch(() => undefined);
        scheduleReconnect();
      }
    });
    next.on('end', () => {
      if (client === next) {
        client = null;
        scheduleReconnect();
      }
    });
    next.on('notification', (msg) => {
      if (msg.channel !== BILLING_INVALIDATE_CHANNEL) return;
      const orgId = normalizeCanonicalOrgId(msg.payload ?? '');
      if (!orgId) return;
      try {
        options.onInvalidate(orgId);
      } catch (error) {
        warn(
          `[billing-invalidate] handler error orgId=${orgId.slice(0, 8)} ${error instanceof Error ? error.name : 'unknown'}`,
        );
      }
    });
    await next.connect();
    if (closed) {
      await next.end().catch(() => undefined);
      return;
    }
    try {
      await next.query(`LISTEN ${BILLING_INVALIDATE_CHANNEL}`);
    } catch (error) {
      await next.end().catch(() => undefined);
      throw error;
    }
    if (closed) {
      await next.end().catch(() => undefined);
      return;
    }
    client = next;
    backoffMs = RECONNECT_INITIAL_MS;
  };

  try {
    await connect();
  } catch (error) {
    if (options.failFastOnInitialConnect) throw error;
    warn(
      `[billing-invalidate] initial listen connect failed, retrying in background: ${error instanceof Error ? error.name : 'unknown'}`,
    );
    scheduleReconnect();
  }

  return {
    async close(): Promise<void> {
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const active = client;
      client = null;
      if (active) {
        await active.end().catch(() => undefined);
      }
    },
  };
}
