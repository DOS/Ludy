// SPDX-License-Identifier: AGPL-3.0-only
// Quiet past customer check-in rule (`crm.customer_quiet` / `engage.customer_quiet`, #6831; epic #3857; ADR-0051):
// - deterministic rule: won deal, last contact >= 60 days across all channels (59d excluded), active verified Email
//   or active Telegram chat (`chat_state = 'on'`, non-business thread) with non-erased identity, no opt-out;
// - one entry per canonical customer (never bulk, deduplicated across multiple won deals and merged duplicate parties);
// - excludes PDPL-erased parties, `sender_unverified = true`, Telegram `chat_state = 'off'`, Telegram Business `b:*`
//   threads, Facebook-only threads, recent contacts (< 60 days), open/lost deals, and opted-out customers
//   (both `ludy_kernel.mail_suppression` across all email identities and `ludy_email.subscription` unsubscribed);
// - wakes Dy once per 60-day quiet window per customer via `runWakeSweep` + `engageWakeFeed`, and never re-wakes on a second sweep;
// - AI off: `crm.quiet_customers.list` lists quiet customers for owners/admins and refuses plain members (403);
// - tenancy: org B never sees org A's quiet customers.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, EngageWakeCrm, QuietCustomersList } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailQueries } from '@ludy/mod-email';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('quiet past customer check-in rule (#6831)', () => {
  const dbName = `ludy_test_quiet_cust_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function makeOrg(label: string) {
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@quiet.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@quiet.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const wonStage = (await rows<{ id: string }>("SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 AND kind = 'won' LIMIT 1", [orgId]))[0]!.id;

    const emailChan = randomUUID();
    const tgChan = randomUUID();
    const tgOffChan = randomUUID();
    const fbChan = randomUUID();
    const tgHook = randomBytes(32).toString('base64url');
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, chat_state, chat_hook, connected_by) VALUES
        ($1, $2, 'email', 'inbox', 'Email', 'active', 'off', NULL, $6),
        ($1, $3, 'telegram', 'tg-bot-1', 'Telegram', 'active', 'on', $7, $6),
        ($1, $4, 'telegram', 'tg-bot-off', 'Telegram Off', 'active', 'off', NULL, $6),
        ($1, $5, 'facebook_page', 'fb-page-1', 'Facebook', 'active', 'off', NULL, $6)`,
      [orgId, emailChan, tgChan, tgOffChan, fbChan, owner, tgHook],
    );

    const createParty = async (name: string, email: string | null, opts: { duplicateOf?: string | null; erased?: boolean } = {}) => {
      const id = (
        await rows<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, email, duplicate_of, erased_at)
           VALUES ($1, $2, 'organization', $3, $4, $5) RETURNING id`,
          [orgId, name, email, opts.duplicateOf ?? null, opts.erased ? new Date() : null],
        )
      )[0]!.id;
      return id;
    };

    const createWonDeal = async (partyId: string, title: string, daysAgo: number) => {
      const deal = await rt.execute<Deal>('crm.deal.create', { partyId, title, amount: '12000000', expectedClose: null }, { actor: asUser(owner), orgId });
      await rows(`UPDATE ludy_crm.deal SET stage_id = $3, closed_at = now() - ($4::int * interval '1 day') WHERE org_id = $1 AND id = $2`, [orgId, deal.id, wonStage, daysAgo]);
      return deal.id;
    };

    const createThread = async (
      partyId: string,
      channel: 'email' | 'telegram' | 'telegram_off' | 'facebook',
      daysAgo: number,
      externalUserId: string,
      opts: { senderUnverified?: boolean; externalThreadId?: string; omitIdentity?: boolean } = {},
    ) => {
      const convId = randomUUID();
      const identityId = opts.omitIdentity ? null : randomUUID();
      const channelId = channel === 'email' ? emailChan : channel === 'telegram' ? tgChan : channel === 'telegram_off' ? tgOffChan : fbChan;
      const provider = channel === 'email' ? 'email' : channel === 'facebook' ? 'facebook' : 'telegram';
      const kind = channel === 'email' ? 'email' : 'direct';
      if (identityId) {
        await rows(
          `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id) VALUES ($1, $2, $3, $4, 'Customer', $5)`,
          [orgId, identityId, provider, externalUserId, partyId],
        );
      }
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, sender_unverified, status, resolved_at, last_seq, last_inbound_at, last_message_at, opened_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'resolved', now() - ($9::int * interval '1 day'), 1, now() - ($9::int * interval '1 day'), now() - ($9::int * interval '1 day'), now() - ($9::int * interval '1 day'))`,
        [orgId, convId, channelId, kind, opts.externalThreadId ?? `th-${convId}`, identityId, partyId, opts.senderUnverified === true, daysAgo],
      );
      return convId;
    };

    const grant = async () => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, SCOPES],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };

    const grantActor = (grantId: string): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: SCOPES },
    });

    return { orgId, owner, member, wonStage, createParty, createWonDeal, createThread, grant, grantActor };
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);
    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries],
    };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces all deterministic quiet-customer, opt-out, PDPL, channel, role, tenancy, and wake deduplication rules', async () => {
    const a = await makeOrg('A');
    const b = await makeOrg('B');

    // 1. Eligible email customer (2 won deals + merged duplicate -> must produce ONE row)
    const pEmail = await a.createParty('Cong ty Alpha', 'alpha@quiet.test');
    const pEmailDup = await a.createParty('Alpha duplicate', 'alpha-dup@quiet.test', { duplicateOf: pEmail });
    await a.createWonDeal(pEmail, 'Old won deal', 120);
    const latestAlphaDeal = await a.createWonDeal(pEmailDup, 'Newer won deal', 80);
    const alphaConv = await a.createThread(pEmail, 'email', 65, 'alpha@quiet.test');

    // 2. Eligible Telegram customer (active chat_state = 'on', non-business thread, 61d quiet)
    const pTg = await a.createParty('Khach Telegram', null);
    const tgDeal = await a.createWonDeal(pTg, 'Telegram won deal', 90);
    const tgConv = await a.createThread(pTg, 'telegram', 61, 'tg-user-123');

    // 3. Excluded: 59 days boundary (not yet 60 days quiet)
    const p59 = await a.createParty('Khach 59 ngay', 'day59@quiet.test');
    await a.createWonDeal(p59, '59d won deal', 90);
    await a.createThread(p59, 'email', 59, 'day59@quiet.test');

    // 4. Excluded: PDPL-erased party
    const pErased = await a.createParty('Da xoa theo yeu cau', null, { erased: true });
    await a.createWonDeal(pErased, 'Erased won deal', 90);
    await a.createThread(pErased, 'telegram', 70, 'tg-erased');

    // 5. Excluded: sender_unverified = true email thread
    const pUnverified = await a.createParty('Khach chua xac thuc', 'unverified@quiet.test');
    await a.createWonDeal(pUnverified, 'Unverified won deal', 90);
    await a.createThread(pUnverified, 'email', 70, 'unverified@quiet.test', { senderUnverified: true });

    // 6. Excluded: thread with identity_id IS NULL (unrepliable NO_RECIPIENT)
    const pNoIdentity = await a.createParty('Khach khong co identity', 'noid@quiet.test');
    await a.createWonDeal(pNoIdentity, 'No identity won deal', 90);
    await a.createThread(pNoIdentity, 'email', 70, 'noid@quiet.test', { omitIdentity: true });

    // 7. Excluded: Telegram channel with chat_state = 'off'
    const pTgOff = await a.createParty('Khach Telegram Off', null);
    await a.createWonDeal(pTgOff, 'TG off won deal', 90);
    await a.createThread(pTgOff, 'telegram_off', 70, 'tg-off-user');

    // 8. Excluded: Telegram Business thread (`b:*`, 24h reply window < 60d)
    const pTgBiz = await a.createParty('Khach Telegram Business', null);
    await a.createWonDeal(pTgBiz, 'TG business won deal', 90);
    await a.createThread(pTgBiz, 'telegram', 70, 'tg-biz-user', { externalThreadId: 'b:conn1:999' });

    // 9. Excluded: Facebook-only thread (chat window < 60 days)
    const pFb = await a.createParty('Khach Facebook', 'fb@quiet.test');
    await a.createWonDeal(pFb, 'FB won deal', 90);
    await a.createThread(pFb, 'facebook', 75, 'fb-user-1');

    // 10. Excluded: won >60d ago with email thread >60d, BUT had recent Facebook contact 10 days ago
    const pRecentOther = await a.createParty('Khach moi nhan FB', 'recent@quiet.test');
    await a.createWonDeal(pRecentOther, 'Recent contact deal', 95);
    await a.createThread(pRecentOther, 'email', 80, 'recent@quiet.test');
    await a.createThread(pRecentOther, 'facebook', 10, 'fb-recent');

    // 11. Excluded: open deal only (not won)
    const pOpen = await a.createParty('Khach dang mo', 'open@quiet.test');
    await rt.execute<Deal>('crm.deal.create', { partyId: pOpen, title: 'Open deal', amount: '5000000', expectedClose: null }, { actor: asUser(a.owner), orgId: a.orgId });
    await a.createThread(pOpen, 'email', 80, 'open@quiet.test');

    // 12. Excluded: opted out via mail_suppression on an email identity EVEN WHEN an active Telegram thread also exists
    const pSuppressed = await a.createParty('Khach tu choi mail', null);
    await a.createWonDeal(pSuppressed, 'Suppressed won deal', 90);
    await a.createThread(pSuppressed, 'email', 75, 'optedout@quiet.test');
    await a.createThread(pSuppressed, 'telegram', 70, 'tg-optedout');
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('optedout@quiet.test'), 'marketing', 'unsubscribe_all')`,
      [a.orgId],
    );

    // 13. Excluded: opted out via Email subscription (`unsubscribedEmailPartyIds` via @ludy/kernel when Email is installed)
    const pUnsub = await a.createParty('Khach huy dang ky', 'unsub@quiet.test');
    await a.createWonDeal(pUnsub, 'Unsub won deal', 90);
    await a.createThread(pUnsub, 'email', 70, 'unsub@quiet.test');
    const cpId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm) VALUES ($1, $2, 'email', 'unsub@quiet.test') RETURNING id`,
        [a.orgId, pUnsub],
      )
    )[0]!.id;
    const topicId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_email.topic (org_id, name, preference_text, is_default) VALUES ($1, 'Updates', 'Product updates', true) RETURNING id`,
        [a.orgId],
      )
    )[0]!.id;
    const eventId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
         VALUES ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:one_click', '{}'::jsonb) RETURNING id`,
        [a.orgId, cpId, topicId],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id) VALUES ($1, $2, $3, 'unsubscribed', $4)`,
      [a.orgId, cpId, topicId, eventId],
    );

    // 14. Org B quiet customer (must never appear in Org A)
    const pB = await b.createParty('Khach Org B', 'orgb@quiet.test');
    await b.createWonDeal(pB, 'Org B won deal', 90);
    await b.createThread(pB, 'email', 70, 'orgb@quiet.test');

    // AI-off CRM screen query (`crm.quiet_customers.list`) for owner
    const uiListA = await rt.query<QuietCustomersList>('crm.quiet_customers.list', {}, { actor: asUser(a.owner), orgId: a.orgId });
    expect(uiListA.thresholdDays).toBe(60);
    expect(uiListA.items.map((x) => ({ partyId: x.partyId, dealId: x.dealId, conversationId: x.conversationId, channel: x.channel }))).toEqual([
      { partyId: pTg, dealId: tgDeal, conversationId: tgConv, channel: 'telegram' },
      { partyId: pEmail, dealId: latestAlphaDeal, conversationId: alphaConv, channel: 'email' },
    ]);

    // Plain member is refused (403) so restricted channel_access can never cause false-positive quiet customers
    await expect(rt.query('crm.quiet_customers.list', {}, { actor: asUser(a.member), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Tenancy: Org B only sees its own quiet customer
    const uiListB = await rt.query<QuietCustomersList>('crm.quiet_customers.list', {}, { actor: asUser(b.owner), orgId: b.orgId });
    expect(uiListB.items.map((x) => x.partyId)).toEqual([pB]);

    // MCP wake facts (`crm.wake.facts`) runs inside `mcp_company` where `mcp_sealed_closed` hides `mail_suppression`,
    // so `pSuppressed` appears in the raw MCP read (while `pUnsub` is still excluded by `unsubscribedEmailPartyIds`).
    const grantId = await a.grant();
    const facts = await worker.query<EngageWakeCrm>('crm.wake.facts', {}, { actor: a.grantActor(grantId), orgId: a.orgId });
    expect(facts.quietCustomers.map((q) => q.partyId)).toEqual([pTg, pEmail, pSuppressed]);

    // `kernel.mail.suppressed_parties` is SYSTEM-only: refuses browser users and MCP grants (403).
    await expect(rt.query('kernel.mail.suppressed_parties', { partyIds: [pSuppressed] }, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(worker.query('kernel.mail.suppressed_parties', { partyIds: [pSuppressed] }, { actor: a.grantActor(grantId), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    // Wake sweep (`engageWakeFeed` + `runWakeSweep`) filters `pSuppressed` outside `mcp_company` via
    // `kernel.mail.suppressed_parties` (SYSTEM), so ONLY `[pEmail, pTg]` wake Dy, once per quiet window.
    const feeds = [engageWakeFeed(worker)];
    await runWakeSweep({ runtime: worker, workerDb, send: async () => undefined, evaluate: async () => ({ items: [], complete: [] }), feeds });
    const firstDeliveries = await rows<{ type: string; body: { data: Record<string, string> } }>(
      `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.customer_quiet' ORDER BY queued_at`,
      [a.orgId, grantId],
    );
    expect(firstDeliveries).toHaveLength(2);
    expect(firstDeliveries.map((d) => d.body.data.party_id).sort()).toEqual([pEmail, pTg].sort());

    await rows("UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE grant_id = $1", [grantId]);
    await runWakeSweep({ runtime: worker, workerDb, send: async () => undefined, evaluate: async () => ({ items: [], complete: [] }), feeds });
    const secondDeliveries = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.customer_quiet'`,
      [a.orgId, grantId],
    );
    expect(secondDeliveries).toHaveLength(2);
  });
});
