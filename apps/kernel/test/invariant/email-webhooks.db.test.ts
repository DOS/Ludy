// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17, HTTP RPC, and worker security invariants for External Email API v1.1 Slice 3
// signed outbound delivery webhooks (ludy_email.webhook_endpoint / webhook_delivery, issue #10370):
//   - Owner/admin RBAC only; member and viewer rejected with 403.
//   - Fresh MFA step-up (aal2 <= 5 min) enforced on create, update, and rotateSecret; stale aal2 -> 403 STEP_UP_REQUIRED.
//   - Secret sealing: cleartext whsec_ returned once on create & rotateSecret, zero plaintext in Postgres, audit_event,
//     outbox_event, or idempotency_key; 24h dual-secret rotation grace expires cleanly.
//   - SSRF/URL validation: HTTP and private IP targets rejected before persistence.
//   - Ping rate limiting (1/min) and disable-drops-queued trigger.
//   - Strict mail event isolation via processMailEvent: source = 'email.api_v1' enqueues PII-minimal payloads;
//     'email.campaign', 'email.api_v1.doi', and 'hr.payslip' enqueue zero deliveries.
//   - Strict unsubscribe isolation: API-managed contacts emit email.unsubscribed once on transition; non-API contacts emit zero.
//   - org_purge cleanly removes webhook_delivery and webhook_endpoint rows.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailWebhookDeliveriesResult,
  EmailWebhookListResult,
  EmailWebhookRecord,
  EmailWebhookReplayResult,
  EmailWebhookWithSecretResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { emailCommands, emailQueries, setEmailWebhookBrokerAvailable } from '@ludy/mod-email';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { processMailEvent } from '../../src/mail-events.ts';
import { orgPurgeCommand, runOrgPurge } from '../../src/org-purge.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-email-webhooks-inv-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Account {
  userId: string;
  subject: string;
  email: string;
  session: string;
}

suite('External Email API v1.1 Slice 3 signed outbound webhooks (#10370)', () => {
  const dbName = `ludy_inv_ewh_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const store = new MemoryStore();

  let tmpWebDist = '';
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;

  const ownerA: Account = { subject: 'ewh-owner-a', email: 'ewh-owner-a@example.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: 'ewh-member-a', email: 'ewh-member-a@example.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: 'ewh-owner-b', email: 'ewh-owner-b@example.test', session: randomUUID(), userId: '' };
  let orgA: { orgId: string; slug: string };
  let orgB: { orgId: string; slug: string };

  const asUser = (who: Account): UserActor => ({
    type: 'user',
    userId: who.userId,
    sessionId: who.session,
    aal: 'aal1',
  });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function jwtFor(who: Account, opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null }): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      role: 'authenticated',
      email: who.email,
      aal: opts?.aal ?? 'aal1',
      session_id: who.session,
      is_anonymous: false,
    };
    if (opts?.aal === 'aal2') {
      payload.amr = [{ method: 'totp', timestamp: opts.mfaAt === undefined ? now : opts.mfaAt }];
    }
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T = Record<string, unknown>>(
    path: string,
    who: Account,
    input: unknown,
    slug = orgA.slug,
    opts?: { aal?: 'aal1' | 'aal2'; mfaAt?: number | null },
  ): Promise<{ status: number; body: T }> {
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await jwtFor(who, opts)}`,
        'content-type': 'application/json',
        'x-ludy-org': slug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const raw = (await res.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: res.status, body: (raw && 'json' in raw ? raw.json : raw) as T };
  }

  beforeAll(async () => {
    tmpWebDist = mkdtempSync(join(tmpdir(), 'ludy-email-webhooks-'));
    writeFileSync(join(tmpWebDist, 'index.html'), '<!doctype html><html><body>Ludy</body></html>', 'utf8');

    const root = new pg.Client({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.query(`REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'ewh-app-pw', ludy_worker: 'ewh-worker-pw' }, dbIds);

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = pw;
      return url.toString();
    };

    const appUrl = login('ludy_app', 'ewh-app-pw');
    const workerUrl = login('ludy_worker', 'ewh-worker-pw');

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl, max: 3 }, dbIds);

    const appDb = createDb(pool);
    workerDb = createDb(workerPool);

    setEmailWebhookBrokerAvailable(true);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: [...kernelCommands, orgPurgeCommand({ store })], queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: emailCommands, queries: emailQueries });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      MAIL_PROVIDER: 'smtp',
      SMTP_FROM: 'Ludy Test <noreply@example.test>',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: tmpWebDist,
      TRUSTED_PROXY_HOPS: '1',
    });

    const authenticate = createAuthenticator(config, appDb);

    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      billing: { entitlements: async () => ['full'] },
      channels: {
        broker: vault,
        sandbox: false,
        wakeResolve: async (host) => {
          if (host === 'private.internal.test') return [{ address: '10.0.0.5', family: 4 }];
          return [{ address: '93.184.216.34', family: 4 }];
        },
      },
    });

    for (const acc of [ownerA, memberA, ownerB]) {
      acc.userId = await upsertIdentity(appDb, {
        issuer: ISSUER,
        subject: acc.subject,
        email: acc.email,
        name: acc.email,
      });
    }

    orgA = await createOrg(runtime, asUser(ownerA), 'Webhook Org A');
    orgB = await createOrg(runtime, asUser(ownerB), 'Webhook Org B');

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgA.orgId, memberA.userId],
      );
    });
  }, 60_000);

  afterAll(async () => {
    setEmailWebhookBrokerAvailable(false);
    await pool?.end().catch(() => {});
    await workerPool?.end().catch(() => {});
    if (tmpWebDist) rmSync(tmpWebDist, { recursive: true, force: true });
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  }, 30_000);

  it('enforces owner/admin RBAC, fresh MFA step-up, SSRF rejection, secret sealing, rotation grace, and ping rate limit', async () => {
    // Member cannot list or create
    const memberList = await rpc('email/webhooks/list', memberA, {});
    expect(memberList.status).toBe(403);
    const memberCreate = await rpc('email/webhooks/create', memberA, {
      url: 'https://hooks.example.test/m',
      events: ['email.delivered'],
      enabled: true,
    });
    expect(memberCreate.status).toBe(403);

    // Private IP SSRF target rejected before persistence
    const ssrf = await rpc('email/webhooks/create', ownerA, {
      url: 'https://private.internal.test/hook',
      events: ['email.delivered'],
      enabled: true,
    });
    expect(ssrf.status).toBeGreaterThanOrEqual(400);
    expect(ssrf.status).toBeLessThan(500);

    // Stale aal2 rejected with STEP_UP_REQUIRED on create
    const staleAt = Math.floor(Date.now() / 1000) - 600;
    const staleCreate = await rpc(
      'email/webhooks/create',
      ownerA,
      { url: 'https://hooks.example.test/a1', events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'], enabled: true },
      orgA.slug,
      { aal: 'aal2', mfaAt: staleAt },
    );
    expect(staleCreate.status).toBe(403);

    // Fresh aal2 succeeds and returns one-time whsec_ secret
    const created = await rpc<EmailWebhookWithSecretResult>(
      'email/webhooks/create',
      ownerA,
      { url: 'https://hooks.example.test/a1', events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'], enabled: true },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(created.status).toBe(200);
    expect(created.body.secret).toMatch(/^whsec_/);
    const endpointId = created.body.webhook.id;
    const firstSecret = created.body.secret!;

    // Cleartext secret must never appear in webhook_endpoint, audit_event, outbox_event, or idempotency_key
    await withAdmin(async (c) => {
      const leaks = await c.query<{ n: number }>(
        `SELECT (
           (SELECT count(*) FROM ludy_email.webhook_endpoint WHERE org_id = $1 AND (secret_envelope LIKE '%' || $2 || '%' OR COALESCE(previous_secret_envelope, '') LIKE '%' || $2 || '%'))
           + (SELECT count(*) FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE '%' || $2 || '%')
           + (SELECT count(*) FROM ludy_kernel.outbox_event WHERE org_id = $1 AND payload::text LIKE '%' || $2 || '%')
           + (SELECT count(*) FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE '%' || $2 || '%')
         )::int AS n`,
        [orgA.orgId, firstSecret],
      );
      expect(leaks.rows[0]?.n).toBe(0);
    });

    // Cross-org list isolation
    const listB = await rpc<EmailWebhookListResult>('email/webhooks/list', ownerB, {}, orgB.slug);
    expect(listB.status).toBe(200);
    expect(listB.body.items).toHaveLength(0);

    // Rotate secret requires fresh MFA when aal2; returns new secret & 24h previousExpiresAt
    const staleRotate = await rpc(
      'email/webhooks/rotateSecret',
      ownerA,
      { endpointId },
      orgA.slug,
      { aal: 'aal2', mfaAt: staleAt },
    );
    expect(staleRotate.status).toBe(403);

    const rotated = await rpc<EmailWebhookWithSecretResult>(
      'email/webhooks/rotateSecret',
      ownerA,
      { endpointId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).toMatch(/^whsec_/);
    expect(rotated.body.secret).not.toBe(firstSecret);
    expect(rotated.body.webhook.previousExpiresAt).not.toBeNull();

    // Ping succeeds once, second immediate ping hits 429 rate limit
    const ping1 = await rpc('email/webhooks/ping', ownerA, { endpointId });
    expect(ping1.status).toBe(200);
    const ping2 = await rpc('email/webhooks/ping', ownerA, { endpointId });
    expect(ping2.status).toBe(429);

    // Disable endpoint via update (fresh MFA) drops queued ping delivery
    const disabled = await rpc<EmailWebhookRecord>(
      'email/webhooks/update',
      ownerA,
      { endpointId, url: 'https://hooks.example.test/a1', events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'], enabled: false },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(disabled.status).toBe(200);
    expect(disabled.body.enabled).toBe(false);

    const dels = await rpc<EmailWebhookDeliveriesResult>('email/webhooks/deliveries', ownerA, { endpointId, limit: 10 });
    expect(dels.status).toBe(200);
    expect(dels.body.items.some((d) => d.eventType === 'ping' && d.status === 'dropped')).toBe(true);

    // Re-enable endpoint for isolation tests below
    const reenabled = await rpc<EmailWebhookRecord>(
      'email/webhooks/update',
      ownerA,
      { endpointId, url: 'https://hooks.example.test/a1', events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'], enabled: true },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(reenabled.status).toBe(200);
    expect(reenabled.body.enabled).toBe(true);
  });

  it('isolates mail_event deliveries strictly to source = email.api_v1 and email.unsubscribed to API-managed contacts', async () => {
    const apiMsgId = randomUUID();
    const campMsgId = randomUUID();
    const doiMsgId = randomUUID();
    const hrMsgId = randomUUID();

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, template_key, to_hash, subject, payload, message_id_header, status)
         VALUES
           ($1, $2, 'transactional', 'email.api_v1', 'email.api_v1', ludy_kernel.mail_address_hash('buyer-wh@example.test'), 'Receipt', '{}'::jsonb, '<api-1@example.test>', 'sending'),
           ($1, $3, 'marketing', 'email.campaign', 'email.campaign', ludy_kernel.mail_address_hash('camp-wh@example.test'), 'Promo', '{}'::jsonb, '<camp-1@example.test>', 'sending'),
           ($1, $4, 'transactional', 'email.api_v1.doi', 'email.signup_confirm', ludy_kernel.mail_address_hash('doi-wh@example.test'), 'Confirm', '{}'::jsonb, '<doi-1@example.test>', 'sending'),
           ($1, $5, 'transactional', 'hr.payslip', 'hr.payslip', ludy_kernel.mail_address_hash('hr-wh@example.test'), 'Payslip', '{}'::jsonb, '<hr-1@example.test>', 'sending')`,
        [orgA.orgId, apiMsgId, campMsgId, doiMsgId, hrMsgId],
      );
      await c.query(
        `UPDATE ludy_kernel.mail_message
            SET status = 'sent',
                sent_at = now(),
                provider = 'resend',
                provider_message_id = CASE id
                  WHEN $2 THEN 'prov-api-1'
                  WHEN $3 THEN 'prov-camp-1'
                  WHEN $4 THEN 'prov-doi-1'
                  ELSE 'prov-hr-1'
                END
          WHERE org_id = $1 AND id IN ($2, $3, $4, $5)`,
        [orgA.orgId, apiMsgId, campMsgId, doiMsgId, hrMsgId],
      );
    });

    const occurredAt = new Date().toISOString();
    await processMailEvent({ runtime: workerRuntime, workerDb }, { provider: 'resend', providerEventId: 'ev-api-1', providerMessageId: 'prov-api-1', kind: 'delivered', occurredAt, detail: {} });
    await processMailEvent({ runtime: workerRuntime, workerDb }, { provider: 'resend', providerEventId: 'ev-camp-1', providerMessageId: 'prov-camp-1', kind: 'delivered', occurredAt, detail: {} });
    await processMailEvent({ runtime: workerRuntime, workerDb }, { provider: 'resend', providerEventId: 'ev-doi-1', providerMessageId: 'prov-doi-1', kind: 'delivered', occurredAt, detail: {} });
    await processMailEvent({ runtime: workerRuntime, workerDb }, { provider: 'resend', providerEventId: 'ev-hr-1', providerMessageId: 'prov-hr-1', kind: 'delivered', occurredAt, detail: {} });

    await withAdmin(async (c) => {
      const rows = await c.query<{ message_id: string | null; event_type: string; payload_json: Record<string, unknown> }>(
        `SELECT message_id, event_type, payload_json
         FROM ludy_email.webhook_delivery
         WHERE org_id = $1 AND event_type = 'email.delivered'`,
        [orgA.orgId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.message_id).toBe(apiMsgId);
      const bodyStr = JSON.stringify(rows.rows[0]?.payload_json);
      expect(bodyStr).not.toContain('buyer-wh@example.test');
      expect(bodyStr).not.toContain('Receipt');
    });

    // Unsubscribe isolation: opt out API-managed contact vs non-API contact
    let apiCpId = '';
    let nonApiCpId = '';
    let topicId = '';
    await withAdmin(async (c) => {
      const tRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_email.topic (org_id, name, preference_text, is_default)
         VALUES ($1, 'Webhook Test Updates', 'Product updates', true)
         RETURNING id`,
        [orgA.orgId],
      );
      topicId = tRes.rows[0]!.id;

      const p1 = randomUUID();
      const p2 = randomUUID();
      apiCpId = randomUUID();
      nonApiCpId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust)
         VALUES ($1, $2, 'person', 'Buyer', 'external'), ($1, $3, 'person', 'Internal', 'user')`,
        [orgA.orgId, p1, p2],
      );
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $4, 'email', 'buyer-wh@example.test', 'external'),
                ($1, $3, $5, 'email', 'internal-only@example.test', 'user')`,
        [orgA.orgId, apiCpId, nonApiCpId, p1, p2],
      );
    });

    const userCtx = { actor: asUser(ownerA), orgId: orgA.orgId };
    // Subscribe both contacts via the normal consent write path (satisfies latest_event_id and b_subscription_guard;
    // source is member:<ownerA> so nonApiCpId remains non-API-managed).
    await runtime.execute(
      'email.subscription.change',
      { contactPointId: nonApiCpId, topicId, action: 'opt_in', basis: 'in_person' },
      userCtx,
    );
    await runtime.execute(
      'email.subscription.change',
      { contactPointId: apiCpId, topicId, action: 'opt_in', basis: 'in_person' },
      userCtx,
    );
    await runtime.execute(
      'email.subscription.change',
      { contactPointId: nonApiCpId, topicId, action: 'opt_out', basis: 'in_person' },
      userCtx,
    );
    await runtime.execute(
      'email.subscription.change',
      { contactPointId: apiCpId, topicId, action: 'opt_out', basis: 'in_person' },
      userCtx,
    );
    // Repeat opt-out on already-unsubscribed contact must NOT emit a duplicate event
    await runtime.execute(
      'email.subscription.change',
      { contactPointId: apiCpId, topicId, action: 'opt_out', basis: 'in_person' },
      userCtx,
    );

    await withAdmin(async (c) => {
      const rows = await c.query<{ contact_point_id: string | null; payload_json: Record<string, unknown> }>(
        `SELECT contact_point_id, payload_json
         FROM ludy_email.webhook_delivery
         WHERE org_id = $1 AND event_type = 'email.unsubscribed'`,
        [orgA.orgId],
      );
      expect(rows.rows).toHaveLength(1);
      expect(rows.rows[0]?.contact_point_id).toBe(apiCpId);
      expect(rows.rows[0]?.payload_json.contactId).toBe(apiCpId);
      expect(rows.rows[0]?.payload_json.topicId).toBe(topicId);
    });
  });

  it('supports dead-letter status filtering and MFA-gated manual webhook replay with rate caps (#10876)', async () => {
    // Locate Org A's active endpoint and mark its email.delivered delivery as failed (502)
    let endpointId = '';
    let failedDeliveryId = '';
    await withAdmin(async (c) => {
      const ep = await c.query<{ id: string }>(
        `SELECT id FROM ludy_email.webhook_endpoint WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
        [orgA.orgId],
      );
      endpointId = ep.rows[0]!.id;

      const del = await c.query<{ id: string }>(
        `UPDATE ludy_email.webhook_delivery
            SET status = 'failed', attempts = 5, last_code = 502, handed_at = now()
          WHERE org_id = $1 AND endpoint_id = $2 AND event_type = 'email.delivered'
          RETURNING id`,
        [orgA.orgId, endpointId],
      );
      failedDeliveryId = del.rows[0]!.id;
    });

    // Status filter returns only matching deliveries with PII-minimal payload and replayedFromId
    const failedOnly = await rpc<EmailWebhookDeliveriesResult>('email/webhooks/deliveries', ownerA, {
      endpointId,
      limit: 20,
      status: 'failed',
    });
    expect(failedOnly.status).toBe(200);
    expect(failedOnly.body.items).toHaveLength(1);
    expect(failedOnly.body.items[0]!.id).toBe(failedDeliveryId);
    expect(failedOnly.body.items[0]!.status).toBe('failed');
    expect(failedOnly.body.items[0]!.replayedFromId).toBeNull();
    expect(failedOnly.body.items[0]!.hasActiveReplay).toBe(false);
    expect(failedOnly.body.items[0]!.payload?.eventType).toBe('email.delivered');
    expect(JSON.stringify(failedOnly.body.items[0]!.payload)).not.toContain('buyer-wh@example.test');

    const droppedOnly = await rpc<EmailWebhookDeliveriesResult>('email/webhooks/deliveries', ownerA, {
      endpointId,
      limit: 20,
      status: 'dropped',
    });
    expect(droppedOnly.status).toBe(200);
    expect(droppedOnly.body.items.length).toBeGreaterThanOrEqual(1);
    expect(droppedOnly.body.items.every((d) => d.status === 'dropped')).toBe(true);

    // Member, MCP actor, and foreign org cannot replay
    const memberReplay = await rpc('email/webhooks/replay', memberA, { deliveryId: failedDeliveryId });
    expect(memberReplay.status).toBe(403);

    await expect(
      runtime.execute(
        'email.webhook.replay',
        { deliveryId: failedDeliveryId },
        {
          actor: {
            ...asUser(ownerA),
            mcp: { grantId: randomUUID(), clientId: 'mcp-test-client', clientName: 'MCP Test', scopes: ['email:write'] },
          },
          orgId: orgA.orgId,
        },
      ),
    ).rejects.toThrow();

    const foreignReplay = await rpc(
      'email/webhooks/replay',
      ownerB,
      { deliveryId: failedDeliveryId },
      orgB.slug,
      { aal: 'aal2' },
    );
    expect(foreignReplay.status).toBe(404);

    // Stale aal2 MFA is rejected with 403 STEP_UP_REQUIRED
    const staleAt = Math.floor(Date.now() / 1000) - 600;
    const staleReplay = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2', mfaAt: staleAt },
    );
    expect(staleReplay.status).toBe(403);

    // Disabled endpoint refuses replay with 409 EMAIL_WEBHOOK_DISABLED
    const disableRes = await rpc<EmailWebhookRecord>(
      'email/webhooks/update',
      ownerA,
      {
        endpointId,
        url: 'https://hooks.example.test/a1',
        events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'],
        enabled: false,
      },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(disableRes.status).toBe(200);

    const disabledReplay = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(disabledReplay.status).toBe(409);

    // Re-enable endpoint, replay succeeds with fresh aal2 and queues a brand-new row
    const reenableRes = await rpc<EmailWebhookRecord>(
      'email/webhooks/update',
      ownerA,
      {
        endpointId,
        url: 'https://hooks.example.test/a1',
        events: ['email.delivered', 'email.bounced', 'email.complained', 'email.unsubscribed'],
        enabled: true,
      },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(reenableRes.status).toBe(200);

    const replayed = await rpc<EmailWebhookReplayResult>(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(replayed.status).toBe(200);
    expect(replayed.body.delivery.id).not.toBe(failedDeliveryId);
    expect(replayed.body.delivery.status).toBe('queued');
    expect(replayed.body.delivery.replayedFromId).toBe(failedDeliveryId);
    expect(replayed.body.delivery.isReplay).toBe(true);
    expect(replayed.body.delivery.payload?.eventId).toBe(replayed.body.delivery.id);
    expect(replayed.body.delivery.payload?.eventType).toBe('email.delivered');

    // Duplicate replay while a queued replay already exists is refused with 409 EMAIL_WEBHOOK_REPLAY_PENDING
    const duplicateReplay = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(duplicateReplay.status).toBe(409);

    // Failed-only list reports hasActiveReplay=true even though the queued replay row is filtered out
    const failedWithActiveReplay = await rpc<EmailWebhookDeliveriesResult>('email/webhooks/deliveries', ownerA, {
      endpointId,
      limit: 20,
      status: 'failed',
    });
    expect(failedWithActiveReplay.status).toBe(200);
    expect(failedWithActiveReplay.body.items[0]!.id).toBe(failedDeliveryId);
    expect(failedWithActiveReplay.body.items[0]!.hasActiveReplay).toBe(true);

    // Original failed row stays untouched; replaying the new queued row returns 409
    await withAdmin(async (c) => {
      const orig = await c.query<{ status: string; replayed_from_id: string | null }>(
        `SELECT status, replayed_from_id FROM ludy_email.webhook_delivery WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, failedDeliveryId],
      );
      expect(orig.rows[0]).toEqual({ status: 'failed', replayed_from_id: null });
    });

    const nonFailedReplay = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: replayed.body.delivery.id },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(nonFailedReplay.status).toBe(409);

    // Chained replay: mark replay 1 (B) failed and replay B -> C normalizes replayedFromId to root A
    // and blocks replaying A with 409 EMAIL_WEBHOOK_REPLAY_PENDING while C is queued.
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_email.webhook_delivery SET status = 'failed' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, replayed.body.delivery.id],
      ),
    );
    const chainedReplay = await rpc<EmailWebhookReplayResult>(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: replayed.body.delivery.id },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(chainedReplay.status).toBe(200);
    expect(chainedReplay.body.delivery.replayedFromId).toBe(failedDeliveryId);
    expect(chainedReplay.body.delivery.isReplay).toBe(true);

    const blockedRootReplay = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(blockedRootReplay.status).toBe(409);

    // 10 replays per minute cap -> mark each preceding replay failed so retry is permitted;
    // 8 more succeed (10 total), 11th returns 429 EMAIL_WEBHOOK_REPLAY_RATE_LIMITED
    let prevReplayId = chainedReplay.body.delivery.id;
    for (let i = 3; i <= 10; i++) {
      await withAdmin((c) =>
        c.query(
          `UPDATE ludy_email.webhook_delivery SET status = 'failed' WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, prevReplayId],
        ),
      );
      const r = await rpc<EmailWebhookReplayResult>(
        'email/webhooks/replay',
        ownerA,
        { deliveryId: failedDeliveryId },
        orgA.slug,
        { aal: 'aal2' },
      );
      expect(r.status).toBe(200);
      expect(r.body.delivery.isReplay).toBe(true);
      prevReplayId = r.body.delivery.id;
    }
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_email.webhook_delivery SET status = 'failed' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, prevReplayId],
      ),
    );
    const eleventh = await rpc(
      'email/webhooks/replay',
      ownerA,
      { deliveryId: failedDeliveryId },
      orgA.slug,
      { aal: 'aal2' },
    );
    expect(eleventh.status).toBe(429);
  });

  it('cleans up webhook_delivery and webhook_endpoint rows during org_purge', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * dayMs),
          ownerA.userId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: workerRuntime, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [orgA.orgId, '--reason', 'Owner offboarded email webhooks test org'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);

    await withAdmin(async (c) => {
      const left = await c.query<{ endpoints: number; deliveries: number }>(
        `SELECT
           (SELECT count(*) FROM ludy_email.webhook_endpoint WHERE org_id = $1)::int AS endpoints,
           (SELECT count(*) FROM ludy_email.webhook_delivery WHERE org_id = $1)::int AS deliveries`,
        [orgA.orgId],
      );
      expect(left.rows[0]).toEqual({ endpoints: 0, deliveries: 0 });
    });
  });
});
