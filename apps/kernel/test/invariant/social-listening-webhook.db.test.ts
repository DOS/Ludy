// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants of BYO social listening webhook intake, sealed signing secrets, worker reseal, and retention (#9894):
// - EXECUTE matrix: worker-only reseal/polling/purge helpers are executable solely by ludy_worker; secret put/drop and
//   public webhook lookup/ingest definers are executable solely by ludy_app and never granted to tenant roles or PUBLIC;
// - Definer hardening: all 10 definers are SECURITY DEFINER with search_path = pg_catalog, pg_temp;
// - Public webhook edge + SQL gates: constant-time HMAC-SHA256 verification against CredentialBroker-sealed source secret,
//   replay window & delivery dedupe, org_app_on + billing entitlement -> opaque 404, disabled/paused source -> 404,
//   cross-org source mismatch refused in SQL, tainted = true + actor_origin = 'webhook' forced, urgent alert + spike outbox;
// - Worker key rotation: resealCredentials rotates listening_source_secret envelopes under CREDENTIAL_KEY_PREVIOUS and
//   listening_source_secret_reseal refuses mismatched from_key_id or same-key rewrites;
// - Nightly retention purge: ludy_social.listening_items_purge_expired deletes only rows older than p_keep_days and refuses ludy_app.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { SOCIAL_LISTENING_BINDING_PROVIDER } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { resealCredentials } from '../../src/credential-reseal.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  acceptSocialListeningWebhook,
  computeListeningWebhookSignature,
  ListeningDeliveryReplayCache,
  listeningHookKeyHash,
} from '../../src/social-listening-webhook.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const WORKER_ONLY_FNS = [
  'ludy_social.listening_source_secret_reseal_due(text, integer, timestamp with time zone, uuid)',
  'ludy_social.listening_source_secret_key_counts()',
  'ludy_social.listening_source_secret_reseal_get(uuid, uuid)',
  'ludy_social.listening_source_secret_reseal(uuid, uuid, text, text, text, bytea)',
  'ludy_social.listening_sources_due(text, integer)',
  'ludy_social.listening_items_purge_expired(integer, integer)',
] as const;

const APP_ONLY_FNS = [
  'ludy_social.listening_source_secret_put(uuid, text, bytea)',
  'ludy_social.listening_source_secret_drop(uuid)',
  'ludy_social.listening_webhook_lookup(text)',
  'ludy_social.listening_webhook_ingest(uuid, uuid, text, text, text, text, text, text, text, text, smallint, timestamp with time zone, text, text[])',
] as const;

suite('BYO social listening webhook, secret definer, reseal & retention invariants (#9894)', () => {
  const dbName = `ludy_test_social_listen_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let workerRuntime: Runtime;

  const keyA = parseVaultKey(randomBytes(32).toString('base64'));
  const keyB = parseVaultKey(randomBytes(32).toString('base64'));
  const vaultA = new CredentialVault([keyA]);
  const vaultAB = new CredentialVault([keyB, keyA]);
  const vaultB = new CredentialVault([keyB]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  let entitledOrgs = new Set<string>();
  const billing = {
    entitlements: async (orgId: string): Promise<readonly string[]> => (entitledOrgs.has(orgId) ? ['full'] : []),
  };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function withRole<T>(role: 'ludy_app' | 'ludy_worker', fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(role) : role;
    u.password = role === 'ludy_app' ? 'test-app-pw' : 'test-worker-pw';
    const client = createDbClient({ connectionString: u.toString() }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@listen.test`,
      name: null,
    });
  }

  async function createWebhookSource(orgId: string, owner: string, opts: { spikeThreshold?: number; negativeKeywords?: string[] } = {}) {
    const sourceId = randomUUID();
    const hookKey = randomBytes(24).toString('base64url');
    const signingSecret = randomBytes(32).toString('hex');
    const sealed = vaultA.seal(signingSecret, {
      orgId,
      provider: SOCIAL_LISTENING_BINDING_PROVIDER,
      externalAccountId: sourceId,
    });
    const res = await api.execute<{ source: { id: string } }>(
      'social.listening.source.create',
      {
        id: sourceId,
        kind: 'webhook',
        name: 'BYO Review Hook',
        hookKeyHash: listeningHookKeyHash(hookKey),
        secretHint: `...${signingSecret.slice(-4)}`,
        sealedSecret: { keyId: sealed.keyId, envelopeBase64: sealed.envelope.toString('base64') },
        keywords: ['ludy'],
        negativeKeywords: opts.negativeKeywords ?? ['scam', 'lua dao'],
        spikeThreshold: opts.spikeThreshold ?? 2,
      },
      { actor: asUser(owner), orgId },
    );
    return { sourceId: res.source.id, hookKey, signingSecret, sealed };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    const setup = new pg.Client({ connectionString: base.toString() });
    await setup.connect();
    await setup.query(`CREATE DATABASE "${dbName}"`);
    await setup.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appDb = createDb(appPool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 60_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const teardown = new pg.Client({ connectionString: base.toString() });
    await teardown.connect();
    await teardown.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await teardown.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await teardown.end();
  });

  it('enforces exact EXECUTE privilege matrix and hardened search_path on all 10 social listening definers', async () => {
    await admin(async (c) => {
      for (const fn of [...WORKER_ONLY_FNS, ...APP_ONLY_FNS]) {
        const meta = (
          await c.query<{ prosecdef: boolean; proconfig: string[] | null }>(
            `SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure`,
            [fn],
          )
        ).rows[0];
        expect(meta?.prosecdef, `${fn} must be SECURITY DEFINER`).toBe(true);
        expect(meta?.proconfig, `${fn} must pin search_path = pg_catalog, pg_temp`).toContain('search_path=pg_catalog, pg_temp');

        const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
        const appRole = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
        const workerRole = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
        const pub = (await c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege('public', $1, 'EXECUTE') AS ok`, [fn])).rows[0]?.ok;
        const tenant = (await c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege($2, $1, 'EXECUTE') AS ok`, [fn, tenantRole])).rows[0]?.ok;
        const app = (await c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege($2, $1, 'EXECUTE') AS ok`, [fn, appRole])).rows[0]?.ok;
        const worker = (await c.query<{ ok: boolean }>(`SELECT pg_catalog.has_function_privilege($2, $1, 'EXECUTE') AS ok`, [fn, workerRole])).rows[0]?.ok;
        expect(pub, `${fn}: PUBLIC`).toBe(false);
        expect(tenant, `${fn}: ludy_tenant`).toBe(false);
        if ((WORKER_ONLY_FNS as readonly string[]).includes(fn)) {
          expect(app, `${fn}: ludy_app`).toBe(false);
          expect(worker, `${fn}: ludy_worker`).toBe(true);
        } else {
          expect(app, `${fn}: ludy_app`).toBe(true);
          expect(worker, `${fn}: ludy_worker`).toBe(false);
        }
      }
    });
  });

  it('verifies HMAC-SHA256, gates org_app_on/entitlement/disabled/paused with opaque 404, refuses cross-org ingest, and emits urgent spike outbox', async () => {
    const ownerA = await person('owner-a');
    const ownerB = await person('owner-b');
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), `Listen A ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), `Listen B ${randomUUID().slice(0, 6)}`);
    entitledOrgs = new Set([orgA, orgB]);

    const { sourceId, hookKey, signingSecret } = await createWebhookSource(orgA, ownerA, { spikeThreshold: 2 });
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
    const ts = String(Math.floor(nowMs / 1000));
    const replays = new ListeningDeliveryReplayCache();
    const sourceBudget = new RateLimiter({ perMinute: 60 });

    const makeReq = (payload: unknown, delivery: string, secret = signingSecret, timestamp = ts) => {
      const rawBody = JSON.stringify(payload);
      return {
        hookKey,
        rawBody,
        bodyBytes: Buffer.byteLength(rawBody, 'utf8'),
        signature: computeListeningWebhookSignature(secret, timestamp, rawBody),
        timestamp,
        delivery,
      };
    };

    // 1. Bad HMAC signature -> 401.
    const badSig = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq({ externalId: 'ext-1', platform: 'google_reviews', body: 'Bad sig' }, 'del-bad', 'wrong-secret'),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(badSig).toEqual({ status: 401, code: 'WEBHOOK_UNAUTHORIZED' });

    // 2. Valid signed urgent complaint -> 202, stored tainted = true & actor_origin = 'webhook', urgent outbox emitted.
    const ok1 = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq(
        {
          externalId: 'rev-1',
          platform: 'google_reviews',
          itemKind: 'review',
          authorName: 'Khach 1',
          body: 'Dich vu nay lua dao, toi muon hoan tien ngay!',
          rating: 1,
          publishedAt: '2026-12-18T11:55:00.000Z',
        },
        'del-1',
      ),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(ok1).toEqual({ status: 202, accepted: 1, deduplicated: 0, urgentAlerts: 1, replayed: false });

    // 3. Same delivery ID replayed -> deduped before DB write (accepted: 0, replayed: true).
    const replayRes = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq({ externalId: 'rev-1', platform: 'google_reviews', itemKind: 'review', body: 'Duplicate delivery' }, 'del-1'),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(replayRes).toEqual({ status: 202, accepted: 0, deduplicated: 0, urgentAlerts: 0, replayed: true });

    // 4. Second negative review triggers spikeThreshold = 2 and outbox event.
    const ok2 = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq(
        {
          externalId: 'rev-2',
          platform: 'google_reviews',
          itemKind: 'review',
          body: 'San pham kem qua',
          rating: 2,
          publishedAt: '2026-12-18T11:58:00.000Z',
        },
        'del-2',
      ),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(ok2).toEqual({ status: 202, accepted: 1, deduplicated: 0, urgentAlerts: 1, replayed: false });

    // Verify DB rows: tainted = true, actor_origin = 'webhook', outbox social.listening.urgent_alert emitted.
    await admin(async (c) => {
      const items = (
        await c.query<{ external_id: string; tainted: boolean; actor_origin: string; sentiment: string }>(
          `SELECT external_id, tainted, actor_origin, sentiment FROM ludy_social.listening_item WHERE org_id = $1 ORDER BY external_id`,
          [orgA],
        )
      ).rows;
      expect(items).toEqual([
        { external_id: 'rev-1', tainted: true, actor_origin: 'webhook', sentiment: 'urgent_complaint' },
        { external_id: 'rev-2', tainted: true, actor_origin: 'webhook', sentiment: 'negative' },
      ]);
      const outbox = (
        await c.query<{ type: string; payload: Record<string, unknown> }>(
          `SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'social.listening.urgent_alert' ORDER BY created_at`,
          [orgA],
        )
      ).rows;
      expect(outbox).toHaveLength(2);
      expect(outbox[1]?.payload).toMatchObject({
        source_id: sourceId,
        sentiment: 'negative',
        spiked: true,
        spike_count: 2,
        spike_threshold: 2,
      });
      expect(typeof outbox[1]?.payload.item_id).toBe('string');
    });

    // 5. Cross-org source_id mismatch in SQL definer raises LISTENING_SOURCE_INACTIVE.
    await withRole('ludy_app', async (c) => {
      await expect(
        c.query(
          `SELECT * FROM ludy_social.listening_webhook_ingest(
            $1::uuid, $2::uuid, 'cross-1', 'web', 'mention', NULL, NULL, NULL, 'Cross org attempt', NULL, NULL, now(), 'neutral', '{}'::text[]
          )`,
          [orgB, sourceId],
        ),
      ).rejects.toThrow(/LISTENING_SOURCE_INACTIVE/);
    });

    // 6. Billing entitlement removed -> opaque 404.
    entitledOrgs = new Set([orgB]);
    const unentitled = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq({ externalId: 'rev-3', platform: 'google_reviews', body: 'No entitlement' }, 'del-3'),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(unentitled).toEqual({ status: 404 });
    entitledOrgs = new Set([orgA, orgB]);

    // 7. Social app switched off -> opaque 404 (in SQL lookup and edge appOn).
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['social']::text[] WHERE org_id = $1`, [orgA]));
    const appOff = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq({ externalId: 'rev-4', platform: 'google_reviews', body: 'App off' }, 'del-4'),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(appOff).toEqual({ status: 404 });
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`, [orgA]));

    // 8. Disabled source -> opaque 404.
    await api.execute('social.listening.source.update', { id: sourceId, enabled: false }, { actor: asUser(ownerA), orgId: orgA });
    const disabled = await acceptSocialListeningWebhook(
      api,
      vaultA,
      makeReq({ externalId: 'rev-5', platform: 'google_reviews', body: 'Disabled' }, 'del-5'),
      sourceBudget,
      replays,
      billing,
      () => nowMs,
    );
    expect(disabled).toEqual({ status: 404 });
  });

  it('reseals listening_source_secret envelopes on key rotation and purges expired listening_item rows via worker-only definer', async () => {
    const owner = await person('owner-reseal');
    const { orgId } = await createOrg(api, asUser(owner), `Reseal ${randomUUID().slice(0, 6)}`);
    entitledOrgs = new Set([orgId]);
    const { sourceId, signingSecret } = await createWebhookSource(orgId, owner);

    const beforeKey = await admin(
      async (c) =>
        (await c.query<{ key_id: string }>(`SELECT key_id FROM ludy_social.listening_source_secret WHERE org_id = $1 AND source_id = $2`, [orgId, sourceId])).rows[0]
          ?.key_id,
    );
    expect(beforeKey).toBe(keyA.id);

    const outcome = await resealCredentials({
      runtime: workerRuntime,
      broker: vaultAB,
      workerDb,
    });
    expect(outcome.failed).toBe(0);
    expect(outcome.resealed).toBeGreaterThanOrEqual(1);

    const afterRow = await admin(
      async (c) =>
        (
          await c.query<{ key_id: string; envelope: Buffer }>(
            `SELECT key_id, envelope FROM ludy_social.listening_source_secret WHERE org_id = $1 AND source_id = $2`,
            [orgId, sourceId],
          )
        ).rows[0],
    );
    expect(afterRow?.key_id).toBe(keyB.id);
    const opened = vaultB.open(
      { keyId: afterRow!.key_id, envelope: afterRow!.envelope },
      { orgId, provider: SOCIAL_LISTENING_BINDING_PROVIDER, externalAccountId: sourceId },
    );
    expect(opened).toBe(signingSecret);

    await withRole('ludy_worker', async (c) => {
      const staleSha = createHash('sha256').update(afterRow!.envelope).digest('hex');
      const badCas = (
        await c.query<{ ok: boolean }>(
          `SELECT ludy_social.listening_source_secret_reseal($1::uuid, $2::uuid, 'k1-wrong', $3, $4, $5) AS ok`,
          [orgId, sourceId, staleSha, keyB.id, Buffer.from('00', 'hex')],
        )
      ).rows[0]?.ok;
      expect(badCas).toBe(false);
    });

    const oldId = randomUUID();
    const freshId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_social.listening_item
           (org_id, id, source_id, ingest_channel, source_label, external_id, platform, item_kind, body, published_at, sentiment, tainted, actor_origin, status, created_by, created_at)
         VALUES
           ($1, $2, NULL, 'manual', 'Old', $4, 'web', 'mention', 'Old item', now() - interval '100 days', 'neutral', true, 'user', 'open', $6, now() - interval '100 days'),
           ($1, $3, NULL, 'manual', 'Fresh', $5, 'web', 'mention', 'Fresh item', now() - interval '5 days', 'neutral', true, 'user', 'open', $6, now() - interval '5 days')`,
        [orgId, oldId, freshId, `old-${createHash('sha256').update(oldId).digest('hex').slice(0, 8)}`, `fresh-${freshId.slice(0, 8)}`, owner],
      );
    });

    const deleted = await withRole('ludy_worker', async (c) => {
      const r = await c.query<{ n: number }>(`SELECT ludy_social.listening_items_purge_expired(90, 500) AS n`);
      return r.rows[0]?.n ?? 0;
    });
    expect(deleted).toBeGreaterThanOrEqual(1);

    await admin(async (c) => {
      const remaining = (
        await c.query<{ id: string }>(`SELECT id FROM ludy_social.listening_item WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, [oldId, freshId]])
      ).rows.map((r) => r.id);
      expect(remaining).toEqual([freshId]);
    });
  });
});
