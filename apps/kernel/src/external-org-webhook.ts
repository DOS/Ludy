// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral optional signed webhook port for external OIDC organization lifecycle events (ADR-0068 Step 2, #8037).
// Self-host deployments inject no verifier and keep EXTERNAL_ORG_SYNC_MODE=off, so POST /api/internal/external-org/webhook
// returns 404. A deployment adapter may inject an ExternalOrgWebhookVerifier to translate signed provider callbacks into
// canonical ExternalOrgWebhookEvent objects dispatched via Runtime.execute('kernel.org.sync_external_system', ...).
// Fail-closed invariant: an out-of-order organization.updated event NEVER reactivates a suspended org_external_link.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '@ludy/db';
import {
  EXTERNAL_ORG_SYNC_ACTOR,
  lookupExternalOrg,
  suspendExternalOrg,
  type SyncExternalOrgSuspendResult,
  type SyncExternalOrgUpsertResult,
} from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';

export const EXTERNAL_ORG_WEBHOOK_PATH = '/api/internal/external-org/webhook';
export const EXTERNAL_ORG_WEBHOOK_MAX_BYTES = 64 * 1024;
export const EXTERNAL_ORG_WEBHOOKS_PER_MINUTE = 60;
export const EXTERNAL_ORG_WEBHOOK_REPLAY_WINDOW_MS = 5 * 60_000;
export const EXTERNAL_ORG_WEBHOOK_MAX_REPLAY_ENTRIES = 10_000;

export const EXTERNAL_ORG_WEBHOOK_EVENT_TYPES = [
  'organization.created',
  'organization.updated',
  'organization.deleted',
] as const;

export type ExternalOrgWebhookEventType = (typeof EXTERNAL_ORG_WEBHOOK_EVENT_TYPES)[number];

export interface ExternalOrgWebhookEvent {
  type: ExternalOrgWebhookEventType;
  eventId: string;
  occurredAt: Date;
  externalIssuer: string;
  externalOrgId: string;
  name?: string;
  slug?: string;
}

export interface ExternalOrgWebhookRequest {
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: Uint8Array;
}

export type ExternalOrgWebhookRejectReason =
  | 'invalid_signature'
  | 'expired_timestamp'
  | 'malformed_payload'
  | 'unsupported_event';

export type ExternalOrgWebhookVerifyResult =
  | { ok: true; event: ExternalOrgWebhookEvent }
  | { ok: false; reason: ExternalOrgWebhookRejectReason };

export interface ExternalOrgWebhookVerifier {
  verify(request: ExternalOrgWebhookRequest): Promise<ExternalOrgWebhookVerifyResult> | ExternalOrgWebhookVerifyResult;
}

const zWebhookEvent = z.object({
  type: z.enum(EXTERNAL_ORG_WEBHOOK_EVENT_TYPES),
  eventId: z.string().trim().min(1).max(128),
  occurredAt: z.date().refine((d) => Number.isFinite(d.getTime()), 'invalid occurredAt'),
  externalIssuer: z.string().trim().min(1).max(512),
  externalOrgId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(200).optional(),
  slug: z.string().trim().min(1).max(128).optional(),
});

// Bounded in-process replay cache keyed by (externalIssuer, eventId). Cross-replica idempotency is also
// enforced by Runtime.execute's idempotencyKey in PostgreSQL.
export class ExternalOrgWebhookReplayCache {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? EXTERNAL_ORG_WEBHOOK_REPLAY_WINDOW_MS * 2;
    this.maxEntries = options.maxEntries ?? EXTERNAL_ORG_WEBHOOK_MAX_REPLAY_ENTRIES;
  }

  has(key: string, nowMs: number): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  record(key: string, nowMs: number): void {
    if (this.entries.size >= this.maxEntries) {
      for (const [k, exp] of this.entries) {
        if (exp <= nowMs) this.entries.delete(k);
        if (this.entries.size < this.maxEntries) break;
      }
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    this.entries.set(key, nowMs + this.ttlMs);
  }
}

export interface ExternalOrgWebhookOutcome {
  status: 200 | 400 | 401;
  body: Record<string, unknown>;
}

export interface AcceptExternalOrgWebhookDeps {
  verifier: ExternalOrgWebhookVerifier;
  workerRuntime: Runtime;
  db: Db;
  replays: ExternalOrgWebhookReplayCache;
  replayWindowMs?: number;
  now?: () => number;
}

function webhookIdempotencyKey(externalIssuer: string, eventId: string): string {
  const digest = createHash('sha256').update(`${externalIssuer}|${eventId}`).digest('hex');
  return `ext-org-webhook:${digest}`;
}

export async function acceptExternalOrgWebhook(
  deps: AcceptExternalOrgWebhookDeps,
  request: ExternalOrgWebhookRequest,
): Promise<ExternalOrgWebhookOutcome> {
  const verified = await deps.verifier.verify(request);
  if (!verified.ok) {
    if (verified.reason === 'unsupported_event') {
      return { status: 200, body: { ok: true, ignored: true } };
    }
    if (verified.reason === 'malformed_payload') {
      return { status: 400, body: { code: 'INVALID_PAYLOAD' } };
    }
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  const parsed = zWebhookEvent.safeParse(verified.event);
  if (!parsed.success) {
    return { status: 400, body: { code: 'INVALID_PAYLOAD' } };
  }

  const event = parsed.data;
  const nowMs = (deps.now ?? Date.now)();
  const windowMs = deps.replayWindowMs ?? EXTERNAL_ORG_WEBHOOK_REPLAY_WINDOW_MS;
  if (Math.abs(nowMs - event.occurredAt.getTime()) > windowMs) {
    return { status: 401, body: { code: 'UNAUTHORIZED' } };
  }

  const replayKey = `${event.externalIssuer}|${event.eventId}`;
  if (deps.replays.has(replayKey, nowMs)) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  const idempotencyKey = webhookIdempotencyKey(event.externalIssuer, event.eventId);

  if (event.type === 'organization.deleted') {
    const result: SyncExternalOrgSuspendResult | null = await suspendExternalOrg(deps.workerRuntime, deps.db, {
      trigger: 'webhook',
      externalIssuer: event.externalIssuer,
      externalOrgId: event.externalOrgId,
      idempotencyKey,
    });
    deps.replays.record(replayKey, nowMs);
    if (!result) {
      return { status: 200, body: { ok: true, action: 'ignored' } };
    }
    return { status: 200, body: { ok: true, action: 'suspended', orgId: result.orgId } };
  }

  // organization.created or organization.updated:
  // Lookup by immutable (externalIssuer, externalOrgId). Unsynced orgs are ignored until JIT provisioning on me.get.
  // Suspended links or non-active tenants NEVER reactivate on out-of-order organization.updated webhooks.
  const existing = await lookupExternalOrg(deps.db, event.externalIssuer, event.externalOrgId);
  if (!existing) {
    deps.replays.record(replayKey, nowMs);
    return { status: 200, body: { ok: true, action: 'ignored' } };
  }
  if (existing.status === 'suspended' || existing.tenantStatus !== 'active') {
    deps.replays.record(replayKey, nowMs);
    return {
      status: 200,
      body: {
        ok: true,
        action: 'skipped',
        reason: existing.status === 'suspended' ? 'link_suspended' : 'tenant_not_active',
      },
    };
  }

  const upsertResult = await deps.workerRuntime.execute<SyncExternalOrgUpsertResult>(
    'kernel.org.sync_external_system',
    {
      action: 'upsert',
      trigger: 'webhook',
      externalIssuer: event.externalIssuer,
      externalOrgId: event.externalOrgId,
      name: event.name ?? existing.tenantName,
      slug: event.slug ?? existing.externalSlug,
    },
    {
      orgId: existing.orgId,
      actor: EXTERNAL_ORG_SYNC_ACTOR,
      idempotencyKey,
    },
  );
  deps.replays.record(replayKey, nowMs);
  return {
    status: 200,
    body: {
      ok: true,
      action: upsertResult.linkStatus === 'suspended' ? 'skipped' : 'upserted',
      orgId: upsertResult.orgId,
    },
  };
}
