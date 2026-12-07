// SPDX-License-Identifier: AGPL-3.0-only
// Google Business Profile (Google Maps) reviews end-to-end on PostgreSQL 17 (issue #6827, plan docs/plan/conversations-channels.md section 4.7):
// - bounded per-location polling reusing `business.manage` and sealed tokens;
// - tainted inbound review stored org-scoped in Hộp thư;
// - deterministic wake `engage.review_new` via `kernel.wake.conversations` (ids and date only, zero text/PII);
// - Dy proposes a reply through R2 public `kernel.conversation.reply_approved` (stays pending until a person approves);
// - with AI off, reviews list and a person replies by hand through `kernel.conversation.reply` -> PUT reply sent once;
// - 429 rate-limit backoff sets `quota_blocked_until` and holds polling without calling Google;
// - strict org tenancy: another org cannot see the location or its reviews.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GoogleBusinessPublisher, type Fetch } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CONVERSATION_PROVIDER_RULES,
  GOOGLE_BUSINESS_REVIEW_SCOPE,
  type ConversationDetail,
  type ConversationListed,
  type EngageWakeConversations,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { dueConversationSync, runConversationJob, runConversationSync } from '../src/conversations-worker.ts';
import { conversationItems } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const APP = {
  clientId: '123456789012-abcdefgh12345678.apps.googleusercontent.com',
  clientSecret: 'test-google-secret-not-real',
};
const LOCATION = 'accounts/42001/locations/88001';
const SECRET_REVIEW = 'Đánh giá bí mật 0912345678 của khách Trần Văn B';

suite('Google Business Profile reviews on PostgreSQL (#6827)', () => {
  const dbName = `ludy_test_gbp_reviews_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const broker = new CredentialVault([{ id: 'k1', key: randomBytes(32) }]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('polls reviews, raises engage.review_new, lets Dy propose R2 reply, supports manual reply, enforces backoff and tenancy', async () => {
    expect(CONVERSATION_PROVIDER_RULES.google_business).toEqual({
      kinds: ['comment_thread'],
      replyMax: 4096,
      canHide: false,
      windowHours: null,
    });

    const ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-a-${randomUUID().slice(0, 8)}@gbp.test`, name: null });
    const ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-b-${randomUUID().slice(0, 8)}@gbp.test`, name: null });
    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), 'Tiệm Cà Phê A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'Tiệm Cà Phê B');
    const asOwnerA = { actor: asUser(ownerA), orgId: orgA };
    const asOwnerB = { actor: asUser(ownerB), orgId: orgB };

    const sealed = broker.seal(
      JSON.stringify({ accessToken: 'ya29.gbp-token', refreshToken: '1//gbp-refresh' }),
      { orgId: orgA, provider: 'google_business', externalAccountId: LOCATION },
    );
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      {
        provider: 'google_business',
        externalAccountId: LOCATION,
        displayName: 'Tiệm Cà Phê A - Quận 1',
        scopes: [GOOGLE_BUSINESS_REVIEW_SCOPE],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      asOwnerA,
    );

    const nowIso = new Date(Date.now() - 5 * 60_000).toISOString();
    const platformCalls: Array<{ method: string; url: string; body: unknown }> = [];
    let rateLimited = false;
    const fetchImpl: Fetch = async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      platformCalls.push({ method, url: String(url), body });
      if (rateLimited) {
        return new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Too many requests' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            reviews: [
              {
                name: `${LOCATION}/reviews/rev-101`,
                reviewId: 'rev-101',
                reviewer: { displayName: 'Trần Văn B' },
                starRating: 'FIVE',
                comment: SECRET_REVIEW,
                createTime: nowIso,
                updateTime: nowIso,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ comment: (body as { comment?: string })?.comment ?? '', updateTime: new Date().toISOString() }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const publisher = new GoogleBusinessPublisher(APP, fetchImpl);
    const deps = { runtime: worker, broker, adapter: (p: string) => (p === 'google_business' ? publisher.conversations : undefined) };

    // 1. Due check picks up the freshly connected location and polls reviews.
    const due = await dueConversationSync(workerDb, { history: ['google_business'], profile: [] });
    expect(due.some((d) => d.connectionId === connectionId && d.action === 'history')).toBe(true);

    const syncOutcome = await runConversationSync(deps, { orgId: orgA, connectionId, action: 'history' });
    expect(syncOutcome).toBe('complete');

    // 2. Review is stored in orgA's inbox as tainted data; orgB sees nothing (tenancy).
    const listedA = await rt.query<ConversationListed>('kernel.conversation.list', { connectionId }, asOwnerA);
    expect(listedA.conversations).toHaveLength(1);
    const convId = listedA.conversations[0]!.id;
    const listedB = await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwnerB);
    expect(listedB.conversations).toHaveLength(0);

    const detailA = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwnerA);
    expect(detailA.conversation.channel.provider).toBe('google_business');
    expect(detailA.conversation.kind).toBe('comment_thread');
    expect(detailA.conversation.postId).toBeNull();
    expect(detailA.messages[0]?.body).toContain('[5/5 sao]');
    expect(detailA.messages[0]?.body).toContain(SECRET_REVIEW);
    expect(detailA.reply.allowed).toBe(true);

    // Confirm tainted flag in DB.
    const tainted = await admin((c) =>
      c.query<{ tainted: boolean }>('SELECT tainted FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [orgA, convId]),
    );
    expect(tainted.rows[0]?.tainted).toBe(true);

    // 3. Wake read returns `reviews` with id + since only, mapping to `engage.review_new` (and NOT `social.post_comment_new`).
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company')`,
        [orgA, grantId, ownerA, `client-${grantId}`, ['ludy.read', 'ludy.engage.write'], `oauth-${grantId}`],
      ),
    );
    const made = makeWakeSecret(broker, orgA, grantId);
    await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, asOwnerA);

    const mcpActor: UserActor = {
      type: 'user',
      userId: ownerA,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const wakeRead = await worker.query<EngageWakeConversations>(
      'kernel.wake.conversations',
      { unansweredHours: 4, replyWindowHours: 3 },
      { actor: mcpActor, orgId: orgA },
    );
    expect(wakeRead.reviews.map((r) => r.id)).toEqual([convId]);
    expect(wakeRead.comments).toEqual([]);
    expect(JSON.stringify(wakeRead)).not.toContain(SECRET_REVIEW);
    const wakeEvents = conversationItems(wakeRead);
    expect(wakeEvents.some((e) => e.type === 'engage.review_new' && e.data.conversation_id === convId)).toBe(true);

    // 4. Dy proposes a reply through R2 public `kernel.conversation.reply_approved`: stays pending (nothing sent to Google yet).
    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      { payload: { conversationId: convId, body: 'Cảm ơn anh đã ghé quán!', lastSeenSeq: 1 } },
      { actor: mcpActor, orgId: orgA },
    );
    expect(proposed.proposalId).toBeTruthy();
    expect(platformCalls.filter((c) => c.method === 'PUT')).toHaveLength(0);

    // 5. With AI off, a person replies by hand via `kernel.conversation.reply` -> worker sends PUT once.
    const replied = await rt.execute<{ messageId: string; seq: number }>(
      'kernel.conversation.reply',
      { conversationId: convId, body: 'Cảm ơn anh Trần Văn B rất nhiều!', lastSeenSeq: 1 },
      asOwnerA,
    );
    const sendOutcome = await runConversationJob(deps, { orgId: orgA, connectionId, messageId: replied.messageId, action: 'reply' });
    expect(sendOutcome).toBe('accepted');
    const putCalls = platformCalls.filter((c) => c.method === 'PUT');
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toEqual({
      method: 'PUT',
      url: `https://mybusiness.googleapis.com/v4/${LOCATION}/reviews/rev-101/reply`,
      body: { comment: 'Cảm ơn anh Trần Văn B rất nhiều!' },
    });

    // 6. Rate-limit 429 on poll records `quota_blocked_until`, and the next poll is held without calling Google.
    rateLimited = true;
    const callsBefore429 = platformCalls.length;
    const failOutcome = await runConversationSync(deps, { orgId: orgA, connectionId, action: 'history' });
    expect(failOutcome).toBe('failed');
    expect(platformCalls.length).toBe(callsBefore429 + 1);

    const heldOutcome = await runConversationSync(deps, { orgId: orgA, connectionId, action: 'history' });
    expect(heldOutcome).toBe('none');
    expect(platformCalls.length).toBe(callsBefore429 + 1);
  });
});
