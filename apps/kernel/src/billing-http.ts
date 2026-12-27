// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral signed HTTP Billing adapter (docs/plan/ludy-cloud-billing-entitlements.md, Sections 2, 3, 4.1, and 7).
// Implements the Billing port for hosted deployments when BILLING_ENTITLEMENTS_URL is configured; self-hosted deployments
// leave BILLING_ENTITLEMENTS_URL unset and keep selfHostBilling with zero network calls.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { MODULE_IDS } from '@ludy/kernel-contract';
import { opsAlert } from './ops-alert.ts';

export const ENTITLEMENT_TTL_MS = 60_000;
export const ENTITLEMENT_TIMEOUT_MS = 3_000;
export const ENTITLEMENT_RETRY_MS = 10_000;
export const ENTITLEMENT_STALE_MAX_MS = 24 * 60 * 60 * 1_000;
export const ENTITLEMENT_REPLAY_WINDOW_SECONDS = 300;
export const ENTITLEMENT_MAX_BODY_BYTES = 64 * 1024;
export const ENTITLEMENT_CACHE_MAX = 5_000;

export const BILLING_HEADER_KEY_ID = 'x-ludy-billing-key-id';
export const BILLING_HEADER_TIMESTAMP = 'x-ludy-billing-timestamp';
export const BILLING_HEADER_SIGNATURE = 'x-ludy-billing-signature';
export const BILLING_HEADER_EXPIRES_AT = 'x-ludy-billing-expires-at';

export type BillingAiCurrency = 'VND' | 'USD';

export type BillingSubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'downgraded_to_free_opc';

export type BillingCoworkerSource = 'included' | 'addon' | 'combo' | 'founding_trial' | 'none';

export interface BillingSoftHardQuota {
  readonly soft: number | null;
  readonly hard: number | null;
}

export interface BillingQuotas {
  readonly seats: { readonly hard: number | null };
  readonly esignEnvelopesPerMonth: BillingSoftHardQuota;
  readonly outboundEmailsPerMonth: BillingSoftHardQuota;
  readonly storageBytes: BillingSoftHardQuota;
}

export interface BillingAiBudget {
  readonly currency: BillingAiCurrency;
  readonly billingPeriod: string;
  readonly monthlyCap: string;
  readonly topUpBalance: string;
  readonly topUpDeductedThisPeriod: string;
  readonly topUpExpiresAt: string | null;
}

export interface BillingCoworkerEntitlement {
  readonly key: string;
  readonly active: boolean;
  readonly source: BillingCoworkerSource;
  readonly trialEndsAt: string | null;
}

export interface BillingFoundingCohort {
  readonly member: boolean;
  readonly trialEndsAt: string | null;
}

export interface BillingSnapshot {
  readonly schemaVersion: 1;
  readonly orgId: string;
  readonly planKey: string;
  readonly subscriptionStatus: BillingSubscriptionStatus;
  readonly modules: readonly string[];
  readonly quotas: BillingQuotas;
  readonly aiBudget: BillingAiBudget;
  readonly coworkers: readonly BillingCoworkerEntitlement[];
  readonly foundingCohort?: BillingFoundingCohort | null;
  readonly generatedAt: string;
  readonly expiresAt: string;
}

export type BillingSnapshotResult =
  | { readonly kind: 'self_host' }
  | { readonly kind: 'fresh'; readonly snapshot: BillingSnapshot; readonly fetchedAt: number }
  | { readonly kind: 'stale'; readonly snapshot: BillingSnapshot; readonly fetchedAt: number; readonly staleSince: string }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface BillingHttpConfig {
  readonly baseUrl: string;
  readonly keyId: string;
  readonly secret: string;
  readonly previousKeyId?: string | undefined;
  readonly previousSecret?: string | undefined;
  readonly aiCurrency: BillingAiCurrency;
}

export interface BillingHttpDeps {
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  readonly error?: (message: string) => void;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export interface HttpBillingPort {
  entitlements(orgId: string): Promise<readonly string[]>;
  snapshot(orgId: string): Promise<BillingSnapshotResult>;
  invalidate(orgId: string): void;
}

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_MONEY_RE = /^\d{1,12}(\.\d{1,6})?$/;
const BILLING_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UNIX_SECONDS_RE = /^\d{1,12}$/;
const SIGNATURE_V1_RE = /^v1=([0-9a-f]{64})$/;
const VALID_MODULE_KEYS: ReadonlySet<string> = new Set<string>([...MODULE_IDS, 'full']);

const VN_MONTH_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
});

export function currentVietnamMonth(nowMs: number = Date.now()): string {
  const parts = VN_MONTH_FORMATTER.formatToParts(new Date(nowMs));
  const year = parts.find((p) => p.type === 'year')?.value ?? '';
  const month = parts.find((p) => p.type === 'month')?.value ?? '';
  return `${year}-${month}`;
}

export function normalizeCanonicalOrgId(orgId: string): string | null {
  if (typeof orgId !== 'string' || !CANONICAL_UUID_RE.test(orgId)) return null;
  return orgId.toLowerCase();
}

const zNonNegSafeInt = z
  .number()
  .int()
  .min(0)
  .refine((v) => Number.isSafeInteger(v), 'must be a safe non-negative integer');

const zSoftHardQuota = z
  .object({
    soft: zNonNegSafeInt.nullable(),
    hard: zNonNegSafeInt.nullable(),
  })
  .refine((q) => q.soft === null || q.hard === null || q.soft <= q.hard, 'soft ceiling must not exceed hard ceiling');

const zIsoTimestamp = z
  .string()
  .min(1)
  .max(64)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'must be a valid ISO-8601 timestamp');

const zDecimalMoney = z.string().regex(DECIMAL_MONEY_RE, 'must be a non-negative decimal string');

const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  orgId: z.string().regex(CANONICAL_UUID_RE, 'must be a canonical UUID'),
  planKey: z.string().min(1).max(64),
  subscriptionStatus: z.enum(['trialing', 'active', 'past_due', 'canceled', 'downgraded_to_free_opc']),
  modules: z.array(z.string().min(1).max(64)).max(64),
  quotas: z.object({
    seats: z.object({ hard: zNonNegSafeInt.nullable() }),
    esignEnvelopesPerMonth: zSoftHardQuota,
    outboundEmailsPerMonth: zSoftHardQuota,
    storageBytes: zSoftHardQuota,
  }),
  aiBudget: z.object({
    currency: z.enum(['VND', 'USD']),
    billingPeriod: z.string().regex(BILLING_PERIOD_RE, 'must be YYYY-MM'),
    monthlyCap: zDecimalMoney,
    topUpBalance: zDecimalMoney,
    topUpDeductedThisPeriod: zDecimalMoney,
    topUpExpiresAt: zIsoTimestamp.nullable(),
  }),
  coworkers: z
    .array(
      z.object({
        key: z.string().min(1).max(32),
        active: z.boolean(),
        source: z.enum(['included', 'addon', 'combo', 'founding_trial', 'none']),
        trialEndsAt: zIsoTimestamp.nullable(),
      }),
    )
    .max(32),
  foundingCohort: z
    .object({
      member: z.boolean(),
      trialEndsAt: zIsoTimestamp.nullable(),
    })
    .nullable()
    .optional(),
  generatedAt: zIsoTimestamp,
  expiresAt: zIsoTimestamp,
});

class BillingHttpError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = 'BillingHttpError';
    this.reason = reason;
  }
}

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function signBillingCanonical(secret: string, canonical: string): string {
  return `v1=${createHmac('sha256', secret).update(canonical).digest('hex')}`;
}

export function buildBillingRequestCanonical(pathname: string, orgId: string, timestamp: string): string {
  return `GET\n${pathname}\n${orgId}\n${timestamp}`;
}

export function buildBillingResponseCanonical(
  status: number,
  orgId: string,
  timestamp: string,
  bodyHashOrEtag: string,
  expiresAtHeader?: string | null,
): string {
  if (status === 304 && expiresAtHeader) {
    return `${status}\n${orgId}\n${timestamp}\n${bodyHashOrEtag}\n${expiresAtHeader}`;
  }
  return `${status}\n${orgId}\n${timestamp}\n${bodyHashOrEtag}`;
}

function verifyHmacSignature(secret: string, canonical: string, signatureHeader: string | null): boolean {
  if (!signatureHeader) return false;
  const match = SIGNATURE_V1_RE.exec(signatureHeader.trim());
  if (!match || !match[1]) return false;
  const provided = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(canonical).digest();
  if (provided.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(expected, provided);
}

async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    throw new BillingHttpError('timeout', 'billing entitlement response timed out');
  }
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new BillingHttpError('too_large', `billing response exceeds ${maxBytes} bytes`);
    }
  }
  if (!response.body) {
    let abortReject: ((err: Error) => void) | null = null;
    const onAbort = () => abortReject?.(new BillingHttpError('timeout', 'billing entitlement response timed out'));
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const buf = Buffer.from(
        await Promise.race([
          response.arrayBuffer(),
          new Promise<never>((_, reject) => {
            abortReject = reject;
          }),
        ]),
      );
      if (buf.byteLength > maxBytes) {
        throw new BillingHttpError('too_large', `billing response exceeds ${maxBytes} bytes`);
      }
      return buf;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let onAbortCancel: (() => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbortCancel = () => {
      reject(new BillingHttpError('timeout', 'billing entitlement response timed out'));
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbortCancel, { once: true });
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted) {
        throw new BillingHttpError('timeout', 'billing entitlement response timed out');
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new BillingHttpError('too_large', `billing response exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    if (signal.aborted) {
      throw new BillingHttpError('timeout', 'billing entitlement response timed out');
    }
  } catch (error) {
    if (error instanceof BillingHttpError) throw error;
    if (signal.aborted) {
      throw new BillingHttpError('timeout', 'billing entitlement response timed out');
    }
    throw new BillingHttpError('network_error', 'billing entitlement response stream failed');
  } finally {
    if (onAbortCancel) signal.removeEventListener('abort', onAbortCancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

interface CacheEntry {
  snapshot: BillingSnapshot;
  etag: string | null;
  fetchedAt: number;
  freshUntilMs: number;
  expiresAtMs: number;
  staleSinceMs: number | null;
  retryAfterMs: number;
  lastErrorReason: string | null;
  rolloverNormalizedForMonth: string | null;
}

interface ColdFailureEntry {
  retryAfterMs: number;
  reason: string;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createHttpBillingAdapter(config: BillingHttpConfig, deps: BillingHttpDeps = {}): HttpBillingPort {
  const normalizedBaseUrl = config.baseUrl.replace(/\/+$/, '');
  const pinnedOrigin = new URL(normalizedBaseUrl).origin;
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const timeoutMs = deps.timeoutMs ?? ENTITLEMENT_TIMEOUT_MS;
  const maxBodyBytes = deps.maxBodyBytes ?? ENTITLEMENT_MAX_BODY_BYTES;

  const keyRing = new Map<string, string>();
  keyRing.set(config.keyId, config.secret);
  if (config.previousKeyId && config.previousSecret) {
    keyRing.set(config.previousKeyId, config.previousSecret);
  }

  const cache = new Map<string, CacheEntry>();
  const coldFailures = new Map<string, ColdFailureEntry>();
  const inflight = new Map<string, Promise<CacheEntry>>();
  const generations = new Map<string, number>();

  function currentGeneration(orgId: string): number {
    return generations.get(orgId) ?? 0;
  }

  function verifyResponseAuth(
    status: number,
    orgId: string,
    headers: Headers,
    bodyHashOrEtag: string,
    nowMs: number,
    expiresAtHeader?: string | null,
  ): void {
    const kid = headers.get(BILLING_HEADER_KEY_ID)?.trim() ?? '';
    const secret = keyRing.get(kid);
    if (!secret) {
      throw new BillingHttpError('invalid_signature', 'unknown or missing billing response key id');
    }
    const tsRaw = headers.get(BILLING_HEADER_TIMESTAMP)?.trim() ?? '';
    if (!UNIX_SECONDS_RE.test(tsRaw)) {
      throw new BillingHttpError('invalid_signature', 'missing or malformed billing response timestamp');
    }
    const tsSec = Number(tsRaw);
    const nowSec = Math.floor(nowMs / 1000);
    if (Math.abs(nowSec - tsSec) > ENTITLEMENT_REPLAY_WINDOW_SECONDS) {
      throw new BillingHttpError('replay_window', 'billing response timestamp outside replay window');
    }
    const canonical = buildBillingResponseCanonical(status, orgId, tsRaw, bodyHashOrEtag, expiresAtHeader);
    if (!verifyHmacSignature(secret, canonical, headers.get(BILLING_HEADER_SIGNATURE))) {
      throw new BillingHttpError('invalid_signature', 'billing response signature verification failed');
    }
  }

  async function fetchOnce(
    orgId: string,
    cached: CacheEntry | undefined,
    allowConditional: boolean,
    deadlineMs: number,
  ): Promise<CacheEntry> {
    const requestUrl = `${normalizedBaseUrl}/${orgId}`;
    const parsedUrl = new URL(requestUrl);
    if (parsedUrl.origin !== pinnedOrigin) {
      throw new BillingHttpError('origin_mismatch', 'billing request URL escaped pinned origin');
    }

    const requestNowMs = now();
    const remainingMs = deadlineMs - requestNowMs;
    if (remainingMs <= 0) {
      throw new BillingHttpError('timeout', 'billing entitlement request timed out');
    }

    const requestTs = String(Math.floor(requestNowMs / 1000));
    const requestCanonical = buildBillingRequestCanonical(parsedUrl.pathname, orgId, requestTs);
    const requestHeaders: Record<string, string> = {
      accept: 'application/json',
      [BILLING_HEADER_KEY_ID]: config.keyId,
      [BILLING_HEADER_TIMESTAMP]: requestTs,
      [BILLING_HEADER_SIGNATURE]: signBillingCanonical(config.secret, requestCanonical),
    };
    const currentMonth = currentVietnamMonth(requestNowMs);
    const canSendEtag =
      allowConditional &&
      cached !== undefined &&
      cached.etag !== null &&
      cached.etag !== '' &&
      cached.snapshot.aiBudget.billingPeriod >= currentMonth;
    if (canSendEtag && cached.etag) {
      requestHeaders['if-none-match'] = cached.etag;
    }

    let response: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    let rawBody: Buffer | null = null;
    try {
      try {
        response = await doFetch(requestUrl, {
          method: 'GET',
          headers: requestHeaders,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
          throw new BillingHttpError('timeout', 'billing entitlement request timed out');
        }
        throw new BillingHttpError('network_error', 'billing entitlement request failed');
      }

      if (response.status === 200) {
        rawBody = await readBoundedBody(response, maxBodyBytes, controller.signal);
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
    }

    const responseNowMs = now();

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      throw new BillingHttpError('redirect_refused', `billing service returned redirect status ${response.status}`);
    }

    if (response.status === 401 || response.status === 403) {
      const authErrorMsg = `billing_auth_error status=${response.status} orgId=${orgId}`;
      if (deps.error) {
        deps.error(authErrorMsg);
      } else {
        opsAlert(`[billing] ALERT ${authErrorMsg}`);
      }
      throw new BillingHttpError('auth_error', `billing service rejected credentials with HTTP ${response.status}`);
    }

    if (response.status === 404) {
      throw new BillingHttpError('not_found', 'org not found in billing service');
    }

    if (response.status === 304) {
      if (!cached || !canSendEtag) {
        if (allowConditional) {
          return fetchOnce(orgId, undefined, false, deadlineMs);
        }
        throw new BillingHttpError('unexpected_304', 'billing service returned 304 without cached snapshot');
      }
      const responseEtag = response.headers.get('etag')?.trim() || '';
      if (responseEtag !== '' && cached.etag !== null && responseEtag !== cached.etag) {
        if (allowConditional) {
          return fetchOnce(orgId, undefined, false, deadlineMs);
        }
        throw new BillingHttpError('etag_mismatch', '304 response ETag does not match cached snapshot');
      }
      const etag = responseEtag || cached.etag || '';
      const expiresAtHeader = response.headers.get(BILLING_HEADER_EXPIRES_AT)?.trim() || null;
      verifyResponseAuth(304, orgId, response.headers, etag, responseNowMs, expiresAtHeader);

      let effectiveExpiresAtMs = cached.expiresAtMs;
      let updatedSnapshot = cached.snapshot;
      if (expiresAtHeader !== null) {
        const parsedExp = Date.parse(expiresAtHeader);
        if (Number.isNaN(parsedExp)) {
          throw new BillingHttpError('schema_invalid', 'invalid X-Ludy-Billing-Expires-At header on 304');
        }
        effectiveExpiresAtMs = parsedExp;
        updatedSnapshot = { ...cached.snapshot, expiresAt: expiresAtHeader };
      }

      const responseMonth = currentVietnamMonth(responseNowMs);
      if (effectiveExpiresAtMs <= responseNowMs || updatedSnapshot.aiBudget.billingPeriod < responseMonth) {
        if (allowConditional) {
          return fetchOnce(orgId, undefined, false, deadlineMs);
        }
        if (effectiveExpiresAtMs <= responseNowMs) {
          throw new BillingHttpError('expired_snapshot', 'cached billing snapshot expired');
        }
        updatedSnapshot = normalizeSnapshotForMonth(updatedSnapshot, responseNowMs);
      }

      const freshUntilMs = Math.min(responseNowMs + ENTITLEMENT_TTL_MS, effectiveExpiresAtMs);
      return {
        snapshot: updatedSnapshot,
        etag: etag || cached.etag,
        fetchedAt: responseNowMs,
        freshUntilMs,
        expiresAtMs: effectiveExpiresAtMs,
        staleSinceMs: null,
        retryAfterMs: 0,
        lastErrorReason: null,
        rolloverNormalizedForMonth: null,
      };
    }

    if (response.status !== 200 || rawBody === null) {
      throw new BillingHttpError(`http_${response.status}`, `billing service returned HTTP ${response.status}`);
    }

    const bodyHash = sha256Hex(rawBody);
    verifyResponseAuth(200, orgId, response.headers, bodyHash, responseNowMs);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BillingHttpError('schema_invalid', 'billing response body is not valid JSON');
    }

    const parsed = snapshotSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new BillingHttpError('schema_invalid', 'billing response payload failed schema validation');
    }
    const payload = parsed.data;

    if (payload.orgId.toLowerCase() !== orgId) {
      throw new BillingHttpError('org_mismatch', 'billing response orgId does not match requested orgId');
    }
    if (payload.aiBudget.currency !== config.aiCurrency) {
      throw new BillingHttpError('currency_mismatch', 'billing response currency does not match BILLING_AI_CURRENCY');
    }

    const expiresAtMs = Date.parse(payload.expiresAt);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= responseNowMs - ENTITLEMENT_REPLAY_WINDOW_SECONDS * 1_000) {
      throw new BillingHttpError('expired_snapshot', 'billing response expiresAt is expired');
    }

    const unknownModules: string[] = [];
    const filteredModules: string[] = [];
    const seenModules = new Set<string>();
    for (const mod of payload.modules) {
      if (!VALID_MODULE_KEYS.has(mod)) {
        unknownModules.push(mod);
        continue;
      }
      if (!seenModules.has(mod)) {
        seenModules.add(mod);
        filteredModules.push(mod);
      }
    }
    if (unknownModules.length > 0) {
      warn(`[billing] ignoring unknown module key(s) for org ${orgId}: ${unknownModules.join(', ')}`);
    }

    let aiBudget: BillingAiBudget = payload.aiBudget;
    const responseMonth = currentVietnamMonth(responseNowMs);
    let rolloverNormalizedForMonth: string | null = null;
    if (payload.aiBudget.billingPeriod < responseMonth) {
      warn(
        `[billing] month rollover mismatch for org ${orgId}: response billingPeriod ${payload.aiBudget.billingPeriod} precedes ${responseMonth}; resetting topUpDeductedThisPeriod to 0`,
      );
      aiBudget = {
        ...payload.aiBudget,
        topUpDeductedThisPeriod: '0',
      };
      rolloverNormalizedForMonth = responseMonth;
    }

    const snapshot: BillingSnapshot = {
      schemaVersion: 1,
      orgId,
      planKey: payload.planKey,
      subscriptionStatus: payload.subscriptionStatus,
      modules: filteredModules,
      quotas: payload.quotas,
      aiBudget,
      coworkers: payload.coworkers,
      ...(payload.foundingCohort !== undefined ? { foundingCohort: payload.foundingCohort } : {}),
      generatedAt: payload.generatedAt,
      expiresAt: payload.expiresAt,
    };

    const etag = response.headers.get('etag')?.trim() || null;
    const ttlMs = rolloverNormalizedForMonth !== null ? ENTITLEMENT_RETRY_MS : ENTITLEMENT_TTL_MS;
    const freshUntilMs =
      expiresAtMs <= responseNowMs
        ? responseNowMs + ENTITLEMENT_RETRY_MS
        : Math.max(responseNowMs, Math.min(responseNowMs + ttlMs, expiresAtMs));
    return {
      snapshot,
      etag,
      fetchedAt: responseNowMs,
      freshUntilMs,
      expiresAtMs,
      staleSinceMs: null,
      retryAfterMs: 0,
      lastErrorReason: null,
      rolloverNormalizedForMonth,
    };
  }

  function refresh(orgId: string): Promise<CacheEntry> {
    const existing = inflight.get(orgId);
    if (existing) return existing;

    const gen = currentGeneration(orgId);
    const cached = cache.get(orgId);
    const deadlineMs = now() + timeoutMs;
    const promise = fetchOnce(orgId, cached, true, deadlineMs)
      .then((entry) => {
        if (currentGeneration(orgId) === gen) {
          setBounded(cache, orgId, entry, ENTITLEMENT_CACHE_MAX);
          coldFailures.delete(orgId);
        }
        return entry;
      })
      .catch((error: unknown) => {
        const failNowMs = now();
        const reason = error instanceof BillingHttpError ? error.reason : 'unknown_error';
        if (reason !== 'auth_error') {
          warn(`[billing] entitlement fetch failed orgId=${orgId} reason=${reason}`);
        }
        if (currentGeneration(orgId) === gen) {
          const prior = cache.get(orgId);
          if (prior) {
            const staleSinceMs = prior.staleSinceMs ?? failNowMs;
            if (failNowMs - staleSinceMs <= ENTITLEMENT_STALE_MAX_MS) {
              prior.staleSinceMs = staleSinceMs;
              prior.retryAfterMs = failNowMs + ENTITLEMENT_RETRY_MS;
              prior.lastErrorReason = reason;
            } else {
              cache.delete(orgId);
              setBounded(coldFailures, orgId, { retryAfterMs: failNowMs + ENTITLEMENT_RETRY_MS, reason }, ENTITLEMENT_CACHE_MAX);
            }
          } else {
            setBounded(coldFailures, orgId, { retryAfterMs: failNowMs + ENTITLEMENT_RETRY_MS, reason }, ENTITLEMENT_CACHE_MAX);
          }
        }
        throw error;
      })
      .finally(() => {
        if (inflight.get(orgId) === promise) {
          inflight.delete(orgId);
        }
      });

    inflight.set(orgId, promise);
    return promise;
  }

  function isFresh(entry: CacheEntry, nowMs: number): boolean {
    if (nowMs >= entry.freshUntilMs) return false;
    const currentMonth = currentVietnamMonth(nowMs);
    return entry.snapshot.aiBudget.billingPeriod >= currentMonth || entry.rolloverNormalizedForMonth === currentMonth;
  }

  function normalizeSnapshotForMonth(snapshot: BillingSnapshot, nowMs: number): BillingSnapshot {
    if (snapshot.aiBudget.billingPeriod < currentVietnamMonth(nowMs) && snapshot.aiBudget.topUpDeductedThisPeriod !== '0') {
      return {
        ...snapshot,
        aiBudget: {
          ...snapshot.aiBudget,
          topUpDeductedThisPeriod: '0',
        },
      };
    }
    return snapshot;
  }

  return {
    async entitlements(rawOrgId: string): Promise<readonly string[]> {
      const orgId = normalizeCanonicalOrgId(rawOrgId);
      if (!orgId) {
        throw new BillingHttpError('invalid_org_id', 'orgId must be a canonical UUID');
      }
      const nowMs = now();
      const cached = cache.get(orgId);
      if (cached && isFresh(cached, nowMs)) {
        return cached.snapshot.modules;
      }
      if (cached && cached.retryAfterMs > nowMs) {
        throw new BillingHttpError(cached.lastErrorReason ?? 'backoff', 'billing service in failure backoff');
      }
      const cold = coldFailures.get(orgId);
      if (cold && cold.retryAfterMs > nowMs) {
        throw new BillingHttpError(cold.reason, 'billing service in failure backoff');
      }
      const updated = await refresh(orgId);
      return updated.snapshot.modules;
    },

    async snapshot(rawOrgId: string): Promise<BillingSnapshotResult> {
      const orgId = normalizeCanonicalOrgId(rawOrgId);
      if (!orgId) {
        return { kind: 'unavailable', reason: 'invalid_org_id' };
      }
      const nowMs = now();
      const cached = cache.get(orgId);
      if (cached && isFresh(cached, nowMs)) {
        return { kind: 'fresh', snapshot: cached.snapshot, fetchedAt: cached.fetchedAt };
      }
      if (cached && cached.retryAfterMs > nowMs) {
        const staleSinceMs = cached.staleSinceMs ?? nowMs;
        if (nowMs - staleSinceMs <= ENTITLEMENT_STALE_MAX_MS) {
          cached.staleSinceMs ??= staleSinceMs;
          return {
            kind: 'stale',
            snapshot: normalizeSnapshotForMonth(cached.snapshot, nowMs),
            fetchedAt: cached.fetchedAt,
            staleSince: new Date(staleSinceMs).toISOString(),
          };
        }
        cache.delete(orgId);
        return { kind: 'unavailable', reason: cached.lastErrorReason ?? 'stale_expired' };
      }
      const cold = coldFailures.get(orgId);
      if (cold && cold.retryAfterMs > nowMs) {
        return { kind: 'unavailable', reason: cold.reason };
      }

      try {
        const updated = await refresh(orgId);
        return { kind: 'fresh', snapshot: updated.snapshot, fetchedAt: updated.fetchedAt };
      } catch (error) {
        const failNowMs = now();
        const reason = error instanceof BillingHttpError ? error.reason : 'unknown_error';
        const fallback = cache.get(orgId);
        if (fallback) {
          const staleSinceMs = fallback.staleSinceMs ?? failNowMs;
          if (failNowMs - staleSinceMs <= ENTITLEMENT_STALE_MAX_MS) {
            fallback.staleSinceMs ??= staleSinceMs;
            return {
              kind: 'stale',
              snapshot: normalizeSnapshotForMonth(fallback.snapshot, failNowMs),
              fetchedAt: fallback.fetchedAt,
              staleSince: new Date(staleSinceMs).toISOString(),
            };
          }
          cache.delete(orgId);
        }
        return { kind: 'unavailable', reason };
      }
    },

    invalidate(rawOrgId: string): void {
      const orgId = normalizeCanonicalOrgId(rawOrgId);
      if (!orgId) return;
      setBounded(generations, orgId, currentGeneration(orgId) + 1, ENTITLEMENT_CACHE_MAX);
      inflight.delete(orgId);
      // Expire freshness and clear ETag/backoff so the next call fetches unconditionally, while retaining
      // the last-known snapshot as stale fallback if the immediate refetch fails (never losing commercial caps).
      const existing = cache.get(orgId);
      if (existing) {
        existing.freshUntilMs = 0;
        existing.etag = null;
        existing.retryAfterMs = 0;
      }
      coldFailures.delete(orgId);
    },
  };
}
