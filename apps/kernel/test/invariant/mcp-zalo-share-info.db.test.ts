// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA share-info card and Decree 13 consent invariants (#8183; ADR-0051 decisions 10, 11, and 13):
// - Fixed Ludy template (owner-configured title & subtitle, never AI text) sent inside active Zalo OA 48h free window
//   by a person (kernel.conversation.request_info) or via Dy proposal twin (kernel.conversation.request_info_approved);
//   refused outside the window or on non-Zalo threads.
// - Verified user_submit_info intake records Decree 13 consent (source = 'zalo_share_info', exact purpose text, timestamp,
//   OA connection), fills ONLY empty contact fields, activates #8197/#8178 proven ZNS consent via verified contact_point,
//   and offers a differing phone as pending_phone without silently overwriting until a person accepts or dismisses it.
// - kernel.wake.contact_shares & engage.contact_shared carry strictly ids + timestamp/date (zero phone, name, address,
//   or purpose text); company grants of owners/admins alone; cross-org, member grants, and browser sessions get 403.
// - ludy_conversations_list, ludy_conversation, and ludy_parties_list expose strict boolean hasShareConsent, never proof text.
// - Zero PII in audit_event, outbox, or wake bodies; erasing the contact deletes shared values and the consent record.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages/src under test and ./fixtures/*.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, resolvePartyZnsConsents, upsertIdentity } from '@ludy/kernel';
import type { EngageWakeContactShares } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Synthetic non-MST-valid 10-digit Vietnamese mobile fixtures (pii-scan + mst-fixture-guard safe).
const CANARY_PHONE = '0900000111';
const CANARY_PHONE_ALT = '0900000222';
const CANARY_PHONE_EXISTING = '0900000333';
const CANARY_NAME = 'Nguyen Thi Share Canary 8183';
const CANARY_ADDRESS = '88 Hai Ba Trung, Canary Ward 8183';
const CANARY_TITLE = 'Xác nhận thông tin nhận hàng';
const CANARY_PURPOSE = 'Thu thập SĐT và địa chỉ để giao đơn hàng Canary 8183';
const ENGAGE_SCOPES = ['ludy.read', 'ludy.engage.write'];
const SYSTEM = { type: 'system' as const, component: 'zalo-share-info-test' };

suite('Zalo OA share-info card and Decree 13 consent invariants (#8183)', () => {
  const dbName = `ludy_test_zalo_share_info_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: '7e1c2b4a-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };
  const asLogin = async (login: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(login) : login;
    u.password = password;
    const c = createDbClient({ connectionString: u.toString() }, dbIds);
    await c.connect();
    return c;
  };

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-o-${randomUUID().slice(0, 8)}@share8183.test`, name: null })) as string;
    const admin = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-a-${randomUUID().slice(0, 8)}@share8183.test`, name: null })) as string;
    const member = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-m-${randomUUID().slice(0, 8)}@share8183.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [orgId, admin, member]);

    const zaloConnId = randomUUID();
    const zaloOaId = `oa-${zaloConnId.slice(0, 8)}`;
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, $4, 'active', $5)`,
      [orgId, zaloConnId, zaloOaId, `OA ${label}`, owner],
    );

    const fbConnId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, $4, 'active', $5)`,
      [orgId, fbConnId, `fb-${fbConnId.slice(0, 8)}`, `Page ${label}`, owner],
    );

    const seedThread = async (opts: { provider: 'zalo_oa' | 'facebook_page'; userId: string; windowOpen: boolean; partyId?: string | null }) => {
      const connId = opts.provider === 'zalo_oa' ? zaloConnId : fbConnId;
      const scope = opts.provider === 'zalo_oa' ? zaloOaId : `fb-${fbConnId.slice(0, 8)}`;
      const identId = randomUUID();
      const convId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, account_scope, external_user_id, display_name, party_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [orgId, identId, opts.provider, scope, opts.userId, `User ${opts.userId}`, opts.partyId ?? null],
      );
      const windowUntil = opts.windowOpen ? new Date(Date.now() + 24 * 3_600_000) : new Date(Date.now() - 3_600_000);
      await rows(
        `INSERT INTO ludy_kernel.conversation
           (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, status, last_seq, last_inbound_at, last_message_at, reply_window_until, opened_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, $6, $7, 'new', 1, now() - interval '1 hour', now() - interval '1 hour', $8, now() - interval '1 hour')`,
        [orgId, convId, connId, opts.userId, identId, opts.partyId ?? null, opts.partyId ? 'person' : null, windowUntil],
      );
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted, author_identity_id)
         VALUES ($1, $2, $3, 'direct', 1, 'in', now() - interval '1 hour', now() - interval '1 hour', 'contact', 'Xin chao shop', true, $4)`,
        [orgId, convId, connId, identId],
      );
      return { convId, identId, connId };
    };

    const grant = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      if (kind === 'company') {
        const made = makeWakeSecret(vault, orgId, grantId);
        await rt.execute('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true }, { actor: asUser(owner), orgId });
      }
      return grantId;
    };

    const mcpActor = (grantId: string, scopes: string[] = ENGAGE_SCOPES, kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, admin, member, zaloConnId, fbConnId, seedThread, grant, mcpActor };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    const appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces Zalo OA active 48h window, fixed owner-configured card copy (human + Dy proposal), and reply_begin guard', async () => {
    const a = await setupOrg('CardSend');
    const openZalo = await a.seedThread({ provider: 'zalo_oa', userId: 'z-open-1', windowOpen: true });
    const closedZalo = await a.seedThread({ provider: 'zalo_oa', userId: 'z-closed-1', windowOpen: false });
    const openFb = await a.seedThread({ provider: 'facebook_page', userId: 'fb-open-1', windowOpen: true });

    // Owner configures custom fixed title & subtitle (member refused).
    await expect(
      rt.execute('kernel.conversation.zalo_share_info_setting_set', { title: CANARY_TITLE, subtitle: CANARY_PURPOSE }, { actor: asUser(a.member), orgId: a.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    const setting = await rt.execute<{ title: string; subtitle: string; isDefault: boolean }>(
      'kernel.conversation.zalo_share_info_setting_set',
      { title: CANARY_TITLE, subtitle: CANARY_PURPOSE },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(setting).toEqual({ title: CANARY_TITLE, subtitle: CANARY_PURPOSE, isDefault: false });

    // Human button succeeds inside Zalo OA 48h window and is refused outside window or on Facebook Page.
    const detailOpen = await rt.query<{ shareInfoAllowed?: boolean }>('kernel.conversation.get', { conversationId: openZalo.convId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailOpen.shareInfoAllowed).toBe(true);
    const detailClosed = await rt.query<{ shareInfoAllowed?: boolean }>('kernel.conversation.get', { conversationId: closedZalo.convId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailClosed.shareInfoAllowed).toBe(false);
    const detailFb = await rt.query<{ shareInfoAllowed?: boolean }>('kernel.conversation.get', { conversationId: openFb.convId }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailFb.shareInfoAllowed).toBe(false);

    await expect(rt.execute('kernel.conversation.request_info', { conversationId: closedZalo.convId }, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({
      code: 'REPLY_WINDOW_CLOSED',
      status: 409,
    });
    await expect(rt.execute('kernel.conversation.request_info', { conversationId: openFb.convId }, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({
      code: 'SHARE_INFO_NOT_SUPPORTED',
      status: 409,
    });

    // Multiline titles are refused so snapshotted `title\nsubtitle` copy can never split mid-title (#8183 B3).
    await expect(
      rt.execute('kernel.conversation.zalo_share_info_setting_set', { title: 'Line 1\nLine 2', subtitle: CANARY_PURPOSE }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toBeTruthy();

    const sent = await rt.execute<{ messageId: string; seq: number }>('kernel.conversation.request_info', { conversationId: openZalo.convId }, { actor: asUser(a.owner), orgId: a.orgId });
    // Editing settings after queueing does NOT alter the snapshotted card copy sent by reply_begin (#8183 B3 TOCTOU).
    await rt.execute(
      'kernel.conversation.zalo_share_info_setting_set',
      { title: 'Tiêu đề mới sau khi xếp hàng', subtitle: 'Mục đích mới sau khi xếp hàng' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const work = await worker.execute<{ action: string; shareInfoCard?: { title: string; subtitle: string } }>(
      'kernel.conversation.reply_begin',
      { messageId: sent.messageId },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(work.action).toBe('call');
    expect(work.shareInfoCard).toEqual({ title: CANARY_TITLE, subtitle: CANARY_PURPOSE });
    // Restore setting for the Dy approval card assertion below.
    await rt.execute('kernel.conversation.zalo_share_info_setting_set', { title: CANARY_TITLE, subtitle: CANARY_PURPOSE }, { actor: asUser(a.owner), orgId: a.orgId });

    // Dy proposal twin (`kernel.conversation.request_info_approved`): accepts only { conversationId }, never AI text;
    // inbox approval view reads owner-configured title & subtitle from DB; admin approves (four-eyes since owner granted).
    const grantId = await a.grant(ENGAGE_SCOPES, 'company');
    const proposed = await rt.execute<{ proposalId: string; status: string }>(
      'kernel.conversation.request_info_approved',
      { payload: { conversationId: openZalo.convId } },
      { actor: a.mcpActor(grantId), orgId: a.orgId },
    );
    expect(proposed.status).toBe('pending');
    const inboxItem = await rt.query<{ engage?: { about: Array<{ label: string; value: string }> } }>(
      'kernel.inbox.get',
      { id: proposed.proposalId },
      { actor: asUser(a.admin), orgId: a.orgId },
    );
    expect(inboxItem.engage?.about).toEqual(
      expect.arrayContaining([
        { label: 'shareInfoTitle', value: CANARY_TITLE },
        { label: 'shareInfoSubtitle', value: CANARY_PURPOSE },
      ]),
    );
    const approved = await rt.execute<{ messageId: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asMfa(a.admin), orgId: a.orgId },
    );
    expect(approved.messageId).toBeTruthy();

    // If the window closes before the worker calls reply_begin, reply_begin fails closed with REPLY_WINDOW_CLOSED.
    await rows("UPDATE ludy_kernel.conversation SET reply_window_until = now() - interval '1 minute' WHERE org_id = $1 AND id = $2", [a.orgId, openZalo.convId]);
    const expiredWork = await worker.execute<{ action: string; reason?: string }>(
      'kernel.conversation.reply_begin',
      { messageId: approved.messageId },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(expiredWork).toEqual({ action: 'none', reason: 'settled' });
    const failedRow = await rows<{ send_state: string; send_error_code: string }>(
      'SELECT send_state, send_error_code FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2',
      [a.orgId, approved.messageId],
    );
    expect(failedRow).toEqual([{ send_state: 'failed', send_error_code: 'REPLY_WINDOW_CLOSED' }]);
  });

  it('records Decree 13 consent, fills empty fields only, unlocks proven ZNS consent, handles pending phone safely, enforces wake/MCP/zero-PII/erasure invariants', async () => {
    const a = await setupOrg('ConsentA');
    const b = await setupOrg('ConsentB');

    await rt.execute('kernel.conversation.zalo_share_info_setting_set', { title: CANARY_TITLE, subtitle: CANARY_PURPOSE }, { actor: asUser(a.owner), orgId: a.orgId });

    // 1. Existing contact with empty phone/address gets filled and proven ZNS consent activates automatically.
    const emptyParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khách Trống SĐT', phone: null, email: null, address: null, taxCode: null, jobTitle: null, website: null },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const threadEmpty = await a.seedThread({ provider: 'zalo_oa', userId: 'z-empty-1', windowOpen: true, partyId: emptyParty.partyId });

    const ingested = await worker.execute<{ stored: boolean; duplicate: boolean; conversationId: string; partyId: string; pendingPhone: boolean }>(
      'kernel.conversation.zalo_share_info_ingest',
      {
        connectionId: a.zaloConnId,
        userId: 'z-empty-1',
        eventKey: 'zalo_submit:z-empty-1:1788300000000',
        sharedAt: new Date().toISOString(),
        name: CANARY_NAME,
        phone: CANARY_PHONE,
        address: CANARY_ADDRESS,
      },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(ingested).toEqual({ stored: true, duplicate: false, conversationId: threadEmpty.convId, partyId: emptyParty.partyId, pendingPhone: false });

    // Duplicate eventKey is idempotent.
    const dup = await worker.execute<{ stored: boolean; duplicate: boolean }>(
      'kernel.conversation.zalo_share_info_ingest',
      {
        connectionId: a.zaloConnId,
        userId: 'z-empty-1',
        eventKey: 'zalo_submit:z-empty-1:1788300000000',
        sharedAt: new Date().toISOString(),
        name: CANARY_NAME,
        phone: CANARY_PHONE,
        address: CANARY_ADDRESS,
      },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(dup).toMatchObject({ stored: false, duplicate: true });

    // Empty phone & address filled; existing non-empty name NOT overwritten (stored in pending_name).
    const partyAfterFill = (await rows<{ name: string; phone: string | null; address: string | null }>('SELECT name, phone, address FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [a.orgId, emptyParty.partyId]))[0];
    expect(partyAfterFill).toEqual({ name: 'Khách Trống SĐT', phone: CANARY_PHONE, address: CANARY_ADDRESS });

    // Proven ZNS consent (#8197/#8178) now resolves to proven: true, consentSource: 'zalo_share_info'.
    const znsConsent = await createDb(pools[1] as pg.Pool).transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_system_context(${a.orgId}::uuid)`.execute(trx);
      return resolvePartyZnsConsents({ trx, orgId: a.orgId }, [{ id: emptyParty.partyId, phone: CANARY_PHONE, erased_at: null }]);
    });
    expect(znsConsent.get(emptyParty.partyId)).toMatchObject({ proven: true, validPhone: true, consentSource: 'zalo_share_info' });

    // 2. Existing contact with DIFFERENT phone: NEVER silently overwritten; offered as pending_phone.
    const existingParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khách Có SĐT Cũ', phone: CANARY_PHONE_EXISTING, email: null, address: null, taxCode: null, jobTitle: null, website: null },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const threadExisting = await a.seedThread({ provider: 'zalo_oa', userId: 'z-existing-1', windowOpen: true, partyId: existingParty.partyId });
    const diffIngest = await worker.execute<{ stored: boolean; pendingPhone: boolean }>(
      'kernel.conversation.zalo_share_info_ingest',
      {
        connectionId: a.zaloConnId,
        userId: 'z-existing-1',
        eventKey: 'zalo_submit:z-existing-1:1788300001000',
        sharedAt: new Date().toISOString(),
        name: null,
        phone: CANARY_PHONE_ALT,
        address: null,
      },
      { actor: SYSTEM, orgId: a.orgId },
    );
    expect(diffIngest).toMatchObject({ stored: true, pendingPhone: true });
    const unchangedParty = (await rows<{ phone: string | null }>('SELECT phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [a.orgId, existingParty.partyId]))[0];
    expect(unchangedParty?.phone).toBe(CANARY_PHONE_EXISTING);

    // Human accepts suggested phone -> party.phone updates and pending_phone clears.
    const detailWithPending = await rt.query<{ shareConsent?: { id: string; pendingPhone: string | null; pendingPhoneStatus: string } | null }>(
      'kernel.conversation.get',
      { conversationId: threadExisting.convId },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(detailWithPending.shareConsent).toMatchObject({ pendingPhone: CANARY_PHONE_ALT, pendingPhoneStatus: 'pending' });
    await rt.execute(
      'kernel.conversation.share_phone_resolve',
      { consentId: detailWithPending.shareConsent!.id, action: 'accept' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const updatedParty = (await rows<{ phone: string | null }>('SELECT phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [a.orgId, existingParty.partyId]))[0];
    expect(updatedParty?.phone).toBe(CANARY_PHONE_ALT);

    // 3. MCP reads expose boolean hasShareConsent, NEVER purpose_text/proof text.
    const grantA = await a.grant(ENGAGE_SCOPES, 'company');
    const readOnlyA = await a.grant(['ludy.read'], 'company');
    const memberGrantA = await a.grant(['ludy.read'], 'member');
    const mcpConv = await rt.query<{ conversation: { contact: Record<string, unknown> } }>(
      'kernel.mcp.conversation',
      { conversationId: threadEmpty.convId },
      { actor: a.mcpActor(grantA), orgId: a.orgId },
    );
    expect(mcpConv.conversation.contact.hasShareConsent).toBe(true);
    expect(JSON.stringify(mcpConv)).not.toContain(CANARY_PURPOSE);

    const mcpParties = await rt.query<{ parties: Array<{ id: string; hasShareConsent: boolean }> }>(
      'kernel.mcp.parties',
      { limit: 20 },
      { actor: a.mcpActor(grantA), orgId: a.orgId },
    );
    expect(mcpParties.parties.find((p) => p.id === emptyParty.partyId)?.hasShareConsent).toBe(true);
    expect(JSON.stringify(mcpParties)).not.toContain(CANARY_PURPOSE);

    // 4. Wake read (`kernel.wake.contact_shares`) & wake feed (`engage.contact_shared`):
    //    company grant only, cross-org isolated, strictly ids + timestamp/date, zero PII.
    const wakeRead = await worker.query<EngageWakeContactShares>('kernel.wake.contact_shares', {}, { actor: a.mcpActor(grantA), orgId: a.orgId });
    expect(wakeRead.shares.length).toBeGreaterThanOrEqual(2);
    for (const s of wakeRead.shares) {
      expect(Object.keys(s).sort()).toEqual(['conversationId', 'partyId', 'shareId', 'sharedAt']);
    }
    const wakeStr = JSON.stringify(wakeRead);
    for (const secret of [CANARY_PHONE, CANARY_PHONE_ALT, CANARY_PHONE_EXISTING, CANARY_NAME, CANARY_ADDRESS, CANARY_PURPOSE]) {
      expect(wakeStr).not.toContain(secret);
    }
    await expect(worker.query('kernel.wake.contact_shares', {}, { actor: a.mcpActor(grantA), orgId: b.orgId })).rejects.toBeTruthy();
    await expect(rt.query('kernel.wake.contact_shares', {}, { actor: a.mcpActor(memberGrantA, ['ludy.read'], 'member'), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.wake.contact_shares', {}, { actor: asUser(a.owner), orgId: a.orgId })).rejects.toMatchObject({ status: 403 });

    const feed = engageWakeFeed(worker);
    expect(feed.types).toContain('engage.contact_shared');
    const items = await feed.read(
      { orgId: a.orgId, grantId: grantA, userId: a.owner },
      { kind: 'company', scopes: ENGAGE_SCOPES, appsOff: [], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 },
    );
    const sharedEvents = items.filter((i) => i.type === 'engage.contact_shared');
    expect(sharedEvents.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(sharedEvents[0]!.data).sort()).toEqual(['conversation_id', 'on', 'party_id']);
    const eventId = randomUUID();
    const body = wakeBody({ id: eventId, type: 'engage.contact_shared', created_at: new Date().toISOString(), org: a.orgId, grant: grantA, data: sharedEvents[0]!.data });
    const wClient = await asLogin('ludy_worker', 'test-worker-pw');
    try {
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]);
      const ok = await wClient.query<{ ok: boolean }>('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL) AS ok', [eventId, grantA, 'engage.contact_shared', body]);
      expect(ok.rows[0]?.ok).toBe(true);
      await wClient.query('SAVEPOINT sp_ro');
      const roId = randomUUID();
      const roBody = wakeBody({ id: roId, type: 'engage.contact_shared', created_at: new Date().toISOString(), org: a.orgId, grant: readOnlyA, data: sharedEvents[0]!.data });
      await expect(
        wClient.query('SELECT ludy_kernel.mcp_wake_enqueue($1::uuid, $2::uuid, $3::text, $4::jsonb, NULL)', [roId, readOnlyA, 'engage.contact_shared', roBody]),
      ).rejects.toThrow(/MCP_WAKE_SCOPE/);
      await wClient.query('ROLLBACK TO SAVEPOINT sp_ro');
      await wClient.query('ROLLBACK');
    } finally {
      await wClient.end();
    }

    // 5. Zero PII in audit_event and outbox_event across the org.
    const auditDump = JSON.stringify(await rows('SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1', [a.orgId]));
    const outboxDump = JSON.stringify(await rows('SELECT type, payload FROM ludy_kernel.outbox_event WHERE org_id = $1', [a.orgId]));
    for (const secret of [CANARY_PHONE, CANARY_PHONE_ALT, CANARY_NAME, CANARY_ADDRESS, CANARY_PURPOSE]) {
      expect(auditDump).not.toContain(secret);
      expect(outboxDump).not.toContain(secret);
    }

    // 6. Erasure: erasing the contact via personal_data.erase deletes shared values AND the Decree 13 consent record.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: CANARY_PHONE },
      { actor: asMfa(a.owner), orgId: a.orgId },
    );
    const consentAfterPartyErase = await rows('SELECT id FROM ludy_kernel.contact_share_consent WHERE org_id = $1 AND conversation_id = $2', [a.orgId, threadEmpty.convId]);
    expect(consentAfterPartyErase).toHaveLength(0);
    const mcpConvAfterErase = await rt.query<{ conversation: { contact: { hasShareConsent: boolean } } }>(
      'kernel.mcp.conversation',
      { conversationId: threadEmpty.convId },
      { actor: a.mcpActor(grantA), orgId: a.orgId },
    );
    expect(mcpConvAfterErase.conversation.contact.hasShareConsent).toBe(false);

    // Erasing the conversation contact cascades contact_share_consent too.
    await rt.execute(
      'kernel.conversation.erase_contact',
      { conversationId: threadExisting.convId, confirm: true },
      { actor: asMfa(a.owner), orgId: a.orgId },
    );
    const consentAfterConvErase = await rows('SELECT id FROM ludy_kernel.contact_share_consent WHERE org_id = $1 AND conversation_id = $2', [a.orgId, threadExisting.convId]);
    expect(consentAfterConvErase).toHaveLength(0);
  });

  it('refuses mutating an AI/grant-linked victim party or activating proven ZNS consent before a person confirms the link (#8183 B1)', async () => {
    const a = await setupOrg('GrantLinkGuard');
    const victimParty = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Victim Party AI Link', phone: null, email: null, address: null, taxCode: null, jobTitle: null, website: null },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    // Seed an unlinked Zalo OA thread, then simulate an AI grant linking it (`party_linked_by = 'grant'`, `identity.party_id = null`).
    const thread = await a.seedThread({ provider: 'zalo_oa', userId: 'z-grant-victim-1', windowOpen: true, partyId: null });
    await rows(
      `UPDATE ludy_kernel.conversation
          SET party_id = $1, party_linked_by = 'grant'
        WHERE org_id = $2 AND id = $3`,
      [victimParty.partyId, a.orgId, thread.convId],
    );

    const ingested = await worker.execute<{ stored: boolean; duplicate: boolean; conversationId: string; partyId: string | null; pendingPhone: boolean }>(
      'kernel.conversation.zalo_share_info_ingest',
      {
        connectionId: a.zaloConnId,
        userId: 'z-grant-victim-1',
        eventKey: 'zalo_submit:z-grant-victim-1:1788300099000',
        sharedAt: new Date().toISOString(),
        name: CANARY_NAME,
        phone: CANARY_PHONE_ALT,
        address: CANARY_ADDRESS,
      },
      { actor: SYSTEM, orgId: a.orgId },
    );
    // Consent row is recorded with party_id = null and shared values parked in pending_* only.
    expect(ingested).toEqual({ stored: true, duplicate: false, conversationId: thread.convId, partyId: null, pendingPhone: true });

    // Victim party was NOT mutated.
    const victimRow = (await rows<{ name: string; phone: string | null; address: string | null }>(
      'SELECT name, phone, address FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [a.orgId, victimParty.partyId],
    ))[0];
    expect(victimRow).toEqual({ name: 'Victim Party AI Link', phone: null, address: null });

    // conversation_identity.party_id was NOT stamped, and NO verified contact_point was created.
    const identRow = (await rows<{ party_id: string | null }>(
      'SELECT party_id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [a.orgId, thread.identId],
    ))[0];
    expect(identRow?.party_id).toBeNull();
    const cps = await rows('SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2', [a.orgId, victimParty.partyId]);
    expect(cps).toHaveLength(0);

    // Proven ZNS consent remains false for the victim party.
    const znsConsent = await createDb(pools[1] as pg.Pool).transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.enter_system_context(${a.orgId}::uuid)`.execute(trx);
      return resolvePartyZnsConsents({ trx, orgId: a.orgId }, [{ id: victimParty.partyId, phone: CANARY_PHONE_ALT, erased_at: null }]);
    });
    expect(znsConsent.get(victimParty.partyId)?.proven).toBe(false);

    // Accepting the pending phone is refused with CONVERSATION_LINK_UNCONFIRMED (409) until a person confirms the link.
    const consentRow = (await rows<{ id: string }>(
      'SELECT id FROM ludy_kernel.contact_share_consent WHERE org_id = $1 AND conversation_id = $2',
      [a.orgId, thread.convId],
    ))[0]!;
    await expect(
      rt.execute('kernel.conversation.share_phone_resolve', { consentId: consentRow.id, action: 'accept' }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'CONVERSATION_LINK_UNCONFIRMED', status: 409 });
  });
});
