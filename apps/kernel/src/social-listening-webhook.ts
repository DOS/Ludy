// SPDX-License-Identifier: AGPL-3.0-only
// Public BYO social listening & review webhook receiver (#9894).
// Verifies per-source HMAC-SHA256 signature + replay window + bounded delivery cache,
// enforces org_app_on + billing entitlement (opaque 404 per ADR-0053), classifies sentiment deterministically,
// and writes tainted = true rows via ludy_social.listening_webhook_ingest.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import {
  SOCIAL_LISTENING_BINDING_PROVIDER,
  zSocialListeningWebhookPayload,
} from '@ludy/kernel-contract';
import { entitledTo, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { classifyListeningItem, sanitizeListeningUrl } from '@ludy/mod-social';
import type { SignBilling } from './sign-link.ts';

export const SOCIAL_LISTENING_WEBHOOK_PATH = '/api/social/listening/webhook/:hookKey';
export const SOCIAL_LISTENING_SIGNATURE_HEADER = 'x-ludy-signature';
export const SOCIAL_LISTENING_TIMESTAMP_HEADER = 'x-ludy-timestamp';
export const SOCIAL_LISTENING_DELIVERY_HEADER = 'x-ludy-delivery';
export const MAX_SOCIAL_LISTENING_WEBHOOK_BYTES = 64 * 1024;
export const SOCIAL_LISTENING_WEBHOOK_ADDRESS_LIMIT_PER_MINUTE = 120;
export const SOCIAL_LISTENING_WEBHOOK_SOURCE_LIMIT_PER_MINUTE = 60;
export const SOCIAL_LISTENING_REPLAY_WINDOW_SECONDS = 300;

const HOOK_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const TIMESTAMP_RE = /^[0-9]{9,12}$/;

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

export function isValidListeningHookKey(hookKey: string): boolean {
  return HOOK_KEY_RE.test(hookKey);
}

export function listeningHookKeyHash(hookKey: string): string {
  return createHash('sha256').update(hookKey, 'utf8').digest('hex');
}

export function computeListeningWebhookSignature(secret: string, timestamp: string, rawBody: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `sha256=${mac}`;
}

export function verifyListeningWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  providedHex: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest();
  const actual = Buffer.from(providedHex.toLowerCase(), 'hex');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export type ListeningWebhookHeaderCheck =
  | {
      readonly ok: true;
      readonly signatureHex: string;
      readonly timestampRaw: string;
      readonly deliveryId: string;
    }
  | {
      readonly ok: false;
      readonly status: 400;
      readonly code: 'WEBHOOK_MALFORMED';
    }
  | {
      readonly ok: false;
      readonly status: 401;
      readonly code: 'WEBHOOK_UNAUTHORIZED' | 'WEBHOOK_TIMESTAMP_EXPIRED';
    };

export function verifyListeningWebhookHeaders(
  headers: {
    readonly signature?: string | undefined;
    readonly timestamp?: string | undefined;
    readonly delivery?: string | undefined;
  },
  nowMs: number = Date.now(),
): ListeningWebhookHeaderCheck {
  const sigRaw = headers.signature?.trim();
  if (!sigRaw || sigRaw.length > 128 || hasControlChar(sigRaw)) {
    return { ok: false, status: 401, code: 'WEBHOOK_UNAUTHORIZED' };
  }
  const sigMatch = SIGNATURE_RE.exec(sigRaw);
  if (!sigMatch?.[1]) {
    return { ok: false, status: 401, code: 'WEBHOOK_UNAUTHORIZED' };
  }

  const tsRaw = headers.timestamp?.trim();
  if (!tsRaw || !TIMESTAMP_RE.test(tsRaw)) {
    return { ok: false, status: 400, code: 'WEBHOOK_MALFORMED' };
  }
  const tsSeconds = Number(tsRaw);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > SOCIAL_LISTENING_REPLAY_WINDOW_SECONDS) {
    return { ok: false, status: 401, code: 'WEBHOOK_TIMESTAMP_EXPIRED' };
  }

  const deliveryId = headers.delivery?.trim();
  if (!deliveryId || deliveryId.length > 128 || hasControlChar(deliveryId)) {
    return { ok: false, status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  return {
    ok: true,
    signatureHex: sigMatch[1].toLowerCase(),
    timestampRaw: tsRaw,
    deliveryId,
  };
}

export class ListeningDeliveryReplayCache {
  private readonly entries = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options?: { maxEntries?: number; ttlMs?: number }) {
    this.maxEntries = options?.maxEntries ?? 10_000;
    this.ttlMs = options?.ttlMs ?? 10 * 60_000;
  }

  private prune(nowMs: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= nowMs) this.entries.delete(key);
      else break;
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  seen(key: string, nowMs: number = Date.now()): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  mark(key: string, nowMs: number = Date.now()): void {
    this.prune(nowMs);
    this.entries.delete(key);
    this.entries.set(key, nowMs + this.ttlMs);
  }
}

export interface ListeningWebhookBudget {
  take(key: string): { allowed: boolean; retryAfterSeconds: number };
}

export interface SocialListeningWebhookRequest {
  readonly hookKey: string;
  readonly signature: string | undefined;
  readonly timestamp: string | undefined;
  readonly delivery: string | undefined;
  readonly rawBody: string;
  readonly bodyBytes: number;
}

export type SocialListeningWebhookOutcome =
  | {
      readonly status: 202;
      readonly accepted: number;
      readonly deduplicated: number;
      readonly urgentAlerts: number;
      readonly replayed: boolean;
    }
  | { readonly status: 400; readonly code: 'WEBHOOK_MALFORMED' }
  | { readonly status: 401; readonly code: 'WEBHOOK_UNAUTHORIZED' | 'WEBHOOK_TIMESTAMP_EXPIRED' }
  | { readonly status: 404 }
  | { readonly status: 429; readonly retryAfterSeconds: number }
  | { readonly status: 503; readonly code: 'WEBHOOK_UNAVAILABLE' };

export async function acceptSocialListeningWebhook(
  runtime: Runtime,
  broker: CredentialBroker,
  request: SocialListeningWebhookRequest,
  sourceBudget: ListeningWebhookBudget,
  replays: ListeningDeliveryReplayCache,
  billing: SignBilling = { entitlements: async () => ['full'] },
  now: () => number = Date.now,
): Promise<SocialListeningWebhookOutcome> {
  if (!isValidListeningHookKey(request.hookKey)) return { status: 404 };
  if (broker.id === 'none') return { status: 503, code: 'WEBHOOK_UNAVAILABLE' };

  const nowMs = now();
  const hdr = verifyListeningWebhookHeaders(
    {
      signature: request.signature,
      timestamp: request.timestamp,
      delivery: request.delivery,
    },
    nowMs,
  );
  if (!hdr.ok) return hdr.status === 400 ? { status: 400, code: hdr.code } : { status: 401, code: hdr.code };

  if (request.bodyBytes <= 0 || request.bodyBytes > MAX_SOCIAL_LISTENING_WEBHOOK_BYTES) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  const keyHash = listeningHookKeyHash(request.hookKey);
  const found = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      org_id: string;
      source_id: string;
      name: string;
      keywords: string[];
      negative_keywords: string[];
      spike_threshold: number;
      key_id: string;
      envelope: Buffer;
    }>`
      SELECT org_id, source_id, name, keywords, negative_keywords, spike_threshold, key_id, envelope
      FROM ludy_social.listening_webhook_lookup(${keyHash})`.execute(db);
    return rows[0] ?? null;
  });
  if (!found) return { status: 404 };

  // Enforce per-org billing entitlement and app enablement (ADR-0053): unentitled/disabled returns opaque 404.
  const entitlements = await billing.entitlements(found.org_id);
  if (!entitledTo(entitlements, 'social')) return { status: 404 };
  const appEnabled = await runtime.appOn(found.org_id, 'social', { fresh: true });
  if (!appEnabled) return { status: 404 };

  let secret: string;
  try {
    secret = broker.open(
      { keyId: found.key_id, envelope: Buffer.from(found.envelope) },
      { orgId: found.org_id, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: found.source_id },
    );
  } catch (error) {
    console.error('[social-listening-webhook] secret open failed:', error instanceof Error ? error.name : 'error');
    return { status: 503, code: 'WEBHOOK_UNAVAILABLE' };
  }

  const validSig = verifyListeningWebhookSignature(secret, hdr.timestampRaw, request.rawBody, hdr.signatureHex);
  secret = '';
  if (!validSig) {
    return { status: 401, code: 'WEBHOOK_UNAUTHORIZED' };
  }

  // Charge per-source budget only after signature verification so a leaked hookKey cannot DoS valid signed deliveries.
  const turn = sourceBudget.take(found.source_id);
  if (!turn.allowed) {
    return { status: 429, retryAfterSeconds: turn.retryAfterSeconds };
  }

  const replayKey = `${found.source_id}:${hdr.deliveryId}`;
  if (replays.seen(replayKey, nowMs)) {
    return { status: 202, accepted: 0, deduplicated: 0, urgentAlerts: 0, replayed: true };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(request.rawBody);
  } catch {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  const parsed = zSocialListeningWebhookPayload.safeParse(rawJson);
  if (!parsed.success) {
    return { status: 400, code: 'WEBHOOK_MALFORMED' };
  }

  const items = 'items' in parsed.data ? parsed.data.items : [parsed.data];
  let accepted = 0;
  let deduplicated = 0;
  let urgentAlerts = 0;

  for (const item of items) {
    const classification = classifyListeningItem({
      title: item.title ?? null,
      body: item.body,
      rating: item.rating ?? null,
      keywords: found.keywords ?? [],
      negativeKeywords: found.negative_keywords ?? [],
    });
    const safeUrl = sanitizeListeningUrl(item.externalUrl ?? null);
    const publishedAt = item.publishedAt ? new Date(item.publishedAt) : new Date(nowMs);

    try {
      const result = await runtime.orgless(async (db) => {
        const { rows } = await sql<{
          item_id: string;
          inserted: boolean;
          urgent: boolean;
          spiked: boolean;
          negative_count: number;
        }>`
          SELECT item_id, inserted, urgent, spiked, negative_count
          FROM ludy_social.listening_webhook_ingest(
            ${found.org_id}::uuid,
            ${found.source_id}::uuid,
            ${item.externalId},
            ${item.platform},
            ${item.itemKind},
            ${item.authorName?.trim() || null},
            ${item.authorHandle?.trim() || null},
            ${item.title?.trim() || null},
            ${item.body},
            ${safeUrl},
            ${item.rating ?? null}::smallint,
            ${publishedAt}::timestamptz,
            ${classification.sentiment},
            ${classification.matchedKeywords}::text[]
          )`.execute(db);
        return rows[0] ?? null;
      });
      if (!result) {
        if (accepted > 0 || deduplicated > 0) {
          replays.mark(replayKey, nowMs);
          return { status: 202, accepted, deduplicated, urgentAlerts, replayed: false };
        }
        return { status: 404 };
      }
      if (result.inserted) accepted += 1;
      else deduplicated += 1;
      if (result.urgent) urgentAlerts += 1;
    } catch (error) {
      if (error instanceof Error && error.message.includes('LISTENING_SOURCE_INACTIVE')) {
        if (accepted > 0 || deduplicated > 0) {
          replays.mark(replayKey, nowMs);
          return { status: 202, accepted, deduplicated, urgentAlerts, replayed: false };
        }
        return { status: 404 };
      }
      throw error;
    }
  }

  replays.mark(replayKey, nowMs);
  return { status: 202, accepted, deduplicated, urgentAlerts, replayed: false };
}
