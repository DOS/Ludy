// SPDX-License-Identifier: AGPL-3.0-only
// Kernel outbound Ad Conversions API worker, minute sweep, and credential sealer (#13108, Wave J1).
// - Enqueue (`ads-conversion-enqueue`, egress: 'none'): transforms CRM milestone events into consent-gated,
//   deduplicated `ludy_ads.conversion_event_log` rows via `ads.conversion.enqueue_from_event`.
// - Sweep (`ads-conversion-sweep`, egress: 'none'): reads due queued rows via worker-only
//   `ludy_ads.conversion_event_sweep_due` and hands singleton jobs to `ads-conversion-deliver`.
// - Deliver (`ads-conversion-deliver`, egress: ['tenant_url']):
//   - Local zero-credential `stub` mode when destination has no sealed secret (works in `docker compose up`).
//   - Pinned HTTPS `test_event` or `live` mode via `assertPinnedVendorUrl` + `egressFetch` (no redirects,
//     no custom ports, no private IPs, max 4 KB response read), opening the sealed API token exclusively
//     via worker-only `ludy_ads.conversion_destination_secret_worker_get`.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  ADS_CONVERSION_SECRET_PROVIDER,
  type AdsConversionTransportMode,
} from '@ludy/kernel-contract';
import { DomainError, egressFetch, type CredentialBroker, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';
import {
  CONVERSION_MAX_ATTEMPTS,
  PINNED_CAPI_HOSTS,
  assertPinnedVendorUrl,
  buildConversionVendorRequest,
  computeConversionBackoffSeconds,
  maskConversionTokenSuffix,
  parseConversionVendorResponse,
  sanitizeVendorResponseSummary,
  type ConversionDeliveryLoadOutput,
} from '@ludy/mod-ads';

export const ADS_CONVERSION_SWEEP_CRON = '* * * * *';
export const ADS_CONVERSION_SWEEP_EXPIRE_SECONDS = 120;
export const ADS_CONVERSION_DELIVER_EXPIRE_SECONDS = 60;

const ACTOR = { type: 'system' as const, component: 'ads.conversions' };
const SWEEP_LIMIT = 200;
const ATTEMPT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;

export interface AdsConversionEnqueueJob {
  orgId: string;
  sourceType: 'sales_order' | 'deal' | 'booking';
  sourceId: string;
  partyId: string | null;
  valueAmount: string;
  currency: string;
  eventTime?: string;
}

export interface AdsConversionDeliverJob {
  orgId: string;
  eventLogId: string;
  destinationId: string;
}

export interface SealedConversionToken {
  secretKeyId: string;
  secretEnvelopeBase64: string;
  maskedTokenSuffix: string;
}

export function deriveConversionDestinationId(orgId: string, idempotencyKey: string): string {
  const hash = createHash('sha256').update(`ludy:ads-conversion-dest:${orgId}:${idempotencyKey}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x40;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function sealAdsConversionToken(
  broker: CredentialBroker | null | undefined,
  orgId: string,
  destinationId: string,
  rawToken: string,
): SealedConversionToken {
  if (!broker || broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const clean = rawToken.trim();
  const sealed = broker.seal(clean, {
    orgId,
    provider: ADS_CONVERSION_SECRET_PROVIDER,
    externalAccountId: destinationId,
  });
  return {
    secretKeyId: sealed.keyId,
    secretEnvelopeBase64: sealed.envelope.toString('base64'),
    maskedTokenSuffix: maskConversionTokenSuffix(clean),
  };
}

export async function runAdsConversionEnqueue(
  deps: { runtime: Runtime },
  job: AdsConversionEnqueueJob,
): Promise<{ enqueued: number; skippedNoConsent: number; deduplicated: number }> {
  if (!(await deps.runtime.appOn(job.orgId, 'ads'))) {
    return { enqueued: 0, skippedNoConsent: 0, deduplicated: 0 };
  }
  return deps.runtime.execute<{ enqueued: number; skippedNoConsent: number; deduplicated: number }>(
    'ads.conversion.enqueue_from_event',
    {
      sourceType: job.sourceType,
      sourceId: job.sourceId,
      partyId: job.partyId,
      valueAmount: job.valueAmount,
      currency: job.currency,
      ...(job.eventTime ? { eventTime: job.eventTime } : {}),
    },
    { actor: ACTOR, orgId: job.orgId },
  );
}

export async function runAdsConversionSweep(deps: {
  workerDb: Db;
  runtime: Runtime;
  send: (job: AdsConversionDeliverJob) => Promise<unknown>;
}): Promise<{ handedOver: number; failures: number }> {
  const done = { handedOver: 0, failures: 0 };
  const { rows } = await sql<{ org_id: string; event_log_id: string; destination_id: string }>`
    SELECT org_id, event_log_id, destination_id
    FROM ludy_ads.conversion_event_sweep_due(${SWEEP_LIMIT}::int)
  `.execute(deps.workerDb);

  for (const row of rows) {
    try {
      if (!(await deps.runtime.appOn(row.org_id, 'ads'))) continue;
      await deps.send({
        orgId: row.org_id,
        eventLogId: row.event_log_id,
        destinationId: row.destination_id,
      });
      done.handedOver += 1;
    } catch (error) {
      done.failures += 1;
      console.warn(
        `[ads-conversion-sweep] event ${row.event_log_id.slice(0, 8)}`,
        error instanceof Error ? error.name : typeof error,
      );
    }
  }
  return done;
}

export interface AdsConversionDeliverDeps {
  runtime: Runtime;
  workerDb: Db;
  broker?: CredentialBroker | null;
  googleDeveloperToken?: string | null;
  egress?: Partial<EgressOptions>;
  now?: () => Date;
}

export async function runAdsConversionDeliver(
  deps: AdsConversionDeliverDeps,
  job: AdsConversionDeliverJob,
): Promise<'sent' | 'retry' | 'failed' | 'skipped'> {
  const ctx = { actor: ACTOR, orgId: job.orgId };
  if (!(await deps.runtime.appOn(job.orgId, 'ads', { fresh: true }))) {
    return 'skipped';
  }

  const loaded = await deps.runtime.query<ConversionDeliveryLoadOutput | null>(
    'ads.conversion.delivery_load',
    { eventLogId: job.eventLogId },
    ctx,
  );
  if (!loaded || loaded.status !== 'queued') {
    return 'skipped';
  }
  if (loaded.sourceType === 'test_event' && !loaded.testMode) {
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'failed',
        transportMode: loaded.transportMode,
        errorCode: 'TEST_EVENT_REQUIRES_TEST_MODE',
        responseSummary: 'Test event blocked because destination is now in live mode',
      },
      ctx,
    );
    return 'failed';
  }

  // Honor the transport_mode recorded at enqueue time: a row queued in non-live mode ('stub' or
  // 'test_event') must never be upgraded to 'live' even if the destination is later switched to live.
  const currentDestinationMode: AdsConversionTransportMode =
    loaded.testMode && !loaded.hasSecret ? 'stub' : loaded.testMode ? 'test_event' : 'live';
  const transportMode: AdsConversionTransportMode =
    loaded.transportMode === 'stub'
      ? 'stub'
      : loaded.transportMode === 'test_event'
        ? currentDestinationMode === 'stub'
          ? 'stub'
          : 'test_event'
        : 'live';
  const effectiveTestMode = transportMode !== 'live';

  if (loaded.sourceType !== 'test_event' && (!loaded.consentActive || loaded.partyErased)) {
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'skipped_no_consent',
        transportMode,
        errorCode: loaded.partyErased ? 'PDPL_ERASED' : 'CONSENT_REVOKED',
        responseSummary: loaded.partyErased ? 'erased_by_pdpl' : 'consent_revoked',
      },
      ctx,
    );
    return 'skipped';
  }
  if (!loaded.enabled && loaded.sourceType !== 'test_event') {
    return 'skipped';
  }
  if (loaded.transportMode === 'live' && loaded.testMode) {
    // Fail cleanly out of the minute sweep without demoting transport_mode or scrubbing hashes,
    // so live-queued orders neither starve other orgs' sweeps nor leak as test/stub deliveries.
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'failed',
        transportMode: 'live',
        errorCode: 'LIVE_EVENT_REQUIRES_LIVE_MODE',
        responseSummary: 'Queued live conversion blocked because destination is currently in test mode',
      },
      ctx,
    );
    return 'failed';
  }
  if (transportMode === 'test_event' && !loaded.testMode) {
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'failed',
        transportMode: 'test_event',
        errorCode: 'TEST_EVENT_REQUIRES_TEST_MODE',
        responseSummary: 'Queued test_event conversion blocked because destination is now in live mode',
      },
      ctx,
    );
    return 'failed';
  }

  const now = deps.now ? deps.now() : new Date();
  // Defer if an overlapping sweep job ran before the backoff window elapsed (e.g. after HTTP 429).
  if (loaded.nextAttemptAtIso) {
    const nextAttemptMs = Date.parse(loaded.nextAttemptAtIso);
    if (Number.isFinite(nextAttemptMs) && nextAttemptMs > now.getTime()) {
      return 'skipped';
    }
  }
  const nextAttemptNumber = loaded.attemptCount + 1;

  // Resolve click touch timestamp through the CRM query boundary so modules/ads performs zero cross-module SQL.
  let clickTouchedAtIso = loaded.clickTouchedAtIso;
  if (!clickTouchedAtIso && loaded.clickId && loaded.sourceType !== 'test_event') {
    try {
      const crmCtx = await deps.runtime.query<{
        clickId: string | null;
        clickIdKind: string | null;
        clickTouchedAtIso: string | null;
      }>(
        'crm.attribution.conversion_context',
        {
          sourceType: loaded.sourceType,
          sourceId: loaded.sourceId,
          partyId: loaded.partyId,
          clickIdKind: loaded.clickIdKind,
        },
        ctx,
      );
      // Only pair clickTouchedAtIso when CRM's current attribution clickId still matches the queued event's clickId.
      clickTouchedAtIso = crmCtx.clickId === loaded.clickId ? (crmCtx.clickTouchedAtIso ?? null) : null;
    } catch {
      clickTouchedAtIso = null;
    }
  }

  // Local stub mode is strictly permitted ONLY when effective transportMode is 'stub' (never upgraded to live).
  if (transportMode === 'stub') {
    try {
      // Still build & validate the pinned vendor request shape to guarantee invariants even in stub mode.
      const built = buildConversionVendorRequest({
        platform: loaded.platform,
        pixelOrDatasetId: loaded.pixelOrDatasetId,
        conversionActionId: loaded.conversionActionId,
        testMode: true,
        testEventCode: loaded.testEventCode,
        accessToken: 'stub-token',
        developerToken: deps.googleDeveloperToken,
        eventId: loaded.eventId,
        eventName: loaded.eventName,
        eventTimeIso: loaded.eventTimeIso,
        valueAmount: loaded.valueAmount,
        currency: loaded.currency,
        emailSha256: loaded.emailSha256,
        phoneSha256: loaded.phoneSha256,
        clickId: loaded.clickId,
        clickIdKind: loaded.clickIdKind,
        clickTouchedAtIso,
      });
      assertPinnedVendorUrl(built.url, loaded.platform);

      await deps.runtime.execute(
        'ads.conversion.delivery_record',
        {
          eventLogId: loaded.eventLogId,
          destinationId: loaded.destinationId,
          outcome: 'sent',
          transportMode: 'stub',
          responseStatus: 200,
          responseSummary: `stub_accepted:${loaded.platform}:${loaded.eventName}`,
        },
        ctx,
      );
      return 'sent';
    } catch (error) {
      const code = error instanceof DomainError ? error.code : error instanceof Error ? error.message : 'STUB_INVALID';
      await deps.runtime.execute(
        'ads.conversion.delivery_record',
        {
          eventLogId: loaded.eventLogId,
          destinationId: loaded.destinationId,
          outcome: 'failed',
          transportMode: 'stub',
          errorCode: code.slice(0, 64),
          responseSummary: sanitizeVendorResponseSummary(code),
        },
        ctx,
      );
      return 'failed';
    }
  }

  if (!loaded.hasSecret) {
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'failed',
        transportMode,
        errorCode: 'SECRET_MISSING',
        responseSummary: 'Live destination has no sealed access token',
      },
      ctx,
    );
    return 'failed';
  }

  if (!deps.broker || deps.broker.id === 'none') {
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: 'failed',
        transportMode,
        errorCode: 'BROKER_NOT_CONFIGURED',
        responseSummary: 'Credential broker unavailable',
      },
      ctx,
    );
    return 'failed';
  }

  let accessToken: string | null = null;
  try {
    const { rows: secretRows } = await sql<{ destination_id: string; key_id: string; envelope: Buffer }>`
      SELECT destination_id, key_id, envelope
      FROM ludy_ads.conversion_destination_secret_worker_get(${job.orgId}::uuid, ${loaded.destinationId}::uuid)
    `.execute(deps.workerDb);
    const sealed = secretRows[0];
    if (!sealed) {
      await deps.runtime.execute(
        'ads.conversion.delivery_record',
        {
          eventLogId: loaded.eventLogId,
          destinationId: loaded.destinationId,
          outcome: 'failed',
          transportMode,
          errorCode: 'SECRET_MISSING',
          responseSummary: 'Sealed destination credential not found',
        },
        ctx,
      );
      return 'failed';
    }

    accessToken = deps.broker.open(
      { keyId: sealed.key_id, envelope: Buffer.from(sealed.envelope) },
      {
        orgId: job.orgId,
        provider: ADS_CONVERSION_SECRET_PROVIDER,
        externalAccountId: loaded.destinationId,
      },
    );

    const built = buildConversionVendorRequest({
      platform: loaded.platform,
      pixelOrDatasetId: loaded.pixelOrDatasetId,
      conversionActionId: loaded.conversionActionId,
      testMode: effectiveTestMode,
      testEventCode: loaded.testEventCode,
      accessToken,
      developerToken: deps.googleDeveloperToken,
      eventId: loaded.eventId,
      eventName: loaded.eventName,
      eventTimeIso: loaded.eventTimeIso,
      valueAmount: loaded.valueAmount,
      currency: loaded.currency,
      emailSha256: loaded.emailSha256,
      phoneSha256: loaded.phoneSha256,
      clickId: loaded.clickId,
      clickIdKind: loaded.clickIdKind,
      clickTouchedAtIso,
    });
    const pinnedUrl = assertPinnedVendorUrl(built.url, loaded.platform);
    const expectedHost = PINNED_CAPI_HOSTS[loaded.platform];

    const send = egressFetch({
      timeoutMs: ATTEMPT_MS,
      maxBytes: MAX_ANSWER_BYTES,
      overLimit: 'truncate',
      httpsOnly: true,
      hostAllowed: (host) => host.toLowerCase() === expectedHost,
      userAgent: 'Ludy-CAPI/1',
      ...deps.egress,
    });
    const resp = await send(pinnedUrl.toString(), {
      method: built.method,
      headers: built.headers,
      body: JSON.stringify(built.body),
    });

    const rawText = await resp.text().catch(() => '');
    const summary = sanitizeVendorResponseSummary(rawText);
    const parsedResp = parseConversionVendorResponse(loaded.platform, resp.status, rawText);

    if (parsedResp.ok) {
      await deps.runtime.execute(
        'ads.conversion.delivery_record',
        {
          eventLogId: loaded.eventLogId,
          destinationId: loaded.destinationId,
          outcome: 'sent',
          transportMode,
          responseStatus: resp.status,
          responseSummary: summary ?? `http_${resp.status}`,
        },
        ctx,
      );
      return 'sent';
    }

    const canRetry = parsedResp.retryable && nextAttemptNumber < CONVERSION_MAX_ATTEMPTS;
    const backoffSec = computeConversionBackoffSeconds(nextAttemptNumber);
    const nextAttemptAt = canRetry ? new Date(now.getTime() + backoffSec * 1000).toISOString() : null;
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: canRetry ? 'retry' : 'failed',
        transportMode,
        responseStatus: resp.status,
        responseSummary: summary ?? `http_${resp.status}`,
        errorCode: parsedResp.errorCode ?? `HTTP_${resp.status}`,
        nextAttemptAt,
      },
      ctx,
    );
    return canRetry ? 'retry' : 'failed';
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '';
    const isDeterministicConfigError =
      (error instanceof DomainError && error.status < 500) ||
      rawMsg.startsWith('PINNED_HOST_') ||
      rawMsg.startsWith('INVALID_') ||
      rawMsg === 'TEST_EVENT_CODE_REQUIRED' ||
      rawMsg === 'GOOGLE_DEVELOPER_TOKEN_REQUIRED';
    const canRetry = !isDeterministicConfigError && nextAttemptNumber < CONVERSION_MAX_ATTEMPTS;
    const backoffSec = computeConversionBackoffSeconds(nextAttemptNumber);
    const nextAttemptAt = canRetry ? new Date(now.getTime() + backoffSec * 1000).toISOString() : null;
    const errorCode =
      error instanceof DomainError
        ? error.code
        : isDeterministicConfigError && rawMsg
          ? rawMsg
          : error instanceof Error
            ? error.name
            : 'NETWORK_ERROR';
    await deps.runtime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: loaded.eventLogId,
        destinationId: loaded.destinationId,
        outcome: canRetry ? 'retry' : 'failed',
        transportMode,
        errorCode: errorCode.slice(0, 64),
        responseSummary: sanitizeVendorResponseSummary(errorCode),
        nextAttemptAt,
      },
      ctx,
    );
    return canRetry ? 'retry' : 'failed';
  } finally {
    accessToken = null;
  }
}
