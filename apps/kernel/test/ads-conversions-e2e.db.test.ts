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
});
