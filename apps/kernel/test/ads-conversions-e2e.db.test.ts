// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB & worker tests for Wave J1 (#13108): local zero-credential stub delivery,
// retry backoff & sweep, secret reseal, and Uy signal-health advisor AI-off fallback.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsConversionDestinationView, AdsConversionEventLogView } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { runAdsConversionDeliver, runAdsConversionEnqueue, runAdsConversionSweep, sealAdsConversionToken } from '../src/ads-conversions.ts';
import { runAdsConversionHealthAdvisor } from '../src/ads-conversion-health-ai.ts';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { resealCredentials } from '../src/credential-reseal.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './invariant/fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('outbound Ad Conversions API worker pipeline, stub mode, advisor, and reseal (#13108)', () => {
  const dbName = `ludy_test_ads_conv_e2e_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let orgId = '';
  let ownerId = '';

  const keyOld = parseVaultKey(randomBytes(32).toString('base64'));
  const keyNew = parseVaultKey(randomBytes(32).toString('base64'));
  const vaultOld = new CredentialVault([keyOld]);
  const vaultRotated = new CredentialVault([keyNew, keyOld]);

  const asOwner = (): UserActor => ({ type: 'user', userId: ownerId, aal: 'aal1', sessionId: randomUUID() });

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 5 }, dbIds);
    pools.push(appPool);
    const appDb = createDb(appPool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 5 }, dbIds);
    pools.push(workerPool);
    workerDb = createDb(workerPool);

    const manifests = [...TEST_MANIFESTS, adsManifest.tables];
    const defs = {
      commands: [...kernelCommands, ...adsCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries, ...crmQueries],
    };
    runtime = new Runtime(appDb, { manifests }).register(defs);
    workerRuntime = new Runtime(workerDb, { manifests }).register(defs);

    ownerId = await upsertIdentity(appDb, {
      issuer: 'ads-conv-e2e',
      subject: 'owner',
      email: 'owner@ads-conv-e2e.test',
      name: 'Shop Owner',
    });
    orgId = (await createOrg(runtime, asOwner(), 'Local Shop CAPI')).orgId;
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('delivers test and milestone events locally in zero-credential stub mode, sweeps due rows, and serves AI-off Uy advisor', async () => {
    // 1. Save a test-mode destination with NO access token -> zero-credential stub mode.
    const dest = await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        platform: 'tiktok_events',
        label: 'Local Stub TikTok',
        pixelOrDatasetId: 'TT_LOCAL_1',
        testMode: true,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    expect(dest.hasSecret).toBe(false);

    // 2. Queue a synthetic test event and run deliver worker -> succeeds locally in stub mode with zero network calls.
    const testQueued = await runtime.execute<{ eventLogId: string; status: string }>(
      'ads.conversion.send_test',
      { destinationId: dest.id, valueAmount: '150000', currency: 'VND' },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    expect(testQueued.status).toBe('queued');

    const delivered = await runAdsConversionDeliver(
      { runtime: workerRuntime, workerDb, broker: vaultOld },
      { orgId, eventLogId: testQueued.eventLogId, destinationId: dest.id },
    );
    expect(delivered).toBe('sent');

    const logs = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: dest.id, limit: 10 },
      { actor: asOwner(), orgId },
    );
    expect(logs[0]?.status).toBe('sent');
    expect(logs[0]?.transportMode).toBe('stub');
    expect(logs[0]?.responseStatus).toBe(200);

    // 3. Enqueue from CRM event helper + sweep hands due queued rows to deliver.
    const partyId = randomUUID();
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Buyer', 'buyer@example.com', '0901234567')`,
        [orgId, partyId],
      );
    } finally {
      await adminClient.end();
    }
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      {
        orgId,
        sourceType: 'booking',
        sourceId: randomUUID(),
        partyId,
        valueAmount: '250000',
        currency: 'VND',
      },
    );
    const swept: Array<{ orgId: string; eventLogId: string; destinationId: string }> = [];
    const sweptRes = await runAdsConversionSweep({
      workerDb,
      runtime: workerRuntime,
      send: async (item) => {
        swept.push(item);
      },
    });
    expect(sweptRes.handedOver).toBeGreaterThanOrEqual(1);
    expect(sweptRes.failures).toBe(0);
    expect(swept[0]?.orgId).toBe(orgId);

    // 4. Uy signal-health advisor works deterministically with AI off (analyze = undefined).
    const advisor = await runAdsConversionHealthAdvisor(
      { runtime },
      { orgId, actor: asOwner() },
      { days: 30, language: 'vi' },
    );
    expect(advisor.aiState).toBe('ai_off');
    expect(advisor.deterministicFallback).toBe(true);
    expect(advisor.summary.length).toBeGreaterThan(0);
    expect(advisor.recommendations.length).toBeGreaterThanOrEqual(1);

    // 5. Credential reseal rotates sealed conversion destination tokens cleanly.
    const destId2 = randomUUID();
    const sealed = sealAdsConversionToken(vaultOld, orgId, destId2, 'TOKEN-TO-ROTATE-13108');
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        destinationId: destId2,
        platform: 'meta_capi',
        label: 'Reseal Meta Pixel',
        pixelOrDatasetId: '555666777',
        testMode: true,
        testEventCode: 'TEST_RESEAL',
        enabled: false,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        secretKeyId: sealed.secretKeyId,
        secretEnvelopeBase64: sealed.secretEnvelopeBase64,
        maskedTokenSuffix: sealed.maskedTokenSuffix,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const reseal = await resealCredentials({ runtime: workerRuntime, broker: vaultRotated, workerDb });
    expect(reseal.resealed).toBeGreaterThanOrEqual(1);
    expect(reseal.unopenable).toEqual([]);
    const afterReseal = await workerPool.query<{ key_id: string; envelope: Buffer }>(
      'SELECT key_id, envelope FROM ludy_ads.conversion_destination_secret_worker_get($1::uuid, $2::uuid)',
      [orgId, destId2],
    );
    expect(afterReseal.rows[0]?.key_id).toBe(vaultRotated.keyId);
    expect(
      vaultRotated.open(
        { keyId: afterReseal.rows[0]!.key_id, envelope: afterReseal.rows[0]!.envelope },
        { orgId, provider: 'ads_conversion_destination', externalAccountId: destId2 },
      ),
    ).toBe('TOKEN-TO-ROTATE-13108');
  });

  it('never upgrades a real order queued in stub or test_event mode to live after switching the destination to live (#13108)', async () => {
    const partyId = randomUUID();
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Dry Run Buyer', 'dryrun@example.com', '0901234567')`,
        [orgId, partyId],
      );
    } finally {
      await adminClient.end();
    }
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Real order queued while destination is in zero-credential stub mode (testMode: true, hasSecret: false).
    const stubDestId = randomUUID();
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: stubDestId,
        platform: 'meta_capi',
        label: 'Stub To Live Guard Pixel',
        pixelOrDatasetId: '111222333',
        testMode: true,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const stubOrderId = randomUUID();
    const enqStub = await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      {
        orgId,
        sourceType: 'sales_order',
        sourceId: stubOrderId,
        partyId,
        valueAmount: '500000',
        currency: 'VND',
      },
    );
    expect(enqStub.enqueued).toBeGreaterThanOrEqual(1);

    const stubLogsBefore = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: stubDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const stubEvent = stubLogsBefore.find((row) => row.sourceId === stubOrderId);
    expect(stubEvent).toBeDefined();
    expect(stubEvent?.transportMode).toBe('stub');
    expect(stubEvent?.status).toBe('queued');

    // Switch destination to live WITH a sealed secret BEFORE the delivery worker runs.
    const sealedStubLive = sealAdsConversionToken(vaultOld, orgId, stubDestId, 'LIVE-TOKEN-STUB-GUARD');
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: stubDestId,
        platform: 'meta_capi',
        label: 'Stub To Live Guard Pixel',
        pixelOrDatasetId: '111222333',
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        secretKeyId: sealedStubLive.secretKeyId,
        secretEnvelopeBase64: sealedStubLive.secretEnvelopeBase64,
        maskedTokenSuffix: sealedStubLive.maskedTokenSuffix,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );

    let stubVendorCalls = 0;
    const stubOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        egress: {
          resolve: async () => {
            stubVendorCalls += 1;
            throw new Error('stub-queued order must never trigger outbound live HTTP');
          },
        },
      },
      { orgId, eventLogId: stubEvent!.id, destinationId: stubDestId },
    );
    expect(stubOutcome).toBe('sent');
    expect(stubVendorCalls).toBe(0);

    const stubLogsAfter = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: stubDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const stubEventAfter = stubLogsAfter.find((row) => row.id === stubEvent!.id);
    expect(stubEventAfter?.status).toBe('sent');
    expect(stubEventAfter?.transportMode).toBe('stub');
    expect(stubEventAfter?.responseSummary).toContain('stub_accepted:meta_capi:Purchase');

    // Leftover stub delivery must not mark the now-live destination as having a live send.
    const destsAfterStub = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asOwner(), orgId },
    );
    const stubDestAfter = destsAfterStub.find((d) => d.id === stubDestId);
    expect(stubDestAfter?.consecutiveFailures).toBe(0);
    expect(stubDestAfter?.lastSentAt).toBeNull();
    expect(stubDestAfter?.lastErrorCode).toBeNull();

    // 2. Real order queued while destination is in test_event mode (testMode: true, hasSecret: true).
    const testEventDestId = randomUUID();
    const sealedTestEvent = sealAdsConversionToken(vaultOld, orgId, testEventDestId, 'LIVE-TOKEN-TEST-EVENT-GUARD');
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: testEventDestId,
        platform: 'meta_capi',
        label: 'TestEvent To Live Guard Pixel',
        pixelOrDatasetId: '444555666',
        testMode: true,
        testEventCode: 'TEST_GUARD_13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        secretKeyId: sealedTestEvent.secretKeyId,
        secretEnvelopeBase64: sealedTestEvent.secretEnvelopeBase64,
        maskedTokenSuffix: sealedTestEvent.maskedTokenSuffix,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const testModeOrderId = randomUUID();
    await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      {
        orgId,
        sourceType: 'sales_order',
        sourceId: testModeOrderId,
        partyId,
        valueAmount: '750000',
        currency: 'VND',
      },
    );
    const testEventLogsBefore = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: testEventDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const testModeOrderEvent = testEventLogsBefore.find((row) => row.sourceId === testModeOrderId);
    expect(testModeOrderEvent).toBeDefined();
    expect(testModeOrderEvent?.transportMode).toBe('test_event');
    expect(testModeOrderEvent?.status).toBe('queued');

    // Switch destination to live (testMode: false) BEFORE delivery runs.
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: testEventDestId,
        platform: 'meta_capi',
        label: 'TestEvent To Live Guard Pixel',
        pixelOrDatasetId: '444555666',
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );

    let testEventVendorCalls = 0;
    const testEventOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        egress: {
          resolve: async () => {
            testEventVendorCalls += 1;
            throw new Error('test_event-queued order must never trigger outbound live HTTP');
          },
        },
      },
      { orgId, eventLogId: testModeOrderEvent!.id, destinationId: testEventDestId },
    );
    expect(testEventOutcome).toBe('failed');
    expect(testEventVendorCalls).toBe(0);

    const testEventLogsAfter = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: testEventDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const testEventRowAfter = testEventLogsAfter.find((row) => row.id === testModeOrderEvent!.id);
    expect(testEventRowAfter?.status).toBe('failed');
    expect(testEventRowAfter?.transportMode).toBe('test_event');
    expect(testEventRowAfter?.lastErrorCode).toBe('TEST_EVENT_REQUIRES_TEST_MODE');

    // Blocking a leftover test_event row must not inflate the now-live destination's failure counter.
    const destsAfterTestEvent = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asOwner(), orgId },
    );
    const testEventDestAfter = destsAfterTestEvent.find((d) => d.id === testEventDestId);
    expect(testEventDestAfter?.consecutiveFailures).toBe(0);
    expect(testEventDestAfter?.lastSentAt).toBeNull();
    expect(testEventDestAfter?.lastErrorCode).toBeNull();

    // Retrying that test_event row while the destination is in live mode must also be refused.
    await expect(
      runtime.execute(
        'ads.conversion.retry',
        { eventLogId: testModeOrderEvent!.id },
        { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'TEST_EVENT_REQUIRES_TEST_MODE' });

    // 3. Real order queued in live mode must NOT be demoted, sent as test/stub, or scrubbed while
    // the destination is temporarily toggled to testMode for debugging, and must deliver live once
    // restored to live mode.
    const liveRecoveryDestId = randomUUID();
    const sealedLiveRecovery = sealAdsConversionToken(vaultOld, orgId, liveRecoveryDestId, 'LIVE-TOKEN-RECOVERY-13108');
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: liveRecoveryDestId,
        platform: 'meta_capi',
        label: 'Live Recovery Pixel',
        pixelOrDatasetId: '777888999',
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        secretKeyId: sealedLiveRecovery.secretKeyId,
        secretEnvelopeBase64: sealedLiveRecovery.secretEnvelopeBase64,
        maskedTokenSuffix: sealedLiveRecovery.maskedTokenSuffix,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const liveOrderId = randomUUID();
    await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      {
        orgId,
        sourceType: 'sales_order',
        sourceId: liveOrderId,
        partyId,
        valueAmount: '900000',
        currency: 'VND',
      },
    );
    const liveLogsBefore = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: liveRecoveryDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const liveOrderEvent = liveLogsBefore.find((row) => row.sourceId === liveOrderId);
    expect(liveOrderEvent).toBeDefined();
    expect(liveOrderEvent?.transportMode).toBe('live');

    // Temporarily toggle destination to testMode with a valid testEventCode -> worker fails the
    // live-queued row cleanly out of the sweep with LIVE_EVENT_REQUIRES_LIVE_MODE without sending
    // a test_event/stub, demoting transportMode, scrubbing hashes, or inflating health counters.
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: liveRecoveryDestId,
        platform: 'meta_capi',
        label: 'Live Recovery Pixel',
        pixelOrDatasetId: '777888999',
        testMode: true,
        testEventCode: 'TEST_RECOVERY_13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    let debugTestModeVendorCalls = 0;
    const debugBlockOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        egress: {
          resolve: async () => {
            debugTestModeVendorCalls += 1;
            throw new Error('live-queued order must be blocked while destination is in testMode');
          },
        },
      },
      { orgId, eventLogId: liveOrderEvent!.id, destinationId: liveRecoveryDestId },
    );
    expect(debugBlockOutcome).toBe('failed');
    expect(debugTestModeVendorCalls).toBe(0);

    const liveLogsAfterFail = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: liveRecoveryDestId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const liveRowAfterFail = liveLogsAfterFail.find((row) => row.id === liveOrderEvent!.id);
    expect(liveRowAfterFail?.status).toBe('failed');
    expect(liveRowAfterFail?.transportMode).toBe('live');
    expect(liveRowAfterFail?.lastErrorCode).toBe('LIVE_EVENT_REQUIRES_LIVE_MODE');

    // Blocking a live-queued row during testMode must not corrupt destination health counters.
    const destsWhileTest = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asOwner(), orgId },
    );
    const liveRecoveryDestWhileTest = destsWhileTest.find((d) => d.id === liveRecoveryDestId);
    expect(liveRecoveryDestWhileTest?.consecutiveFailures).toBe(0);
    expect(liveRecoveryDestWhileTest?.lastErrorCode).toBeNull();

    // Retrying a live-queued row while the destination is still in testMode must be refused cleanly.
    await expect(
      runtime.execute(
        'ads.conversion.retry',
        { eventLogId: liveOrderEvent!.id },
        { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'LIVE_EVENT_REQUIRES_LIVE_MODE' });

    // Switch back to live: retry must succeed and proceed to live delivery (not blocked as test_event).
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: liveRecoveryDestId,
        platform: 'meta_capi',
        label: 'Live Recovery Pixel',
        pixelOrDatasetId: '777888999',
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const retried = await runtime.execute<{ eventLogId: string; status: string }>(
      'ads.conversion.retry',
      { eventLogId: liveOrderEvent!.id },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    expect(retried.status).toBe('queued');

    let liveRetryCalls = 0;
    const liveRetryOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        egress: {
          resolve: async () => {
            liveRetryCalls += 1;
            throw new Error('stop_before_live_network');
          },
        },
      },
      { orgId, eventLogId: liveOrderEvent!.id, destinationId: liveRecoveryDestId },
    );
    expect(liveRetryCalls).toBe(1);
    expect(liveRetryOutcome).toBe('retry');
  });

  it('defers delivery while next_attempt_at is in the future to guard against overlapping sweeps (#13167)', async () => {
    const destId = randomUUID();
    const sealed = sealAdsConversionToken(vaultOld, orgId, destId, 'TOKEN-BACKOFF-GUARD-13167');
    await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: destId,
        platform: 'meta_capi',
        label: 'Backoff Guard Pixel',
        pixelOrDatasetId: '111222333',
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
        secretKeyId: sealed.secretKeyId,
        secretEnvelopeBase64: sealed.secretEnvelopeBase64,
        maskedTokenSuffix: sealed.maskedTokenSuffix,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const partyId = randomUUID();
    const orderId = randomUUID();
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Backoff Buyer', 'backoff-13167@example.com', '0283334401')`,
        [orgId, partyId],
      );
    } finally {
      await adminClient.end();
    }
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      {
        orgId,
        sourceType: 'sales_order',
        sourceId: orderId,
        partyId,
        valueAmount: '500000',
        currency: 'VND',
      },
    );
    const logs = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: destId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const eventRow = logs.find((r) => r.sourceId === orderId)!;
    expect(eventRow).toBeDefined();

    const baseNow = new Date('2027-01-10T10:00:00.000Z');
    const retryAfter = new Date(baseNow.getTime() + 60_000);
    const adminClient2 = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient2.connect();
    try {
      await adminClient2.query(
        `UPDATE ludy_ads.conversion_event_log SET status = 'queued', attempt_count = 1, next_attempt_at = $1 WHERE org_id = $2 AND id = $3`,
        [retryAfter.toISOString(), orgId, eventRow.id],
      );
    } finally {
      await adminClient2.end();
    }

    let vendorCalls = 0;
    const earlyOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        now: () => baseNow,
        egress: {
          resolve: async () => {
            vendorCalls += 1;
            throw new Error('should_not_call_before_backoff');
          },
        },
      },
      { orgId, eventLogId: eventRow.id, destinationId: destId },
    );
    expect(earlyOutcome).toBe('skipped');
    expect(vendorCalls).toBe(0);

    const afterSkip = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: destId, limit: 5 },
      { actor: asOwner(), orgId },
    );
    expect(afterSkip.find((r) => r.id === eventRow.id)?.attemptCount).toBe(1);

    const dueOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vaultOld,
        now: () => retryAfter,
        egress: {
          resolve: async () => {
            vendorCalls += 1;
            throw new Error('backoff_elapsed_reached_egress');
          },
        },
      },
      { orgId, eventLogId: eventRow.id, destinationId: destId },
    );
    expect(dueOutcome).toBe('retry');
    expect(vendorCalls).toBe(1);
  });

  it('holds click IDs out of canonical attribution on unverified landing matches and keeps them for new parties (#13167)', async () => {
    const existingPartyId = randomUUID();
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Victim Contact', 'victim-13167@example.com', '0283334402')`,
        [orgId, existingPartyId],
      );
      const bucket = 'test-bucket-13167';
      const existingNotice = JSON.stringify({
        orgId,
        submissionId: randomUUID(),
        pageId: randomUUID(),
        slug: 'promo-13167',
        pageTitle: 'Promo 13167',
        name: 'Spoofed Name',
        email: 'victim-13167@example.com',
        phone: '0283334402',
        consentVersion: 'v1',
        consentedAt: new Date().toISOString(),
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'spoof',
        clickId: 'ATTACKER_FBCLID_13167',
        clickIdKind: 'fbclid',
      });
      const freshNotice = JSON.stringify({
        orgId,
        submissionId: randomUUID(),
        pageId: randomUUID(),
        slug: 'promo-13167',
        pageTitle: 'Promo 13167',
        name: 'Real New Lead',
        email: 'fresh-lead-13167@example.com',
        phone: '0283334403',
        consentVersion: 'v1',
        consentedAt: new Date().toISOString(),
        utmSource: 'facebook',
        utmMedium: 'cpc',
        utmCampaign: 'fresh',
        clickId: 'LEGIT_FBCLID_13167',
        clickIdKind: 'fbclid',
      });
      await adminClient.query(
        `INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body) VALUES ('landing_page', $1, pg_catalog.convert_to($2, 'UTF8')), ('landing_page', $1, pg_catalog.convert_to($3, 'UTF8'))`,
        [bucket, existingNotice, freshNotice],
      );
    } finally {
      await adminClient.end();
    }

    const intake = await runConversationIntake({ workerDb, runtime: workerRuntime });
    expect(intake.stored).toBe(2);
    expect(intake.dropped).toBe(0);

    const adminCheck = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminCheck.connect();
    try {
      const victimTouch = await adminCheck.query<{ click_id: string | null; click_id_kind: string | null }>(
        `SELECT click_id, click_id_kind FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL ORDER BY touch_role DESC LIMIT 1`,
        [orgId, existingPartyId],
      );
      expect(victimTouch.rows).toHaveLength(1);
      expect(victimTouch.rows[0]).toEqual({ click_id: null, click_id_kind: null });

      const freshTouch = await adminCheck.query<{ click_id: string | null; click_id_kind: string | null }>(
        `SELECT t.click_id, t.click_id_kind
         FROM ludy_crm.attribution_touch t
         JOIN ludy_kernel.party p ON p.org_id = t.org_id AND p.id = t.party_id
         WHERE t.org_id = $1 AND p.email = 'fresh-lead-13167@example.com' AND t.deal_id IS NULL
         ORDER BY t.touch_role DESC LIMIT 1`,
        [orgId],
      );
      expect(freshTouch.rows[0]).toEqual({ click_id: 'LEGIT_FBCLID_13167', click_id_kind: 'fbclid' });
    } finally {
      await adminCheck.end();
    }
  });

  it('keeps blocking unverified booking conversions until bookingConfirmContact verifies the link (#13167)', async () => {
    const dest = await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        platform: 'meta_capi',
        label: 'Booking Verify Pixel',
        pixelOrDatasetId: '444555666',
        testMode: true,
        enabled: true,
        triggerSalesOrderPaid: false,
        triggerDealWon: false,
        triggerBookingScheduled: true,
      },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );

    const partyId = randomUUID();
    const eventTypeId = randomUUID();
    const calendarEventId = randomUUID();
    const bookingId = randomUUID();
    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Booking VIP', 'booking-vip-13167@example.com', '0283334404')`,
        [orgId, partyId],
      );
      await adminClient.query(
        `INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, host_user_id, active, created_by)
         VALUES ($1, $2, 'tu-van-13167', 'Tư vấn 13167', 30, $3, true, $3)`,
        [orgId, eventTypeId, ownerId],
      );
      await adminClient.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, starts_at, ends_at, time_zone, title, kind, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Asia/Ho_Chi_Minh', 'Tư vấn 13167', 'booking', 'active', $3)`,
        [orgId, calendarEventId, ownerId, startsAt.toISOString(), endsAt.toISOString()],
      );
      await adminClient.query(
        `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, visitor_name, email, phone, party_id, party_unverified, time_zone, request_token_sha256, attribution)
         VALUES ($1, $2, $3, $4, $5, $6, 'confirmed', 'Guest', 'booking-vip-13167@example.com', '0283334404', $7, true, 'Asia/Ho_Chi_Minh', $8, $9::jsonb)`,
        [
          orgId,
          bookingId,
          eventTypeId,
          calendarEventId,
          startsAt.toISOString(),
          endsAt.toISOString(),
          partyId,
          Buffer.alloc(32, 0xaa),
          JSON.stringify({ utmSource: 'facebook', clickId: 'BOOKING_FBCLID_13167', clickIdKind: 'fbclid' }),
        ],
      );
    } finally {
      await adminClient.end();
    }

    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId, consentStatus: 'granted', consentSource: 'crm_manual' },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );

    // 1. While party_unverified = true, conversion enqueue MUST return 0.
    const blocked = await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      { orgId, sourceType: 'booking', sourceId: bookingId, partyId: null, valueAmount: '0', currency: 'VND' },
    );
    expect(blocked).toEqual({ enqueued: 0, skippedNoConsent: 0, deduplicated: 0 });

    // 2. Staff verifies booking contact -> emits crm.booking.contact_verified and records booking attribution.
    await runtime.execute(
      'crm.booking.confirm_contact',
      { bookingId },
      { actor: asOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const adminCheck = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminCheck.connect();
    try {
      const ev = await adminCheck.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.booking.contact_verified' AND payload ->> 'booking_id' = $2`,
        [orgId, bookingId],
      );
      expect(ev.rows).toEqual([{ payload: { booking_id: bookingId, party_id: partyId } }]);
    } finally {
      await adminCheck.end();
    }

    // 3. Re-running enqueue after verification creates the queued Schedule conversion event with clickId.
    const afterVerify = await runAdsConversionEnqueue(
      { runtime: workerRuntime },
      { orgId, sourceType: 'booking', sourceId: bookingId, partyId, valueAmount: '0', currency: 'VND' },
    );
    expect(afterVerify.enqueued).toBe(1);

    const logs = await runtime.query<AdsConversionEventLogView[]>(
      'ads.conversion.event_log',
      { destinationId: dest.id, limit: 5 },
      { actor: asOwner(), orgId },
    );
    const row = logs.find((r) => r.sourceId === bookingId);
    expect(row?.eventName).toBe('Schedule');
    expect(row?.status).toBe('queued');
    expect(row?.hasClickId).toBe(true);
    expect(row?.clickIdKind).toBe('fbclid');
  });
});
