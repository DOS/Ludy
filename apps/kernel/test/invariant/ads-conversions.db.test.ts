// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Wave J1 (#13108): Outbound Ad Conversions API Feedback Loop
// (Meta CAPI, Google Offline Conversions, TikTok Events).
// Pins:
//   1. Cross-org RLS isolation across conversion_destination, conversion_event_log, party_conversion_consent.
//   2. MACHINERY definer-only enforcement on conversion_destination_secret (zero table grants to ludy_app/ludy_worker,
//      definer role/org/actor guards, worker-only secret retrieval refused to ludy_app).
//   3. VN PDPL consent gate: contacts without explicit 'granted' consent are deterministically skipped with ZERO
//      hashed PII or click_id stored; revoking consent or running PDPL erasure scrubs queued rows and click_ids.
//   4. Idempotent deduplication per (org_id, destination_id, source_type, source_id) and decimal-string money.
//   5. Zero-PII MCP read `ads.mcp.conversions_health` restricted to owner/admin company grants only.
//   6. R2 proposal-only twin `ads.conversion.destination_action_approved` requires human approval before changing state.
//   7. `ludy_kernel.org_purge` deletes all 4 tables for a purged org without affecting another org.
// Part of the invariant suite: imports only package code under test and ./fixtures/*, never helpers outside test/invariant/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsConversionDestinationView, AdsConversionHealthSummary } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, parseVaultKey, Runtime, type SystemActor, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsManifest, adsQueries, hashEmailForCapi, hashPhoneForCapi } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { runAdsConversionDeliver } from '../../src/ads-conversions.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM: SystemActor = { type: 'system', component: 'ads-conversions-invariant' };

suite('outbound Ad Conversions API security invariants (#13108)', () => {
  const dbName = `ludy_test_ads_conv_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  let orgA = '';
  let orgB = '';
  const users = { owner: '', admin: '', member: '', viewer: '', foreign: '' };
  type RoleKey = keyof typeof users;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  let grantCounter = 0;
  async function insertGrant(
    org: string,
    userId: string,
    kind: 'company' | 'member',
    scopes: readonly string[],
  ): Promise<UserActor> {
    const id = randomUUID();
    grantCounter += 1;
    const clientId = `client-${grantCounter}-${id}`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Uy CAPI Test', 'mcp.example.com', $5, $6, clock_timestamp(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, userId, clientId, scopes, `oauth-${id}`, kind, kind === 'member' ? userId : null],
    );
    return {
      type: 'user',
      userId,
      aal: 'aal1',
      mcp: { grantId: id, clientId, clientName: 'Uy CAPI Test', scopes, kind },
    };
  }

  const asUser = (who: RoleKey, mfa = false): UserActor => ({
    type: 'user',
    userId: users[who],
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { mfaAt: Math.floor(Date.now() / 1000) } : {}),
    sessionId: randomUUID(),
  });

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      return err as DomainError;
    }
    throw new Error('expected a DomainError refusal');
  }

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
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 5 }, dbIds);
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

    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign'] as const) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'ads-conv-inv',
        subject: key,
        email: `${key}@ads-conv-inv.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(runtime, asUser('owner'), 'Org CAPI A')).orgId;
    orgB = (await createOrg(runtime, asUser('foreign'), 'Org CAPI B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.admin, users.member, users.viewer],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces MACHINERY definer-only secret storage and blocks direct reads/writes and cross-org access', async () => {
    const destId = randomUUID();
    const sealed = vault.seal(
      'CANARY-META-SECRET-TOKEN-13108',
      { orgId: orgA, provider: 'ads_conversion_destination', externalAccountId: destId },
    );
    const saved = await runtime.execute<AdsConversionDestinationView>(
      'ads.conversion.destination_save',
      {
        destinationId: destId,
        platform: 'meta_capi',
        label: 'Meta Main Pixel',
        pixelOrDatasetId: '123456789012345',
        testMode: true,
        testEventCode: 'TEST13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
        secretKeyId: sealed.keyId,
        secretEnvelopeBase64: sealed.envelope.toString('base64'),
        maskedTokenSuffix: '...3108',
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(saved.hasSecret).toBe(true);
    expect(saved.maskedTokenSuffix).toBe('...3108');
    expect(JSON.stringify(saved)).not.toContain('CANARY-META-SECRET-TOKEN-13108');

    // Direct SELECT on ludy_ads.conversion_destination_secret MUST fail for both ludy_app and ludy_worker.
    await expect(appPool.query('SELECT * FROM ludy_ads.conversion_destination_secret')).rejects.toThrow(/permission denied/i);
    await expect(workerPool.query('SELECT * FROM ludy_ads.conversion_destination_secret')).rejects.toThrow(/permission denied/i);

    // Worker-only secret getter MUST be refused to ludy_app.
    await expect(
      appPool.query('SELECT * FROM ludy_ads.conversion_destination_secret_worker_get($1::uuid, $2::uuid)', [orgA, destId]),
    ).rejects.toThrow(/permission denied/i);

    // Worker can fetch sealed envelope only for matching (orgA, destId), never for Org B.
    const workerHit = await workerPool.query<{ key_id: string; envelope: Buffer }>(
      'SELECT key_id, envelope FROM ludy_ads.conversion_destination_secret_worker_get($1::uuid, $2::uuid)',
      [orgA, destId],
    );
    expect(workerHit.rows).toHaveLength(1);
    const opened = vault.open(
      { keyId: workerHit.rows[0]!.key_id, envelope: workerHit.rows[0]!.envelope },
      { orgId: orgA, provider: 'ads_conversion_destination', externalAccountId: destId },
    );
    expect(opened).toBe('CANARY-META-SECRET-TOKEN-13108');

    const crossOrgHit = await workerPool.query(
      'SELECT key_id FROM ludy_ads.conversion_destination_secret_worker_get($1::uuid, $2::uuid)',
      [orgB, destId],
    );
    expect(crossOrgHit.rows).toHaveLength(0);

    // Org B cannot see Org A's destination via query.
    const orgBDests = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asUser('foreign'), orgId: orgB },
    );
    expect(orgBDests).toEqual([]);

    // Member cannot create or modify destinations.
    await refusal(
      runtime.execute(
        'ads.conversion.destination_save',
        {
          platform: 'tiktok_events',
          label: 'Unauthorized',
          pixelOrDatasetId: 'TT999',
          testMode: true,
          enabled: false,
          triggerSalesOrderPaid: true,
          triggerDealWon: false,
          triggerBookingScheduled: false,
        },
        { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );
  });

  it('enforces VN PDPL consent gate, idempotent dedupe, consent revocation, and PDPL erasure scrubbing', async () => {
    const partyConsented = randomUUID();
    const partyUnconsented = randomUUID();
    const canaryEmail = 'khach.hang.13108@example.com';
    const canaryPhone = '0901234567';
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone)
       VALUES ($1, $2, 'person', 'Consented Customer', $4, $5),
              ($1, $3, 'person', 'No-Consent Customer', 'noconsent@example.com', '0912345678')`,
      [orgA, partyConsented, partyUnconsented, canaryEmail, canaryPhone],
    );
    await sqlAdmin(
      `INSERT INTO ludy_crm.attribution_touch (org_id, id, party_id, touch_role, source_kind, click_id, click_id_kind)
       VALUES ($1, $2, $3, 'last', 'meta_ads', 'fb_click_canary_13108', 'fbclid'),
              ($1, $4, $5, 'last', 'meta_ads', 'fb_click_unconsented_13108', 'fbclid')`,
      [orgA, randomUUID(), partyConsented, randomUUID(), partyUnconsented],
    );

    // 1. Without consent -> skipped_no_consent with ZERO hashes or click_id stored.
    const orderUnconsented = randomUUID();
    const skipRes = await workerRuntime.execute<{ enqueued: number; skippedNoConsent: number }>(
      'ads.conversion.enqueue_from_event',
      {
        sourceType: 'sales_order',
        sourceId: orderUnconsented,
        partyId: partyUnconsented,
        valueAmount: '450000.00',
        currency: 'VND',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(skipRes.enqueued).toBe(0);
    expect(skipRes.skippedNoConsent).toBe(1);

    const skippedRows = await sqlAdmin<{
      status: string;
      email_sha256: string | null;
      phone_sha256: string | null;
      click_id: string | null;
    }>(
      `SELECT status, email_sha256, phone_sha256, click_id FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, orderUnconsented],
    );
    expect(skippedRows.rows).toHaveLength(1);
    expect(skippedRows.rows[0]).toEqual({
      status: 'skipped_no_consent',
      email_sha256: null,
      phone_sha256: null,
      click_id: null,
    });

    // 2. Grant PDPL consent -> enqueues queued event with exact SHA-256 hashes, click_id, and decimal value.
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyConsented, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const orderConsented = randomUUID();
    const first = await workerRuntime.execute<{ enqueued: number; skippedNoConsent: number }>(
      'ads.conversion.enqueue_from_event',
      {
        sourceType: 'sales_order',
        sourceId: orderConsented,
        partyId: partyConsented,
        valueAmount: '1250000.50',
        currency: 'VND',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(first.enqueued).toBe(1);

    // Duplicate enqueue of the exact same (org, destination, source_type, source_id) is idempotently ignored.
    const dup = await workerRuntime.execute<{ enqueued: number; skippedNoConsent: number }>(
      'ads.conversion.enqueue_from_event',
      {
        sourceType: 'sales_order',
        sourceId: orderConsented,
        partyId: partyConsented,
        valueAmount: '1250000.50',
        currency: 'VND',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(dup.enqueued).toBe(0);

    const queuedRows = await sqlAdmin<{
      status: string;
      email_sha256: string | null;
      phone_sha256: string | null;
      click_id: string | null;
      value_amount: string;
    }>(
      `SELECT status, email_sha256, phone_sha256, click_id, value_amount::text FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, orderConsented],
    );
    expect(queuedRows.rows).toHaveLength(1);
    expect(queuedRows.rows[0]?.status).toBe('queued');
    expect(queuedRows.rows[0]?.email_sha256).toBe(hashEmailForCapi(canaryEmail));
    expect(queuedRows.rows[0]?.phone_sha256).toBe(hashPhoneForCapi(canaryPhone, 'meta_capi'));
    expect(queuedRows.rows[0]?.click_id).toBe('fb_click_canary_13108');
    expect(queuedRows.rows[0]?.value_amount).toBe('1250000.5000');

    // 3. Revoking consent as a `member` immediately scrubs BOTH queued and failed rows,
    //    and `ads.conversion.retry` refuses to re-queue a failed row after revocation.
    const failedOrder = randomUUID();
    await workerRuntime.execute(
      'ads.conversion.enqueue_from_event',
      {
        sourceType: 'sales_order',
        sourceId: failedOrder,
        partyId: partyConsented,
        valueAmount: '500000',
        currency: 'VND',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const failedLog = await sqlAdmin<{ id: string; destination_id: string }>(
      `SELECT id, destination_id FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, failedOrder],
    );
    await workerRuntime.execute(
      'ads.conversion.delivery_record',
      {
        eventLogId: failedLog.rows[0]!.id,
        destinationId: failedLog.rows[0]!.destination_id,
        outcome: 'failed',
        transportMode: 'test_event',
        errorCode: 'HTTP_500',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );

    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyConsented, consentStatus: 'revoked', consentSource: 'crm_manual' },
      { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterRevoke = await sqlAdmin<{
      source_id: string;
      status: string;
      email_sha256: string | null;
      phone_sha256: string | null;
      click_id: string | null;
      has_email_hash: boolean;
      has_phone_hash: boolean;
      has_click_id: boolean;
    }>(
      `SELECT source_id, status, email_sha256, phone_sha256, click_id, has_email_hash, has_phone_hash, has_click_id
       FROM ludy_ads.conversion_event_log
       WHERE org_id = $1 AND source_id IN ($2, $3)`,
      [orgA, orderConsented, failedOrder],
    );
    expect(afterRevoke.rows).toHaveLength(2);
    for (const row of afterRevoke.rows) {
      expect(row.status).toBe('skipped_no_consent');
      expect(row.email_sha256).toBeNull();
      expect(row.phone_sha256).toBeNull();
      expect(row.click_id).toBeNull();
      expect(row.has_email_hash).toBe(false);
      expect(row.has_phone_hash).toBe(false);
      expect(row.has_click_id).toBe(false);
    }
    await refusal(
      runtime.execute(
        'ads.conversion.retry',
        { eventLogId: failedLog.rows[0]!.id },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );

    // 4. Re-grant, enqueue a new deal (always Lead with value_amount = 0.0000 so Purchase revenue
    //    is never double-counted with crm.sales_order.paid), then run PDPL erasure.
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyConsented, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const dealId = randomUUID();
    await workerRuntime.execute(
      'ads.conversion.enqueue_from_event',
      {
        sourceType: 'deal',
        sourceId: dealId,
        partyId: partyConsented,
        valueAmount: '900000',
        currency: 'VND',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const dealLogBeforeErase = await sqlAdmin<{ event_name: string; value_amount: string }>(
      `SELECT event_name, value_amount::text FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, dealId],
    );
    expect(dealLogBeforeErase.rows[0]).toEqual({ event_name: 'Lead', value_amount: '0.0000' });
    await runtime.execute(
      'kernel.personal_data.erase',
      { value: canaryEmail },
      { orgId: orgA, actor: asUser('owner', true), idempotencyKey: randomUUID() },
    );

    const consentAfterErase = await sqlAdmin<{ consent_status: string; consent_source: string }>(
      `SELECT consent_status, consent_source FROM ludy_ads.party_conversion_consent WHERE org_id = $1 AND party_id = $2`,
      [orgA, partyConsented],
    );
    expect(consentAfterErase.rows[0]).toEqual({ consent_status: 'revoked', consent_source: 'pdpl_erasure' });

    const touchAfterErase = await sqlAdmin<{ click_id: string | null }>(
      `SELECT click_id FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2`,
      [orgA, partyConsented],
    );
    expect(touchAfterErase.rows.every((r) => r.click_id === null)).toBe(true);

    const dealLogAfterErase = await sqlAdmin<{
      status: string;
      email_sha256: string | null;
      click_id: string | null;
      has_email_hash: boolean;
      has_phone_hash: boolean;
      has_click_id: boolean;
    }>(
      `SELECT status, email_sha256, click_id, has_email_hash, has_phone_hash, has_click_id FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, dealId],
    );
    expect(dealLogAfterErase.rows[0]).toEqual({
      status: 'skipped_no_consent',
      email_sha256: null,
      click_id: null,
      has_email_hash: false,
      has_phone_hash: false,
      has_click_id: false,
    });
  });

  it('enforces platform immutability, live/test safety rules, and ad_account ON DELETE SET NULL (ad_account_id)', async () => {
    const dests = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asUser('owner'), orgId: orgA },
    );
    const metaDest = dests[0]!;

    // Changing platform on an existing destination is refused (prevents Meta token sent to TikTok).
    await refusal(
      runtime.execute(
        'ads.conversion.destination_save',
        {
          destinationId: metaDest.id,
          platform: 'tiktok_events',
          label: metaDest.label,
          pixelOrDatasetId: metaDest.pixelOrDatasetId,
          testMode: true,
          testEventCode: 'TEST13108',
          enabled: true,
          triggerSalesOrderPaid: true,
          triggerDealWon: true,
          triggerBookingScheduled: true,
        },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );

    // Live mode without an access token is refused (never silently falls back to stub).
    await refusal(
      runtime.execute(
        'ads.conversion.destination_save',
        {
          platform: 'tiktok_events',
          label: 'Live No Token',
          pixelOrDatasetId: 'TT_LIVE_NO_TOKEN',
          testMode: false,
          enabled: true,
          triggerSalesOrderPaid: true,
          triggerDealWon: false,
          triggerBookingScheduled: false,
        },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );

    // Google Offline rejects static pasted secrets / live mode until OAuth refresh + developer token is linked.
    const googleErr = await refusal(
      runtime.execute(
        'ads.conversion.destination_save',
        {
          platform: 'google_offline',
          label: 'Google Static Secret',
          pixelOrDatasetId: '1234567890',
          conversionActionId: '987654',
          testMode: false,
          enabled: true,
          triggerSalesOrderPaid: true,
          triggerDealWon: false,
          triggerBookingScheduled: false,
        },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );
    expect(googleErr.code).toBe('GOOGLE_OFFLINE_OAUTH_REQUIRED');

    // Deleting a linked ad_account nulls ONLY ad_account_id and keeps the conversion_destination row intact.
    const channelConnId = randomUUID();
    const adAccountId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'sandbox_ads', 'act_13108_fk', 'Meta Account 13108', $3)`,
      [orgA, channelConnId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, 'sandbox_ads', 'act_13108_fk', 'Meta Account 13108', '2026-01-01', 'VND', 'Asia/Ho_Chi_Minh')`,
      [orgA, adAccountId, channelConnId],
    );
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        destinationId: metaDest.id,
        adAccountId,
        platform: 'meta_capi',
        label: metaDest.label,
        pixelOrDatasetId: metaDest.pixelOrDatasetId,
        testMode: true,
        testEventCode: 'TEST13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await sqlAdmin(`DELETE FROM ludy_ads.ad_account WHERE org_id = $1 AND id = $2`, [orgA, adAccountId]);
    const afterAccountDelete = await sqlAdmin<{ ad_account_id: string | null }>(
      `SELECT ad_account_id FROM ludy_ads.conversion_destination WHERE org_id = $1 AND id = $2`,
      [orgA, metaDest.id],
    );
    expect(afterAccountDelete.rows).toHaveLength(1);
    expect(afterAccountDelete.rows[0]?.ad_account_id).toBeNull();

    // A queued synthetic test_event MUST NOT be delivered or retried once the destination switches to live mode.
    const sentTest = await runtime.execute<{ eventLogId: string; status: string }>(
      'ads.conversion.send_test',
      { destinationId: metaDest.id, valueAmount: '100000', currency: 'VND' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(sentTest.status).toBe('queued');
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        destinationId: metaDest.id,
        platform: 'meta_capi',
        label: metaDest.label,
        pixelOrDatasetId: metaDest.pixelOrDatasetId,
        testMode: false,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    let vendorCalls = 0;
    const deliverOutcome = await runAdsConversionDeliver(
      {
        runtime: workerRuntime,
        workerDb,
        broker: vault,
        egress: {
          resolve: async () => {
            vendorCalls += 1;
            throw new Error('vendor egress must not be called for test_event on live destination');
          },
        },
      },
      { orgId: orgA, eventLogId: sentTest.eventLogId, destinationId: metaDest.id },
    );
    expect(deliverOutcome).toBe('failed');
    expect(vendorCalls).toBe(0);
    const retryOnLiveErr = await refusal(
      runtime.execute(
        'ads.conversion.retry',
        { eventLogId: sentTest.eventLogId },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );
    expect(retryOnLiveErr.code).toBe('TEST_EVENT_REQUIRES_TEST_MODE');

    // Restore testMode = true so subsequent tests start from the expected baseline.
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        destinationId: metaDest.id,
        platform: 'meta_capi',
        label: metaDest.label,
        pixelOrDatasetId: metaDest.pixelOrDatasetId,
        testMode: true,
        testEventCode: 'TEST13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
  });

  it('propagates consent revocation across merged duplicate_of contact clusters and emits crm.sales_order.paid on quote-paid orders', async () => {
    const partyKeeper = randomUUID();
    const partyDup = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, address)
       VALUES ($1, $2, 'person', 'Canonical Contact', 'keeper@example.com', '0900000001', '12 Le Loi, Q1'),
              ($1, $3, 'person', 'Duplicate Contact', 'dup@example.com', '0900000001', '12 Le Loi, Q1')`,
      [orgA, partyKeeper, partyDup],
    );
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyDup, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, partyDup, partyKeeper],
    );

    const dupOrder1 = randomUUID();
    const enq1 = await workerRuntime.execute<{ enqueued: number }>(
      'ads.conversion.enqueue_from_event',
      { sourceType: 'sales_order', sourceId: dupOrder1, partyId: partyDup, valueAmount: '300000', currency: 'VND' },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(enq1.enqueued).toBe(1);

    // Revoking on keeper MUST scrub the duplicate's queued event and block future enqueues on the duplicate.
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyKeeper, consentStatus: 'revoked', consentSource: 'crm_manual' },
      { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const dupRow = await sqlAdmin<{ status: string; email_sha256: string | null }>(
      `SELECT status, email_sha256 FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, dupOrder1],
    );
    expect(dupRow.rows[0]).toEqual({ status: 'skipped_no_consent', email_sha256: null });

    const dupOrder2 = randomUUID();
    const enq2 = await workerRuntime.execute<{ enqueued: number; skippedNoConsent: number }>(
      'ads.conversion.enqueue_from_event',
      { sourceType: 'sales_order', sourceId: dupOrder2, partyId: partyDup, valueAmount: '350000', currency: 'VND' },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(enq2.enqueued).toBe(0);
    expect(enq2.skippedNoConsent).toBe(1);

    // Quote-paid orders MUST emit crm.sales_order.paid both when paid after acceptance and when paid before acceptance.
    await runtime.execute('crm.pipeline.setup', {}, { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() });
    const makeSentQuote = async (title: string) => {
      const deal = await runtime.execute<{ id: string }>(
        'crm.deal.create',
        { partyId: partyKeeper, title, amount: '1100000', expectedClose: '2026-12-31' },
        { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
      );
      const q0 = await runtime.execute<{ id: string; version: number }>(
        'crm.quote.save',
        { dealId: deal.id, currency: 'VND', lines: [] },
        { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
      );
      const q1 = await runtime.execute<{ id: string; version: number }>(
        'crm.quote.save',
        {
          quoteId: q0.id,
          version: q0.version,
          currency: 'VND',
          lines: [{ kind: 'item', description: 'Service pack', unit: 'pack', quantity: '1', unitPrice: '1000000', vatRate: '10%' }],
        },
        { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
      );
      const sent = await runtime.execute<{ quote: { id: string; version: number } }>(
        'crm.quote.send',
        { quoteId: q1.id, version: q1.version, via: 'link' },
        { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
      );
      return sent.quote;
    };

    // Path A: accept quote first, then confirm quote payment -> emits crm.sales_order.paid for linked order.
    const qAfter = await makeSentQuote('Quote Paid After Accept');
    const acceptedA = await runtime.execute<{ orderId: string }>(
      'crm.quote.accept',
      { quoteId: qAfter.id, version: qAfter.version },
      { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'crm.quote.confirm_payment',
      { quoteId: qAfter.id, version: qAfter.version + 1, mode: 'manual' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const paidEventA = await sqlAdmin<{ payload: { order_id: string; value_amount: string } }>(
      `SELECT payload FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'crm.sales_order.paid' AND payload ->> 'order_id' = $2`,
      [orgA, acceptedA.orderId],
    );
    expect(paidEventA.rows).toHaveLength(1);
    expect(paidEventA.rows[0]?.payload.value_amount).toBe('1100000');

    // Path B: confirm quote payment first, then accept quote -> emits crm.sales_order.paid on acceptance.
    const qBefore = await makeSentQuote('Quote Paid Before Accept');
    const paidBefore = await runtime.execute<{ id: string; version: number }>(
      'crm.quote.confirm_payment',
      { quoteId: qBefore.id, version: qBefore.version, mode: 'manual' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const acceptedB = await runtime.execute<{ orderId: string }>(
      'crm.quote.accept',
      { quoteId: paidBefore.id, version: paidBefore.version },
      { actor: asUser('member'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const paidEventB = await sqlAdmin<{ payload: { order_id: string; value_amount: string } }>(
      `SELECT payload FROM ludy_kernel.outbox_event
        WHERE org_id = $1 AND type = 'crm.sales_order.paid' AND payload ->> 'order_id' = $2`,
      [orgA, acceptedB.orderId],
    );
    expect(paidEventB.rows).toHaveLength(1);
    expect(paidEventB.rows[0]?.payload.value_amount).toBe('1100000');
  });

  it('enforces zero-PII MCP health access gates and R2 proposal-only destination action approval', async () => {
    const ownerGrant = await insertGrant(orgA, users.owner, 'company', ['ludy.read', 'ludy.ads.draft']);
    const memberGrant = await insertGrant(orgA, users.member, 'company', ['ludy.read']);
    const personalGrant = await insertGrant(orgA, users.owner, 'member', ['ludy.read']);

    const health = await runtime.query<AdsConversionHealthSummary & { tainted: boolean }>(
      'ads.mcp.conversions_health',
      { days: 30 },
      { actor: ownerGrant, orgId: orgA },
    );
    expect(health.tainted).toBe(true);
    expect(health.totalDestinations).toBe(1);
    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain('CANARY-META-SECRET-TOKEN-13108');
    expect(serialized).not.toContain('khach.hang.13108@example.com');
    expect(serialized).not.toContain('fb_click_canary_13108');

    // Member role or member-bound grant MUST be refused on ads.mcp.conversions_health.
    await refusal(runtime.query('ads.mcp.conversions_health', { days: 30 }, { actor: memberGrant, orgId: orgA }));
    await refusal(runtime.query('ads.mcp.conversions_health', { days: 30 }, { actor: personalGrant, orgId: orgA }));

    // R2 proposal twin pauses destination ONLY after a human approves (and never before).
    const destId = health.destinations[0]!.destinationId;
    const proposed = await runtime.execute<{ proposalId: string; status: string }>(
      'ads.conversion.destination_action_approved',
      { payload: { destinationId: destId, action: 'pause', reason: 'High error rate on Meta Pixel' } },
      { actor: ownerGrant, orgId: orgA },
    );
    expect(proposed.status).toBe('pending');

    const beforeApprove = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(beforeApprove[0]?.enabled).toBe(true);

    // Admin approves (four-eyes against owner who created the MCP grant).
    await runtime.execute(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser('admin', true), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterApprove = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asUser('owner'), orgId: orgA },
    );
    expect(afterApprove[0]?.enabled).toBe(false);
  });

  it('selects platform-matched click IDs with accurate click_touched_at, rejects 404 edits, and erases multi-hop duplicate_of clusters', async () => {
    // 1. Editing a non-existent destinationId with requireExisting=true MUST throw 404 instead of creating a row.
    const missingDestId = randomUUID();
    const missingErr = await refusal(
      runtime.execute(
        'ads.conversion.destination_save',
        {
          destinationId: missingDestId,
          requireExisting: true,
          platform: 'meta_capi',
          label: 'Should Not Upsert',
          pixelOrDatasetId: '123456789012345',
          testMode: true,
          testEventCode: 'TEST404',
          enabled: true,
          triggerSalesOrderPaid: true,
          triggerDealWon: false,
          triggerBookingScheduled: false,
        },
        { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    );
    expect(missingErr.code).toBe('CONVERSION_DESTINATION_NOT_FOUND');
    expect(missingErr.status).toBe(404);
    const missingRow = await sqlAdmin<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_ads.conversion_destination WHERE org_id = $1 AND id = $2`,
      [orgA, missingDestId],
    );
    expect(missingRow.rows[0]?.c).toBe('0');

    // 2. Platform-matched click ID selection + click_touched_at preservation across a later organic touch.
    // Re-enable Meta destination and add Google + TikTok destinations so one order fans out to all 3 platforms.
    const existingDests = await runtime.query<AdsConversionDestinationView[]>(
      'ads.conversion.destinations',
      {},
      { actor: asUser('owner'), orgId: orgA },
    );
    const metaDest = existingDests.find((d) => d.platform === 'meta_capi')!;
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        destinationId: metaDest.id,
        requireExisting: true,
        platform: 'meta_capi',
        label: metaDest.label,
        pixelOrDatasetId: metaDest.pixelOrDatasetId,
        testMode: true,
        testEventCode: 'TEST13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: true,
        triggerBookingScheduled: true,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const googleDest = await runtime.execute<{ id: string }>(
      'ads.conversion.destination_save',
      {
        platform: 'google_offline',
        label: 'Google Offline Match Test',
        pixelOrDatasetId: '1112223339',
        conversionActionId: '445566',
        testMode: true,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const tiktokDest = await runtime.execute<{ id: string }>(
      'ads.conversion.destination_save',
      {
        platform: 'tiktok_events',
        label: 'TikTok Match Test',
        pixelOrDatasetId: 'TTPIXEL998877',
        testMode: true,
        testEventCode: 'TEST_TT_13108',
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const partyMultiClick = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, address)
       VALUES ($1, $2, 'person', 'Multi Click Contact', 'multiclick@example.com', '0900000001', '12 Le Loi, Q1')`,
      [orgA, partyMultiClick],
    );
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyMultiClick, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Touch 1: Meta fbclid (first touch)
    await workerRuntime.execute(
      'crm.attribution.record',
      {
        partyId: partyMultiClick,
        utmSource: 'facebook',
        utmMedium: 'cpc',
        clickId: 'fb_match_13108',
        clickIdKind: 'fbclid',
        sourceKind: 'landing_page',
        touchedAt: '2026-12-20T08:00:00Z',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const t1 = await sqlAdmin<{ click_touched_at: Date | null }>(
      `SELECT click_touched_at FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND touch_role = 'first'`,
      [orgA, partyMultiClick],
    );
    expect(t1.rows[0]?.click_touched_at?.toISOString()).toBe('2026-12-20T08:00:00.000Z');

    // Touch 2: Google gclid (becomes last touch)
    await workerRuntime.execute(
      'crm.attribution.record',
      {
        partyId: partyMultiClick,
        utmSource: 'google',
        utmMedium: 'cpc',
        clickId: 'gclid_match_13108',
        clickIdKind: 'gclid',
        sourceKind: 'landing_page',
        touchedAt: '2026-12-21T09:00:00Z',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const t2 = await sqlAdmin<{ click_touched_at: Date | null }>(
      `SELECT click_touched_at FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND touch_role = 'last'`,
      [orgA, partyMultiClick],
    );
    expect(t2.rows[0]?.click_touched_at?.toISOString()).toBe('2026-12-21T09:00:00.000Z');

    // Touch 3: later organic touch (no click ID) MUST preserve gclid and its click_touched_at on last touch.
    await workerRuntime.execute(
      'crm.attribution.record',
      {
        partyId: partyMultiClick,
        utmSource: 'organic',
        sourceKind: 'web_chat',
        touchedAt: '2026-12-22T10:00:00Z',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterOrganic = await sqlAdmin<{ click_id: string | null; click_touched_at: Date | null }>(
      `SELECT click_id, click_touched_at FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2 AND touch_role = 'last'`,
      [orgA, partyMultiClick],
    );
    expect(afterOrganic.rows[0]?.click_id).toBe('gclid_match_13108');
    expect(afterOrganic.rows[0]?.click_touched_at?.toISOString()).toBe('2026-12-21T09:00:00.000Z');

    const fbCtx = await workerRuntime.query<{
      clickId: string | null;
      clickIdKind: string | null;
      clickTouchedAtIso: string | null;
      clicksByKind: Record<string, { clickId: string; touchedAtIso: string | null }>;
    }>(
      'crm.attribution.conversion_context',
      { sourceType: 'sales_order', sourceId: randomUUID(), partyId: partyMultiClick, clickIdKind: 'fbclid' },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(fbCtx.clickId).toBe('fb_match_13108');
    expect(fbCtx.clickIdKind).toBe('fbclid');
    expect(fbCtx.clickTouchedAtIso).toBe(t1.rows[0]?.click_touched_at?.toISOString());
    expect(fbCtx.clicksByKind.gclid?.clickId).toBe('gclid_match_13108');

    const multiOrderId = randomUUID();
    const fanout = await workerRuntime.execute<{ enqueued: number }>(
      'ads.conversion.enqueue_from_event',
      { sourceType: 'sales_order', sourceId: multiOrderId, partyId: partyMultiClick, valueAmount: '750000', currency: 'VND' },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(fanout.enqueued).toBe(3);

    const fanoutRows = await sqlAdmin<{
      destination_id: string;
      click_id: string | null;
      click_id_kind: string | null;
      has_click_id: boolean;
    }>(
      `SELECT destination_id, click_id, click_id_kind, has_click_id
         FROM ludy_ads.conversion_event_log
        WHERE org_id = $1 AND source_id = $2`,
      [orgA, multiOrderId],
    );
    const byDest = new Map(fanoutRows.rows.map((r) => [r.destination_id, r]));
    expect(byDest.get(metaDest.id)).toEqual({
      destination_id: metaDest.id,
      click_id: 'fb_match_13108',
      click_id_kind: 'fbclid',
      has_click_id: true,
    });
    expect(byDest.get(googleDest.id)).toEqual({
      destination_id: googleDest.id,
      click_id: 'gclid_match_13108',
      click_id_kind: 'gclid',
      has_click_id: true,
    });
    expect(byDest.get(tiktokDest.id)).toEqual({
      destination_id: tiktokDest.id,
      click_id: null,
      click_id_kind: null,
      has_click_id: false,
    });

    // 3. Multi-hop duplicate_of cluster (partyB -> partyA <- partyC, valid under party_duplicate_guard):
    //    erasing partyB by email MUST traverse partyB -> partyA -> partyC (2 hops) and scrub
    //    partyC's attribution click_id/click_touched_at, consent row, and conversion_event_log row.
    const partyA = randomUUID();
    const partyB = randomUUID();
    const partyC = randomUUID();
    const multiHopEmail = 'multihop.erasure.13108@example.com';
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, address)
       VALUES ($1, $2, 'person', 'Hop A', 'hopa@example.com', '0900000001', '12 Le Loi, Q1'),
              ($1, $3, 'person', 'Hop B', $5, '0900000001', '12 Le Loi, Q1'),
              ($1, $4, 'person', 'Hop C', 'hopc@example.com', '0900000001', '12 Le Loi, Q1')`,
      [orgA, partyA, partyB, partyC, multiHopEmail],
    );
    await runtime.execute(
      'ads.conversion.consent_set',
      { partyId: partyC, consentStatus: 'granted', consentSource: 'checkout' },
      { actor: asUser('owner'), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await workerRuntime.execute(
      'crm.attribution.record',
      {
        partyId: partyC,
        utmSource: 'facebook',
        clickId: 'fb_hop_c_13108',
        clickIdKind: 'fbclid',
        sourceKind: 'landing_page',
      },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    const hopOrderId = randomUUID();
    await workerRuntime.execute(
      'ads.conversion.enqueue_from_event',
      { sourceType: 'sales_order', sourceId: hopOrderId, partyId: partyC, valueAmount: '420000', currency: 'VND' },
      { actor: SYSTEM, orgId: orgA, idempotencyKey: randomUUID() },
    );
    // Link partyB -> partyA and partyC -> partyA (sibling cluster across canonical root partyA).
    await sqlAdmin(
      `UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, partyB, partyA],
    );
    await sqlAdmin(
      `UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, partyC, partyA],
    );

    await runtime.execute(
      'kernel.personal_data.erase',
      { value: multiHopEmail },
      { orgId: orgA, actor: asUser('owner', true), idempotencyKey: randomUUID() },
    );

    const hopTouch = await sqlAdmin<{ click_id: string | null; click_touched_at: Date | null }>(
      `SELECT click_id, click_touched_at FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2`,
      [orgA, partyC],
    );
    expect(hopTouch.rows.length).toBeGreaterThanOrEqual(1);
    expect(hopTouch.rows.every((r) => r.click_id === null && r.click_touched_at === null)).toBe(true);

    const hopConsent = await sqlAdmin<{ consent_status: string; consent_source: string }>(
      `SELECT consent_status, consent_source FROM ludy_ads.party_conversion_consent WHERE org_id = $1 AND party_id = $2`,
      [orgA, partyC],
    );
    expect(hopConsent.rows[0]).toEqual({ consent_status: 'revoked', consent_source: 'pdpl_erasure' });

    const hopLogs = await sqlAdmin<{ status: string; email_sha256: string | null; click_id: string | null; has_click_id: boolean }>(
      `SELECT status, email_sha256, click_id, has_click_id FROM ludy_ads.conversion_event_log WHERE org_id = $1 AND source_id = $2`,
      [orgA, hopOrderId],
    );
    expect(hopLogs.rows.length).toBeGreaterThanOrEqual(1);
    for (const r of hopLogs.rows) {
      expect(r).toEqual({ status: 'skipped_no_consent', email_sha256: null, click_id: null, has_click_id: false });
    }
  });

  it('purges all 4 conversion tables in ludy_kernel.org_purge without touching Org B', async () => {
    // Seed a destination in Org B first.
    await runtime.execute(
      'ads.conversion.destination_save',
      {
        platform: 'google_offline',
        label: 'Org B Google Offline',
        pixelOrDatasetId: '9998887776',
        conversionActionId: '112233',
        testMode: true,
        enabled: true,
        triggerSalesOrderPaid: true,
        triggerDealWon: false,
        triggerBookingScheduled: false,
      },
      { actor: asUser('foreign'), orgId: orgB, idempotencyKey: randomUUID() },
    );

    const dayMs = 86_400_000;
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA]);
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA,
          new Date(Date.now() - 36 * dayMs),
          users.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await adminClient.query('COMMIT');
    } finally {
      await adminClient.end();
    }

    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      const purgeRes = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_ads.conversion_destination']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_ads.conversion_destination_secret']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_ads.conversion_event_log']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_ads.party_conversion_consent']).toBeGreaterThanOrEqual(1);
      for (const table of [
        'ludy_ads.conversion_destination',
        'ludy_ads.conversion_event_log',
        'ludy_ads.party_conversion_consent',
      ]) {
        const aCount = await wc.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${table} WHERE org_id = $1`, [orgA]);
        expect(aCount.rows[0]?.c, table).toBe('0');
      }
      // Direct org_purge(30) without kernel.org.purge audit event trips ORG_CLOSE_UNAUDITED on COMMIT; roll back after in-tx proof.
      await wc.query('ROLLBACK');
    } catch (err) {
      await wc.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      wc.release();
    }

    const bCount = await sqlAdmin<{ c: string }>(`SELECT count(*)::text AS c FROM ludy_ads.conversion_destination WHERE org_id = $1`, [orgB]);
    expect(bCount.rows[0]?.c).toBe('1');
  });
});
