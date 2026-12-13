// SPDX-License-Identifier: AGPL-3.0-only
// Referral tracking on deals and thank-you wake when a referral is won (`engage.referral_won`, #8184; plan docs/plan/crm.md section 13):
// - A deal can carry one optional referrer (`referredByPartyId`), cleared or changed by a person; self-referral is refused (both directly and through duplicate merge);
// - Moving a referred deal into a won stage raises one referrer timeline event (`deal.referral_won`), one Home line (`crm.referralThankYou` -> `/contacts?c=<referrerId>`),
//   and one `engage.referral_won` wake event (`{ deal_id, referrer_party_id, won_on }`); moving won -> open -> won never raises any of them twice;
// - Seeded referral counts (`referrals: { customers, won }`) match across `crm.contact.get`, `crm.contact.list`, `kernel.mcp.parties`, and `kernel.mcp.party_timeline`
//   (multiple deals for one customer count as 1 customer; lost/open/won and merged duplicates roll up to the canonical referrer and canonical customer);
// - Dy MCP flow: Dy fills an empty referrer on an open person deal (marked `referredByOrigin: 'mcp'`, `tainted: true`) or creates a referred deal, refuses overwriting an existing
//   referrer, wakes on `engage.referral_won`, reads the deal and referrer's timeline, and proposes a thank-you via `kernel.conversation.reply_approved` (`R2 external` pending proposal;
//   nothing sent until human approval) or `kernel.conversation.follow_up_approved` when no open thread exists;
// - AI-off mode: a person sets the referrer, sees the Home line and contact panel counts, and thanks by hand.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type McpPartyTimeline } from '@ludy/kernel';
import type { Contact, Deal, PipelineStage, TodayItem } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SCOPES = ['ludy.read', 'ludy.engage.write'];

suite('referral tracking on deals and thank-you wake (#8184)', () => {
  const dbName = `ludy_test_referrals_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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
    const owner = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@referrals.test`, name: null })) as string;
    const member = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `m-${label}-${randomUUID().slice(0, 8)}@referrals.test`, name: null })) as string;
    const viewer = (await upsertIdentity(createDb(pools[0] as pg.Pool), { issuer: 'test', subject: randomUUID(), email: `v-${label}-${randomUUID().slice(0, 8)}@referrals.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]);

    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;

    const emailConn = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, chat_state, connected_by)
       VALUES ($1, $2, 'email', 'inbox', 'Email', 'active', 'off', $3)`,
      [orgId, emailConn, owner],
    );

    const createParty = async (name: string, opts: { email?: string; duplicateOf?: string; erased?: boolean } = {}) => {
      const id = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, duplicate_of, erased_at)
         VALUES ($1, $2, 'person', $3, $4, $5, $6)`,
        [orgId, id, name, opts.email ?? null, opts.duplicateOf ?? null, opts.erased ? new Date().toISOString() : null],
      );
      return id;
    };

    const seedThread = async (partyId: string) => {
      const convId = randomUUID();
      const identId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
         VALUES ($1, $2, 'email', $3, 'Người giới thiệu')`,
        [orgId, identId, `ref-${identId.slice(0, 8)}@example.test`],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'email', $4, $5, $6, 1, now(), now())`,
        [orgId, convId, emailConn, `thread-${convId.slice(0, 8)}`, identId, partyId],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
         VALUES ($1, $2, $3, $4, 'email', 1, 'in', now(), 'contact', 'Mình giới thiệu bạn mình qua nhé', true, $5)`,
        [orgId, randomUUID(), convId, emailConn, identId],
      );
      return convId;
    };

    const grant = async (scopes: string[] = SCOPES) => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      return grantId;
    };

    const grantActor = (grantId: string): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy-ref', clientName: 'Dy', scopes: SCOPES },
    });

    const deliveries = (grantId: string) =>
      rows<{ type: string; body: { data: Record<string, string> } }>(
        `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at`,
        [orgId, grantId],
      );

    return { orgId, owner, member, viewer, openStage, wonStage, lostStage, createParty, seedThread, grant, grantActor, deliveries };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const urlOf = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    const appPool = createPool({ connectionString: urlOf('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: urlOf('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);

    const registered = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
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

  it('sets/clears a deal referrer, refuses self-referral (directly and via duplicate), and raises timeline + Home + wake exactly once on won', async () => {
    const o = await makeOrg('CORE');
    const referrer = await o.createParty('Chị Lan Giới Thiệu');
    const customer = await o.createParty('Anh Hùng Khách Mới');
    const customerDup = await o.createParty('Anh Hùng (trùng)', { duplicateOf: customer });
    const erasedRef = await o.createParty('Đã xóa', { erased: true });

    // Self-referral on create is refused (both direct and through duplicate_of).
    await expect(
      rt.execute('crm.deal.create', { partyId: customer, referredByPartyId: customer, title: 'Tự giới thiệu', amount: '1000000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_REFERRER_SAME_AS_CUSTOMER', status: 422 });
    await expect(
      rt.execute('crm.deal.create', { partyId: customer, referredByPartyId: customerDup, title: 'Trùng tự giới thiệu', amount: '1000000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_REFERRER_SAME_AS_CUSTOMER', status: 422 });
    await expect(
      rt.execute('crm.deal.create', { partyId: customer, referredByPartyId: erasedRef, title: 'Người đã xóa', amount: '1000000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // Create deal with referrer, then update/clear/re-set referrer cleanly.
    const created = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: customer, referredByPartyId: referrer, title: 'Gói kế toán năm', amount: '12000000', expectedClose: null, ownerUserId: o.member },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(created).toMatchObject({
      partyId: customer,
      referredByPartyId: referrer,
      referredByPartyName: 'Chị Lan Giới Thiệu',
      referredByOrigin: 'ui',
      referralWonAt: null,
    });

    // Self-referral on update is also refused.
    const updateBase = { partyId: customer, title: created.title, amount: created.amount, expectedClose: created.expectedClose, ownerUserId: created.ownerUserId };
    await expect(
      rt.execute('crm.deal.update', { ...updateBase, dealId: created.id, version: created.version, referredByPartyId: customer }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_REFERRER_SAME_AS_CUSTOMER', status: 422 });

    const cleared = await rt.execute<Deal>(
      'crm.deal.update',
      { ...updateBase, dealId: created.id, version: created.version, referredByPartyId: null },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(cleared.referredByPartyId).toBeNull();
    expect(cleared.referredByPartyName).toBeNull();

    const restored = await rt.execute<Deal>(
      'crm.deal.update',
      { ...updateBase, dealId: cleared.id, version: cleared.version, referredByPartyId: referrer },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(restored.referredByPartyId).toBe(referrer);

    // Move deal to won stage -> stamps referralWonAt once, writes 1 referrer timeline event, 1 Home line, and 1 wake event.
    const won1 = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: restored.id, version: restored.version, stageId: o.wonStage.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(won1.referralWonAt).not.toBeNull();
    const firstStamp = won1.referralWonAt;

    const eventsAfterFirstWin = await rows<{ kind: string; summary: string }>(
      `SELECT kind, summary FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2 AND kind = 'deal.referral_won'`,
      [o.orgId, referrer],
    );
    expect(eventsAfterFirstWin).toHaveLength(1);
    expect(eventsAfterFirstWin[0]!.summary).toBe('Cơ hội được giới thiệu đã thắng');

    // Home lines (`crm.today`): owner and deal owner (member) see the thank-you line linking to `/contacts?c=<referrer>`; viewer sees nothing.
    const ownerToday = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    const refLine = ownerToday.find((i) => i.id === `referral-won:${won1.id}`);
    expect(refLine).toMatchObject({
      app: 'crm',
      kind: 'flag',
      title: { key: 'crm.referralThankYou' },
      href: `/contacts?c=${referrer}`,
    });
    const memberToday = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.member), orgId: o.orgId });
    expect(memberToday.some((i) => i.id === `referral-won:${won1.id}`)).toBe(true);
    const viewerToday = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.viewer), orgId: o.orgId });
    expect(viewerToday.some((i) => i.id === `referral-won:${won1.id}`)).toBe(false);

    // Move won -> open -> won: `referralWonAt` stays unchanged, timeline stays at 1, Home stays at 1, wake fires once.
    const reopened = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: won1.id, version: won1.version, stageId: o.openStage.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(reopened.referralWonAt).toBe(firstStamp);
    const won2 = await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: reopened.id, version: reopened.version, stageId: o.wonStage.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(won2.referralWonAt).toBe(firstStamp);

    const eventsAfterRewin = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2 AND kind = 'deal.referral_won'`,
      [o.orgId, referrer],
    );
    expect(eventsAfterRewin).toHaveLength(1);

    const grantId = await o.grant();
    const sweep = () =>
      runWakeSweep({
        runtime: worker,
        workerDb,
        send: async () => undefined,
        evaluate: async () => ({ items: [], complete: [] }),
        feeds: [engageWakeFeed(worker)],
      });
    await sweep();
    await rows(`UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE org_id = $1 AND grant_id = $2`, [o.orgId, grantId]);
    await sweep();
    const wakes = (await o.deliveries(grantId)).filter((d) => d.type === 'engage.referral_won');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.body.data).toMatchObject({ deal_id: won1.id, referrer_party_id: referrer });
    expect(wakes[0]!.body.data.won_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('computes accurate duplicate-aware referral counts across contact.get, contact.list, ludy_parties_list, and ludy_party_timeline', async () => {
    const o = await makeOrg('COUNTS');
    const refCanonical = await o.createParty('Chị Mai');
    const refDup = await o.createParty('Chị Mai (trùng)', { duplicateOf: refCanonical });
    const cust1 = await o.createParty('Khách 1');
    const cust1Dup = await o.createParty('Khách 1 (trùng)', { duplicateOf: cust1 });
    const cust2 = await o.createParty('Khách 2');
    const cust3 = await o.createParty('Khách 3');

    // Seed 4 deals referred by Chị Mai (3 distinct canonical customers, 2 won deals):
    // - cust1 has 2 deals (1 won, 1 open via cust1Dup + refDup) -> counts as 1 customer, 1 won deal
    // - cust2 has 1 won deal -> +1 customer, +1 won deal
    // - cust3 has 1 lost deal -> +1 customer, 0 won deals
    // Total expected for Chị Mai: { customers: 3, won: 2 }.
    const d1 = await rt.execute<Deal>('crm.deal.create', { partyId: cust1, referredByPartyId: refCanonical, title: 'D1', amount: '1000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.deal.move', { dealId: d1.id, version: d1.version, stageId: o.wonStage.id }, { actor: asUser(o.owner), orgId: o.orgId });

    await rt.execute<Deal>('crm.deal.create', { partyId: cust1Dup, referredByPartyId: refDup, title: 'D1b', amount: '2000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId });

    const d2 = await rt.execute<Deal>('crm.deal.create', { partyId: cust2, referredByPartyId: refCanonical, title: 'D2', amount: '3000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.deal.move', { dealId: d2.id, version: d2.version, stageId: o.wonStage.id }, { actor: asUser(o.owner), orgId: o.orgId });

    const d3 = await rt.execute<Deal>('crm.deal.create', { partyId: cust3, referredByPartyId: refCanonical, title: 'D3', amount: '4000', expectedClose: null }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.deal.move', { dealId: d3.id, version: d3.version, stageId: o.lostStage.id, lostReason: 'Không phù hợp' }, { actor: asUser(o.owner), orgId: o.orgId });

    const expected = { customers: 3, won: 2 };
    const gotContact = await rt.query<Contact>('crm.contact.get', { partyId: refCanonical }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(gotContact.referrals).toEqual(expected);

    const listedContacts = await rt.query<{ items: Contact[] }>('crm.contact.list', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(listedContacts.items.find((c) => c.id === refCanonical)?.referrals).toEqual(expected);
    expect(listedContacts.items.find((c) => c.id === cust1)?.referrals).toEqual({ customers: 0, won: 0 });

    const grantId = await o.grant();
    const asDy = o.grantActor(grantId);
    const mcpParties = await rt.query<{ parties: Array<{ id: string; referrals: { customers: number; won: number } }> }>('kernel.mcp.parties', {}, { actor: asDy, orgId: o.orgId });
    expect(mcpParties.parties.find((p) => p.id === refCanonical)?.referrals).toEqual(expected);
    expect(mcpParties.parties.find((p) => p.id === cust1)?.referrals).toEqual({ customers: 0, won: 0 });

    const timeline = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: refCanonical }, { actor: asDy, orgId: o.orgId });
    expect(timeline.referrals).toEqual(expected);
    expect(timeline.items.filter((i) => i.kind === 'deal.referral_won')).toHaveLength(2);
  });

  it('runs Dy end-to-end through MCP only: sets empty referrer (tainted), refuses overwrite, wakes on win, and proposes thank-you for human approval', async () => {
    const o = await makeOrg('DY');
    const referrer = await o.createParty('Anh Khoa', { email: 'khoa@example.test' });
    const otherRef = await o.createParty('Chị Hoa', { email: 'hoa@example.test' });
    const customer = await o.createParty('Bạn của Anh Khoa', { email: 'ban@example.test' });
    const convId = await o.seedThread(referrer);
    const grantId = await o.grant();
    const asDy = o.grantActor(grantId);

    // 1. A person creates an open deal without a referrer; Dy learns from chat that Anh Khoa referred them and fills referredByPartyId via `crm.mcp.deal_update`.
    const personDeal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: customer, title: 'Gói bảo trì 12 tháng', amount: '18000000', expectedClose: null },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(personDeal.referredByPartyId).toBeNull();
    expect(personDeal.tainted).toBe(false);

    const updated = await rt.execute<Deal>(
      'crm.mcp.deal_update',
      { dealId: personDeal.id, version: personDeal.version, referredByPartyId: referrer },
      { actor: asDy, orgId: o.orgId },
    );
    expect(updated).toMatchObject({
      referredByPartyId: referrer,
      referredByOrigin: 'mcp',
      actorOrigin: 'ui',
      tainted: true,
    });

    // 2. Dy CANNOT overwrite an already-set referrer or edit title on a person's deal.
    await expect(
      rt.execute('crm.mcp.deal_update', { dealId: updated.id, version: updated.version, referredByPartyId: otherRef }, { actor: asDy, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_NOT_EDITABLE', status: 403 });
    await expect(
      rt.execute('crm.mcp.deal_update', { dealId: updated.id, version: updated.version, title: 'Dy đổi tên' }, { actor: asDy, orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_NOT_EDITABLE', status: 403 });

    // 3. Deal moves to won -> wake sweep emits `engage.referral_won` once.
    await rt.execute<Deal>(
      'crm.deal.move',
      { dealId: updated.id, version: updated.version, stageId: o.wonStage.id },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await runWakeSweep({
      runtime: worker,
      workerDb,
      send: async () => undefined,
      evaluate: async () => ({ items: [], complete: [] }),
      feeds: [engageWakeFeed(worker)],
    });
    const wakes = (await o.deliveries(grantId)).filter((d) => d.type === 'engage.referral_won');
    expect(wakes).toHaveLength(1);
    const wakeData = wakes[0]!.body.data;
    expect(wakeData).toMatchObject({ deal_id: updated.id, referrer_party_id: referrer });

    // 4. Dy reads the deal (`crm.mcp.deal`) and referrer timeline (`kernel.mcp.party_timeline`).
    const mcpDeal = await rt.query<{ referredByPartyId: string | null; referredByOrigin: string; stageKind: string }>('crm.mcp.deal', { dealId: wakeData.deal_id }, { actor: asDy, orgId: o.orgId });
    expect(mcpDeal).toMatchObject({ referredByPartyId: referrer, referredByOrigin: 'mcp', stageKind: 'won' });
    const timeline = await rt.query<McpPartyTimeline>('kernel.mcp.party_timeline', { partyId: wakeData.referrer_party_id }, { actor: asDy, orgId: o.orgId });
    expect(timeline.referrals).toEqual({ customers: 1, won: 1 });
    expect(timeline.items.some((i) => i.kind === 'deal.referral_won')).toBe(true);

    // 5. Dy proposes a personal thank-you via `kernel.conversation.reply_approved` -> stays pending, zero outbound messages sent.
    const proposed = await rt.execute<{ proposalId: string }>(
      'kernel.conversation.reply_approved',
      {
        payload: {
          conversationId: convId,
          body: 'Em cảm ơn anh Khoa đã giới thiệu khách mới cho bên em ạ!',
          lastSeenSeq: 1,
        },
      },
      { actor: asDy, orgId: o.orgId },
    );
    const detail = await rt.query<{ revision: number; status: string }>('kernel.inbox.get', { id: proposed.proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(detail.status).toBe('pending');
    expect(
      (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'`, [o.orgId, convId]))[0]!.n,
    ).toBe(0);

    // 6. Person approves -> thank-you message leaves only after approval.
    await rt.execute('kernel.proposal.approve', { id: proposed.proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
    expect(
      (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'`, [o.orgId, convId]))[0]!.n,
    ).toBe(1);
  });
});
