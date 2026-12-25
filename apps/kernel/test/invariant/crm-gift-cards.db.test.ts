// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy, concurrency, RBAC, public-link, PDPL, org_purge, and MCP/R2 invariants
// for Digital Gift Cards and Prepaid Store Credit Wallets VND (#12629, Wave H3).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EngageWakeGiftCards,
  GiftCardDetail,
  GiftCardIssueResult,
  GiftCardLinkCreated,
  GiftCardRedeemResult,
  McpGiftCardsResult,
  PersonalDataErasure,
  PersonalDataResult,
  PipelineStage,
  Quote,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { giftCardView } from '../../src/gift-card-link.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { enterUser } from './fixtures/context-token.ts';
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

const INTERNAL_NOTE_CANARY = 'GiftCardStaffSecretNote12629';
const BUYER_EMAIL_CANARY = 'gift-buyer-secret-12629@example.com';
const BUYER_NAME_CANARY = 'GiftBuyerSecret12629';
const RECIPIENT_CANARY = 'RecipientSecret12629';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Digital Gift Cards & Store Credit Wallets Security Invariants (#12629)', () => {
  const dbName = `ludy_test_inv_gift_cards_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-gift-cards-12629',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-gift-cards-12629',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Member ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-gift-cards-12629',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Boutique ${label}`);
    const buyerEmail = `${label}-${BUYER_EMAIL_CANARY}`.toLowerCase();
    const { partyId, otherPartyId } = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgId, member, viewer],
      );
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `${BUYER_NAME_CANARY}-${label}`, buyerEmail],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0907654321')
         RETURNING id`,
        [orgId, `Other-${label}`, `other-${label}@example.test`],
      );
      return { partyId: p1.rows[0]!.id, otherPartyId: p2.rows[0]!.id };
    });
    return { orgId, owner, member, viewer, partyId, otherPartyId, buyerEmail };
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

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 10 }, dbIds);
    db = createDb(pool);

    const wUrl = new URL(adminUrl);
    wUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('prevents overdraw under concurrent redemptions via FOR UPDATE row lock and CHECK (balance_amount >= 0)', async () => {
    const org = await seedOrg('concurrent');
    const issued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '1000000', currency: 'VND', partyId: org.partyId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Fire 6 simultaneous 300,000 VND redemptions against a 1,000,000 VND card: at most 3 succeed (900,000 total, 100,000 left).
    const attempts = Array.from({ length: 6 }, (_, i) =>
      rt.execute<GiftCardRedeemResult>(
        'crm.gift_card.redeem',
        { giftCardId: issued.card.id, amount: '300000', note: `Race ${i}` },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    );
    const settled = await Promise.allSettled(attempts);
    const succeeded = settled.filter((r) => r.status === 'fulfilled');
    const failed = settled.filter((r) => r.status === 'rejected');
    expect(succeeded.length).toBe(3);
    expect(failed.length).toBe(3);

    // Balance matches exact sum of append-only ledger delta_amount and is strictly >= 0.
    const detail = await rt.query<GiftCardDetail>(
      'crm.gift_card.get',
      { giftCardId: issued.card.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(detail.card.balanceAmount).toBe('100000');
    expect(detail.ledger.length).toBe(4);
    const sumRes = await admin((c) =>
      c.query<{ sum: string }>(
        `SELECT sum(delta_amount)::text AS sum FROM ludy_crm.gift_card_ledger WHERE org_id = $1::uuid AND gift_card_id = $2::uuid`,
        [org.orgId, issued.card.id],
      ),
    );
    expect(Number(sumRes.rows[0]!.sum)).toBe(100000);
  });

  it('enforces append-only ledger, REVOKE DELETE, immutable fields, cross-org RLS, RBAC, and store_credit party binding', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');

    // Member and viewer cannot issue gift cards (owner/admin only).
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'gift_card', amount: '500000', currency: 'VND' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.gift_card.issue',
        { kind: 'gift_card', amount: '500000', currency: 'VND' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const credit = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'store_credit',
        amount: '800000',
        currency: 'VND',
        partyId: orgA.partyId,
        note: INTERNAL_NOTE_CANARY,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Member cannot void; viewer cannot redeem.
    await expect(
      rt.execute(
        'crm.gift_card.void',
        { giftCardId: credit.card.id, reason: 'Unauthorized void' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: credit.card.id, amount: '100000' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org isolation: Org B cannot read or mutate Org A's card.
    await expect(
      rt.query('crm.gift_card.get', { giftCardId: credit.card.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_NOT_FOUND', status: 404 });
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: credit.card.id, amount: '100000' },
        { actor: asUser(orgB.owner), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Store credit is strictly bound to its customer party on quotes.
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const dealOther = await rt.execute<{ id: string }>(
      'crm.deal.create',
      { title: 'Other party deal', stageId: openStage.id, partyId: orgA.otherPartyId, amount: '900000', currency: 'VND', expectedClose: '2027-07-01' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const quoteOther = await rt.execute<Quote>(
      'crm.quote.save',
      {
        dealId: dealOther.id,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Service', unit: 'goi', quantity: '1', unitPrice: '900000', vatRate: '0%' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await expect(
      rt.execute(
        'crm.gift_card.redeem',
        { giftCardId: credit.card.id, quoteId: quoteOther.id },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_PARTY_MISMATCH', status: 403 });

    // Direct SQL under ludy_app in user context refuses DELETE on gift_card, UPDATE/DELETE on gift_card_ledger,
    // immutable column edits, and negative balances.
    const appClient = await pool!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.orgId, orgA.owner);

      await expect(
        appClient.query('DELETE FROM ludy_crm.gift_card WHERE org_id = $1::uuid AND id = $2::uuid', [orgA.orgId, credit.card.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.orgId, orgA.owner);
      await expect(
        appClient.query("UPDATE ludy_crm.gift_card_ledger SET note = 'tampered' WHERE org_id = $1::uuid AND gift_card_id = $2::uuid", [orgA.orgId, credit.card.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.orgId, orgA.owner);
      await expect(
        appClient.query('DELETE FROM ludy_crm.gift_card_ledger WHERE org_id = $1::uuid AND gift_card_id = $2::uuid', [orgA.orgId, credit.card.id]),
      ).rejects.toThrow(/permission denied/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.orgId, orgA.owner);
      await expect(
        appClient.query('UPDATE ludy_crm.gift_card SET initial_amount = 9999999 WHERE org_id = $1::uuid AND id = $2::uuid', [orgA.orgId, credit.card.id]),
      ).rejects.toThrow(/GIFT_CARD_IMMUTABLE/);
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.orgId, orgA.owner);
      await expect(
        appClient.query('UPDATE ludy_crm.gift_card SET balance_amount = -1 WHERE org_id = $1::uuid AND id = $2::uuid', [orgA.orgId, credit.card.id]),
      ).rejects.toThrow(/check constraint/);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }
  });

  it('enforces public link SHA-256 storage, zero PII/UUID leakage, org_app_on(crm) gate, and uniform anti-enumeration', async () => {
    const org = await seedOrg('public-link');
    const issued = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        amount: '1000000',
        currency: 'VND',
        partyId: org.partyId,
        recipientLabel: RECIPIENT_CANARY,
        note: INTERNAL_NOTE_CANARY,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const link = await rt.execute<GiftCardLinkCreated>(
      'crm.gift_card.link_create',
      { giftCardId: issued.card.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const token = link.token;

    // Raw token NEVER appears in ludy_crm.gift_card or audit_event.
    const rawCheck = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM ludy_crm.gift_card WHERE org_id = $1::uuid AND token_sha256::text LIKE $2)
           + (SELECT count(*) FROM ludy_kernel.audit_event WHERE org_id = $1::uuid AND detail::text LIKE $2)
         )::text AS n`,
        [org.orgId, `%${token}%`],
      ),
    );
    expect(Number(rawCheck.rows[0]!.n)).toBe(0);

    // Public response leaks ZERO customer PII, ZERO internal notes, and ZERO internal UUIDs.
    const pub = await giftCardView(rt, { token });
    expect(pub).not.toBeNull();
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain(BUYER_NAME_CANARY);
    expect(serialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(serialized).not.toContain(INTERNAL_NOTE_CANARY);
    expect(serialized).not.toContain(org.orgId);
    expect(serialized).not.toContain(org.partyId);
    expect(serialized).not.toContain(issued.card.id);
    expect(serialized).not.toMatch(UUID_RE);

    // Switching off CRM for the org makes public view return uniform null (opaque 404).
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'crm') WHERE org_id = $1::uuid`, [org.orgId]),
    );
    expect(await giftCardView(rt, { token })).toBeNull();
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'crm') WHERE org_id = $1::uuid`, [org.orgId]),
    );
    expect(await giftCardView(rt, { token })).not.toBeNull();

    // Voided card returns uniform null on public link.
    await rt.execute('crm.gift_card.void', { giftCardId: issued.card.id, reason: 'Void test' }, { actor: asUser(org.owner), orgId: org.orgId });
    expect(await giftCardView(rt, { token })).toBeNull();
  });

  it('enforces zero-PII MCP read/wake, R2 Dy proposal approval gate, PDPL erasure, and org_purge', async () => {
    const orgA = await seedOrg('mcp-pdpl-a');
    const orgB = await seedOrg('mcp-pdpl-b');

    const cardA = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      {
        kind: 'gift_card',
        amount: '1000000',
        currency: 'VND',
        partyId: orgA.partyId,
        recipientLabel: RECIPIENT_CANARY,
        note: INTERNAL_NOTE_CANARY,
        expiresInDays: 5,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const cardALink = await rt.execute<GiftCardLinkCreated>(
      'crm.gift_card.link_create',
      { giftCardId: cardA.card.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const cardB = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', amount: '500000', currency: 'VND', partyId: orgB.partyId },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const grantId = randomUUID();
    const oauthGrantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'c-gc', 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4::uuid, now(), now() + interval '30 days', $3::uuid, 'company', NULL)`,
        [orgA.orgId, grantId, orgA.owner, oauthGrantId],
      ),
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'c-gc', clientName: 'Dy', kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'] },
    };

    // Zero-PII MCP read returns tainted: true and strips code, PII, and internal notes.
    const mcpRead = await rt.query<McpGiftCardsResult>('crm.mcp.gift_cards', {}, { actor: mcpActor, orgId: orgA.orgId });
    expect(mcpRead.tainted).toBe(true);
    expect(mcpRead.cards.length).toBe(1);
    const mcpSerialized = JSON.stringify(mcpRead);
    expect(mcpSerialized).not.toContain(cardA.card.code);
    expect(mcpSerialized).not.toContain(INTERNAL_NOTE_CANARY);
    expect(mcpSerialized).not.toContain(BUYER_NAME_CANARY);
    expect(mcpSerialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(mcpSerialized).not.toContain(RECIPIENT_CANARY);

    // Zero-PII wake read returns expiring card IDs only.
    const wakeRead = await rt.query<EngageWakeGiftCards>('crm.wake.gift_cards', {}, { actor: mcpActor, orgId: orgA.orgId });
    expect(wakeRead.cards.length).toBe(1);
    expect(wakeRead.cards[0]?.giftCardId).toBe(cardA.card.id);
    expect(JSON.stringify(wakeRead)).not.toContain(cardA.card.code);

    // Dy proposal tool creates a pending R2 proposal (never sends directly).
    const tool = toolsFor(rt, mcpActor, orgA.orgId, new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_crm_gift_card_send_expiry_reminder',
    );
    expect(tool).toBeDefined();
    const proposed = (await tool!.read({ giftCardId: cardA.card.id })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    // PDPL export includes gift card personal data; PDPL erasure scrubs recipient_label/note, revokes public link,
    // sets erased_at, and erases the pending expiry reminder proposal via engage_proposal_erase_gone.
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: orgA.buyerEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.gift_card.recipient_label')).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_crm.gift_card.note')).toBe(true);

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: orgA.buyerEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.gift_card.recipient_label' && e.rows >= 1)).toBe(true);

    const cardAfterErase = await admin((c) =>
      c.query<{ recipient_label: string | null; note: string | null; token_sha256: string | null; erased_at: Date | null }>(
        `SELECT recipient_label, note, token_sha256, erased_at FROM ludy_crm.gift_card WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA.orgId, cardA.card.id],
      ),
    );
    expect(cardAfterErase.rows[0]?.recipient_label).toBeNull();
    expect(cardAfterErase.rows[0]?.note).toBeNull();
    expect(cardAfterErase.rows[0]?.token_sha256).toBeNull();
    expect(cardAfterErase.rows[0]?.erased_at).not.toBeNull();
    expect(await giftCardView(rt, { token: cardALink.token })).toBeNull();

    // Link creation on erased gift card is refused.
    await expect(
      rt.execute<GiftCardLinkCreated>(
        'crm.gift_card.link_create',
        { giftCardId: cardA.card.id },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GIFT_CARD_NOT_FOUND', status: 404 });

    // org_purge(30) under ludy_worker deletes Org A's gift_card_ledger and gift_card while keeping Org B intact.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });
    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purged = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.gift_card_ledger'] ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.gift_card'] ?? 0)).toBe(1);
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      await workerClient.end();
    }

    const remaining = await admin((c) =>
      c.query<{ a: string; b: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.gift_card WHERE org_id = $1::uuid) AS a,
                (SELECT count(*)::text FROM ludy_crm.gift_card WHERE org_id = $2::uuid) AS b`,
        [orgA.orgId, orgB.orgId],
      ),
    );
    expect(Number(remaining.rows[0]!.a)).toBe(0);
    expect(Number(remaining.rows[0]!.b)).toBe(1);
    expect(cardB.card.id).toBeTruthy();

    // Viewer role never sees full redeemable bearer codes (masked as ••••-XXXX) and cannot brute-force codes via list search.
    const viewer = orgB.viewer;
    const prefixed = await rt.execute<GiftCardIssueResult>(
      'crm.gift_card.issue',
      { kind: 'gift_card', code: 'TET2027', amount: '500000', currency: 'VND', partyId: orgB.partyId },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    // Server always appends a 12-character (60-bit) CSPRNG base32 suffix even when a custom prefix is supplied.
    expect(prefixed.card.code).toMatch(/^TET2027-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const expectedMasked = `••••-${prefixed.card.code.slice(-4)}`;

    const viewerGet = await rt.query<{ card: { code: string } }>(
      'crm.gift_card.get',
      { giftCardId: prefixed.card.id },
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    expect(viewerGet.card.code).toBe(expectedMasked);
    expect(viewerGet.card.code).not.toBe(prefixed.card.code);

    const viewerList = await rt.query<{ cards: Array<{ id: string; code: string }> }>(
      'crm.gift_card.list',
      {},
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    const listedPrefixed = viewerList.cards.find((c) => c.id === prefixed.card.id);
    expect(listedPrefixed?.code).toBe(expectedMasked);

    // Search oracle guard: searching by raw code prefix/substring as viewer returns zero cards.
    const viewerSearchOracle = await rt.query<{ cards: Array<{ id: string }> }>(
      'crm.gift_card.list',
      { search: prefixed.card.code.slice(0, 12) },
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    expect(viewerSearchOracle.cards).toHaveLength(0);

    const viewerSummary = await rt.query<{ cards: Array<{ id: string; code: string }> }>(
      'crm.gift_card.party_summary',
      { partyId: orgB.partyId },
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    expect(viewerSummary.cards.find((c) => c.id === prefixed.card.id)?.code).toBe(expectedMasked);

    // Viewer also sees only masked giftCardCode on crm.sales_order.get and crm.sales_order.payment_info.
    const orderStages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });
    const orderOpenStage = orderStages.find((s) => s.kind === 'open')!;
    const dealB = await rt.execute<{ id: string }>(
      'crm.deal.create',
      { title: 'Viewer Mask Order Deal', stageId: orderOpenStage.id, partyId: orgB.partyId, amount: '900000', currency: 'VND', expectedClose: '2027-07-01' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    const directOrder = await rt.execute<{ id: string }>(
      'crm.sales_order.create_direct',
      {
        dealId: dealB.id,
        partyId: orgB.partyId,
        currency: 'VND',
        lines: [{ kind: 'item', description: 'Goi cham soc', unit: 'goi', quantity: '1', unitPrice: '900000', vatRate: '0%' }],
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    await rt.execute<GiftCardRedeemResult>(
      'crm.gift_card.redeem',
      { giftCardId: prefixed.card.id, salesOrderId: directOrder.id, amount: '200000' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    const viewerOrder = await rt.query<{ giftCardCode: string | null }>(
      'crm.sales_order.get',
      { orderId: directOrder.id },
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    expect(viewerOrder.giftCardCode).toBe(expectedMasked);
    const viewerPaymentInfo = await rt.query<{ giftCardCode: string | null }>(
      'crm.sales_order.payment_info',
      { orderId: directOrder.id },
      { actor: asUser(viewer), orgId: orgB.orgId },
    );
    expect(viewerPaymentInfo.giftCardCode).toBe(expectedMasked);
  });
});
