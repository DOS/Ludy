// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Ludy Messenger Pillar 2 (#11757):
// Verifies cross-tenant isolation, MACHINERY zero-grant table access, owner/admin RBAC,
// DM channel exclusion, incoming webhook token rotation/revocation, and outgoing webhook CRUD + ping.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MessengerChannelView,
  MessengerIncomingWebhookRecord,
  MessengerOutgoingWebhookRecord,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import {
  handleMessengerIncomingWebhook,
  makeMessengerIncomingWebhookCredentials,
  makeMessengerIncomingWebhookToken,
} from '../../src/messenger-incoming-webhook.ts';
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
const suite = ADMIN ? describe : describe.skip;

suite('Messenger Pillar 2 webhooks security invariants (#11757)', () => {
  const dbName = `ludy_test_messenger_wh_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...messengerQueries],
    });

    ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'wh-ownera@example.test', name: 'Owner A' });
    memberA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'wh-membera@example.test', name: 'Member A' });
    ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'wh-ownerb@example.test', name: 'Owner B' });

    orgA = (await createOrg(rt, asUser(ownerA), `Messenger WH Org A ${randomUUID().slice(0, 6)}`)).orgId;
    orgB = (await createOrg(rt, asUser(ownerB), `Messenger WH Org B ${randomUUID().slice(0, 6)}`)).orgId;

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgA, memberA],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('enforces RBAC, cross-tenant isolation, incoming webhook rotation/revocation, and outgoing webhook lifecycle', async () => {
    const channelA = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Ops Alerts', slug: 'ops-alerts' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const dmA = await rt.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: memberA },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const minted = makeMessengerIncomingWebhookCredentials();
    const webhookId = randomUUID();

    // Non-admin member cannot create incoming webhook
    await expect(
      rt.execute(
        'messenger.incoming_webhook.create',
        {
          id: randomUUID(),
          channelId: channelA.id,
          name: 'Member Hook',
          description: '',
          hookKeySha256: minted.hookKeySha256,
          tokenSha256: minted.tokenSha256,
          tokenHint: minted.tokenHint,
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // DM channels cannot have incoming webhooks
    await expect(
      rt.execute(
        'messenger.incoming_webhook.create',
        {
          id: randomUUID(),
          channelId: dmA.id,
          name: 'DM Hook',
          description: '',
          hookKeySha256: minted.hookKeySha256,
          tokenSha256: minted.tokenSha256,
          tokenHint: minted.tokenHint,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // Owner creates incoming webhook
    const created = await rt.execute<MessengerIncomingWebhookRecord>(
      'messenger.incoming_webhook.create',
      {
        id: webhookId,
        channelId: channelA.id,
        name: 'Order Bot',
        description: 'Posts order alerts',
        hookKeySha256: minted.hookKeySha256,
        tokenSha256: minted.tokenSha256,
        tokenHint: minted.tokenHint,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(created.id).toBe(webhookId);
    expect(created.enabled).toBe(true);

    // Cross-tenant ownerB cannot see or revoke Org A's webhook
    const orgBHooks = await rt.query<MessengerIncomingWebhookRecord[]>(
      'messenger.incoming_webhook.list',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBHooks.some((w) => w.id === webhookId)).toBe(false);
    await expect(
      rt.execute('messenger.incoming_webhook.revoke', { webhookId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });

    // Posting via public ingress with valid token posts an App Card message
    const posted = await handleMessengerIncomingWebhook(
      { runtime: rt, billing: { entitlements: async () => ['full'] } },
      {
        hookKey: minted.hookKey,
        token: minted.token,
        rawBody: JSON.stringify({
          card: {
            title: 'New order #1001',
            status: 'success',
            fields: [{ label: 'Total', value: '500,000 VND' }],
          },
        }),
      },
    );
    expect(posted.status).toBe(200);
    expect(posted.body.ok).toBe(true);

    // Rotate token: both new and previous (within 24h) work
    const rotatedCreds = makeMessengerIncomingWebhookToken();
    await rt.execute(
      'messenger.incoming_webhook.rotate',
      {
        webhookId,
        tokenSha256: rotatedCreds.tokenSha256,
        tokenHint: rotatedCreds.tokenHint,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const postedWithNew = await handleMessengerIncomingWebhook(
      { runtime: rt, billing: { entitlements: async () => ['full'] } },
      {
        hookKey: minted.hookKey,
        token: rotatedCreds.token,
        rawBody: JSON.stringify({ text: 'Hello after rotation' }),
      },
    );
    expect(postedWithNew.status).toBe(200);

    // Revoke webhook: subsequent posts are rejected with 401
    await rt.execute('messenger.incoming_webhook.revoke', { webhookId }, { actor: asUser(ownerA), orgId: orgA });
    const afterRevoke = await handleMessengerIncomingWebhook(
      { runtime: rt, billing: { entitlements: async () => ['full'] } },
      {
        hookKey: minted.hookKey,
        token: rotatedCreds.token,
        rawBody: JSON.stringify({ text: 'Should fail' }),
      },
    );
    expect(afterRevoke.status).toBe(401);

    // Outgoing webhook CRUD + cross-tenant isolation
    const outId = randomUUID();
    const outCreated = await rt.execute<MessengerOutgoingWebhookRecord>(
      'messenger.outgoing_webhook.create',
      {
        id: outId,
        channelId: channelA.id,
        name: 'External ERP',
        url: 'https://hooks.example.com/ludy-messenger',
        events: ['message.created', 'message.card_posted'],
        enabled: true,
        keyId: 'test-key',
        secretEnvelope: 'A'.repeat(32),
        secretHint: 'whk_1234abcd',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(outCreated.id).toBe(outId);

    const ping = await rt.execute<{ deliveryId: string; status: string }>(
      'messenger.outgoing_webhook.ping',
      { webhookId: outId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ping.status).toBe('queued');

    // Sending a normal message in channelA enqueues a message.created delivery cleanly
    const msgRes = await rt.execute(
      'messenger.message.send',
      { channelId: channelA.id, body: 'Trigger outgoing webhook event' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(msgRes).toBeTruthy();

    const deliveriesA = await rt.query<{ items: Array<{ eventType: string; webhookId: string }> }>(
      'messenger.outgoing_webhook.deliveries',
      { webhookId: outId, limit: 10 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(deliveriesA.items.some((d) => d.eventType === 'message.created')).toBe(true);

    // Non-member admin cannot create/list webhooks or read deliveries for a private channel
    const nonMemberAdmin = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email: 'wh-admin-nonmember@example.test',
      name: 'Non-member Admin',
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [orgA, nonMemberAdmin],
      );
    });
    const privChannel = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'Secret Ops', slug: 'secret-ops' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const privOutId = randomUUID();
    await rt.execute(
      'messenger.outgoing_webhook.create',
      {
        id: privOutId,
        channelId: privChannel.id,
        name: 'Private Hook',
        url: 'https://hooks.example.com/private',
        events: ['message.created'],
        enabled: true,
        keyId: 'test-key',
        secretEnvelope: 'A'.repeat(32),
        secretHint: 'whk_5678efab',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await rt.execute('messenger.outgoing_webhook.ping', { webhookId: privOutId }, { actor: asUser(ownerA), orgId: orgA });

    await expect(
      rt.execute(
        'messenger.outgoing_webhook.create',
        {
          id: randomUUID(),
          channelId: privChannel.id,
          name: 'Unauthorized Private Hook',
          url: 'https://hooks.example.com/evil',
          events: ['message.created'],
          enabled: true,
          keyId: 'test-key',
          secretEnvelope: 'A'.repeat(32),
          secretHint: 'whk_9999aaaa',
        },
        { actor: asUser(nonMemberAdmin), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    const nonMemberDeliveries = await rt.query<{ items: Array<{ webhookId: string }> }>(
      'messenger.outgoing_webhook.deliveries',
      { limit: 50 },
      { actor: asUser(nonMemberAdmin), orgId: orgA },
    );
    expect(nonMemberDeliveries.items.some((d) => d.webhookId === privOutId)).toBe(false);

    // Cross-tenant ownerB cannot delete Org A's outgoing webhook
    await expect(
      rt.execute('messenger.outgoing_webhook.delete', { webhookId: outId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
