// SPDX-License-Identifier: AGPL-3.0-only
// Background worker overage batch reporter (Slice 1B, Refs #12738,
// docs/plan/ludy-cloud-billing-entitlements.md Section 4.2).
// Active ONLY when BILLING_USAGE_REPORT_URL is configured. Posts signed HMAC-SHA256,
// idempotent AI overage batches per org via host-pinned egressFetch with per-org error
// isolation and secret-free error codes/logs.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { PendingAiOverageEvent } from '@ludy/kernel';
import { EgressError, egressFetch, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';
import {
  BILLING_HEADER_KEY_ID,
  BILLING_HEADER_SIGNATURE,
  BILLING_HEADER_TIMESTAMP,
  normalizeCanonicalOrgId,
  sha256Hex,
  signBillingCanonical,
} from './billing-http.ts';

export const BILLING_OVERAGE_SWEEP_MS = 30_000;
export const BILLING_OVERAGE_TIMEOUT_MS = 5_000;
export const BILLING_OVERAGE_MAX_RESPONSE_BYTES = 4 * 1024;
export const BILLING_OVERAGE_ORG_LIMIT = 50;
export const BILLING_OVERAGE_BATCH_LIMIT = 50;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.billing_overage' };

export interface BillingOverageReportConfig {
  readonly url: string;
  readonly keyId: string;
  readonly secret: string;
}

export interface BillingOverageSweepDeps {
  readonly workerDb: Db;
  readonly runtime: Runtime;
  readonly config: BillingOverageReportConfig;
  readonly fetch?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
  readonly egress?: Partial<EgressOptions> | undefined;
  readonly now?: (() => number) | undefined;
  readonly log?: ((message: string) => void) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
  readonly orgLimit?: number | undefined;
  readonly batchLimit?: number | undefined;
  readonly invalidateBilling?: ((orgId: string) => void) | undefined;
}

export interface BillingOverageBatchPayload {
  readonly schemaVersion: 1;
  readonly orgId: string;
  readonly events: readonly {
    readonly eventId: string;
    readonly usageId: string;
    readonly billingPeriod: string;
    readonly currency: 'VND' | 'USD';
    readonly amount: string;
    readonly monthlyCap: string;
    readonly feature: string;
    readonly module: string;
    readonly occurredAt: string;
  }[];
}

export function buildBillingOverageCanonical(
  pathname: string,
  orgId: string,
  timestamp: string,
  bodySha256: string,
): string {
  return `POST\n${pathname}\n${orgId}\n${timestamp}\n${bodySha256}`;
}

export function buildOverageIdempotencyKey(orgId: string, eventIds: readonly string[]): string {
  const sorted = [...eventIds].sort();
  return `ai-overage-v1:${orgId}:${sha256Hex(sorted.join(',')).slice(0, 32)}`;
}

export function computeOverageBackoffSeconds(maxAttempts: number): number {
  const clamped = Math.max(0, Math.min(Math.floor(maxAttempts), 7));
  return Math.min(3600, 30 * 2 ** clamped);
}

function classifyFailureCode(error: unknown): string {
  if (error instanceof EgressError) {
    if (error.code === 'timeout') return 'timeout';
    if (error.code === 'redirects') return 'redirect_refused';
    if (error.code === 'blocked' || error.code === 'invalid_url') return 'egress_blocked';
    return 'egress_error';
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'timeout';
  }
  return 'network_error';
}

export interface BillingOverageSweepResult {
  readonly orgsProcessed: number;
  readonly eventsReported: number;
  readonly batchesFailed: number;
}

export async function sweepBillingOverageReports(
  deps: BillingOverageSweepDeps,
): Promise<BillingOverageSweepResult> {
  const parsedUrl = new URL(deps.config.url);
  const pinnedOrigin = parsedUrl.origin;
  const pinnedHost = parsedUrl.hostname.toLowerCase();
  const pathname = parsedUrl.pathname;
  const now = deps.now ?? (() => Date.now());
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const orgLimit = deps.orgLimit ?? BILLING_OVERAGE_ORG_LIMIT;
  const batchLimit = deps.batchLimit ?? BILLING_OVERAGE_BATCH_LIMIT;

  const send =
    deps.fetch ??
    egressFetch({
      timeoutMs: BILLING_OVERAGE_TIMEOUT_MS,
      maxBytes: BILLING_OVERAGE_MAX_RESPONSE_BYTES,
      maxRedirects: 0,
      overLimit: 'truncate',
      httpsOnly: parsedUrl.protocol === 'https:',
      hostAllowed: (host) => host.toLowerCase() === pinnedHost,
      userAgent: 'Ludy-Billing-Overage/1',
      ...deps.egress,
    });

  const { rows: dueOrgs } = await sql<{ org_id: string }>`
    SELECT org_id FROM ludy_kernel.ai_overage_due_orgs(${orgLimit}::int)`.execute(deps.workerDb);

  let orgsProcessed = 0;
  let eventsReported = 0;
  let batchesFailed = 0;

  for (const row of dueOrgs) {
    const orgId = normalizeCanonicalOrgId(row.org_id);
    if (!orgId) continue;

    try {
      const { events } = await deps.runtime.query<{ events: PendingAiOverageEvent[] }>(
        'kernel.ai.overage.pending',
        { limit: batchLimit },
        { actor: SYSTEM_ACTOR, orgId },
      );
      if (events.length === 0) continue;

      orgsProcessed += 1;
      const eventIds = events.map((e) => e.eventId);
      const maxAttempts = events.reduce((max, e) => Math.max(max, e.attempts), 0);

      const payload: BillingOverageBatchPayload = {
        schemaVersion: 1,
        orgId,
        events: events.map((e) => ({
          eventId: e.eventId,
          usageId: e.usageId,
          billingPeriod: e.billingPeriod,
          currency: e.currency,
          amount: e.amount,
          monthlyCap: e.monthlyCap,
          feature: e.feature,
          module: e.module,
          occurredAt: e.createdAt,
        })),
      };
      const rawBody = JSON.stringify(payload);
      const bodyHash = sha256Hex(rawBody);
      const timestamp = String(Math.floor(now() / 1000));
      const canonical = buildBillingOverageCanonical(pathname, orgId, timestamp, bodyHash);
      const signature = signBillingCanonical(deps.config.secret, canonical);
      const idempotencyKey = buildOverageIdempotencyKey(orgId, eventIds);

      if (new URL(deps.config.url).origin !== pinnedOrigin) {
        throw new EgressError('invalid_url', 'billing usage report URL escaped pinned origin');
      }

      let status = 0;
      let failureCode: string | null = null;
      try {
        const response = await send(deps.config.url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'idempotency-key': idempotencyKey,
            [BILLING_HEADER_KEY_ID]: deps.config.keyId,
            [BILLING_HEADER_TIMESTAMP]: timestamp,
            [BILLING_HEADER_SIGNATURE]: signature,
          },
          body: rawBody,
        });
        status = response.status;
        await response.body?.cancel().catch(() => undefined);
        if (status >= 300 && status < 400) {
          failureCode = 'redirect_refused';
        } else if (status < 200 || status >= 300) {
          failureCode = `http_${status}`;
        }
      } catch (error: unknown) {
        failureCode = classifyFailureCode(error);
      }

      if (failureCode === null) {
        const { updated } = await deps.runtime.execute<{ updated: number }>(
          'kernel.ai.overage.mark_reported',
          { eventIds },
          { actor: SYSTEM_ACTOR, orgId },
        );
        eventsReported += updated;
        if (updated > 0) {
          deps.invalidateBilling?.(orgId);
        }
      } else {
        batchesFailed += 1;
        const backoffSeconds = computeOverageBackoffSeconds(maxAttempts);
        await deps.runtime.execute(
          'kernel.ai.overage.mark_failed',
          { eventIds, errorCode: failureCode, backoffSeconds },
          { actor: SYSTEM_ACTOR, orgId },
        );
        warn(
          `[billing-overage] org=${orgId} batch=${eventIds.length} delivery_failed code=${failureCode} retry_in=${backoffSeconds}s`,
        );
      }
    } catch (error: unknown) {
      // Per-org isolation: never let one org's failure halt reporting for other orgs; never log secrets or URLs.
      batchesFailed += 1;
      const errName = error instanceof Error ? error.name.slice(0, 40) : 'unknown';
      warn(`[billing-overage] org=${orgId} sweep_error type=${errName}`);
    }
  }

  return { orgsProcessed, eventsReported, batchesFailed };
}
