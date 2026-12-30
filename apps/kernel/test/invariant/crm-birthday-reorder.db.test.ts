// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy, RBAC, PDPL, org_purge, offboarding export, suppression fail-closed,
// zero-PII wake/MCP, R2 proposal-only, voucher lock, and AI-off parity invariants for Customer Birthday Perks
// and Product Consumable Reorder Cadence (#12846, Wave I2).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EngageWakeLifecycleDue,
  LifecycleDueListResult,
  LifecycleIssueVoucherResult,
  McpLifecycleDueResult,
  PersonalDataErasure,
  PersonalDataResult,
  QuotePreset,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { lifecycleAi, suggestLifecycleBirthdayCampaignForOrg, suggestLifecycleMessageForParty } from '../../src/lifecycle-ai.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { crmLifecycleDueItems } from '../../src/mcp-wake-engage.ts';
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

const NAME_CANARY = 'BirthdaySecretCustomer12846';
const EMAIL_CANARY = 'bday-secret-12846@example.test';
const PHONE_CANARY = '0900000001';

function vietnamDateParts(offsetDays = 0): { year: number; month: number; day: number; iso: string } {
  const vnMs = Date.now() + 7 * 3600_000 + offsetDays * 86_400_000;
  const d = new Date(vnMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, iso };
}

suite('Customer Birthday Perks & Consumable Reorder Cadence Security Invariants (#12846)', () => {
  const dbName = `ludy_test_inv_lifecycle_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;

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
      issuer: 'inv-lifecycle-12846',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-lifecycle-12846',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Member ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-lifecycle-12846',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    const partyEmail = `${label}-${EMAIL_CANARY}`.toLowerCase();
    const otherEmail = `other-${label}@example.test`;
    const neverSubEmail = `neversub-${label}@example.test`;
    const { partyId, otherPartyId, neverSubPartyId } = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgId, member, viewer],
      );
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, $4)
         RETURNING id`,
        [orgId, `${NAME_CANARY}-${label}`, partyEmail, PHONE_CANARY],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0900000003')
         RETURNING id`,
        [orgId, `Other-${label}`, otherEmail],
      );
      const p3 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0900000004')
         RETURNING id`,
        [orgId, `NeverSub-${label}`, neverSubEmail],
      );
      const topic = await c.query<{ id: string }>(
        `INSERT INTO ludy_email.topic (org_id, name, preference_text, is_default, created_by)
         VALUES ($1::uuid, 'Birthday & Care', 'Lifecycle perks', true, $2::uuid)
         RETURNING id`,
        [orgId, owner],
      );
      for (const [pId, em] of [
        [p1.rows[0]!.id, partyEmail],
        [p2.rows[0]!.id, otherEmail],
      ] as const) {
        const cp = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust)
           VALUES ($1::uuid, $2::uuid, 'email', $3, 'user')
           RETURNING id`,
          [orgId, pId, em],
        );
        const ce = await c.query<{ id: string }>(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'opt_in', 'in_person', 'manual', '{"channel":"manual"}'::jsonb)
           RETURNING id`,
          [orgId, cp.rows[0]!.id, topic.rows[0]!.id],
        );
        await c.query(
          `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'subscribed', $4::uuid)`,
          [orgId, cp.rows[0]!.id, topic.rows[0]!.id, ce.rows[0]!.id],
        );
      }
      return { partyId: p1.rows[0]!.id, otherPartyId: p2.rows[0]!.id, neverSubPartyId: p3.rows[0]!.id };
    });
    return { orgId, owner, member, viewer, partyId, otherPartyId, neverSubPartyId, partyEmail };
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
    workerPool = createDbPool({ connectionString: workerUrl, max: 4 }, dbIds);

    const commands = [...kernelCommands, ...crmCommands, ...emailCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces cross-org RLS, REVOKE DELETE, RBAC, party-locked vouchers, and fail-closed suppression exclusion', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');
    const upcoming = vietnamDateParts(2);

    // Viewer cannot mutate birthday or lifecycle actions.
    await expect(
      rt.execute(
        'crm.party_profile.set',
        { partyId: orgA.partyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1995 },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner sets upcoming birthday on opted-in partyId AND on never-subscribed neverSubPartyId.
    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgA.partyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1995 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgA.neverSubPartyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1995 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    const dueA = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'birthday', birthdayWindow: 'upcoming_7d' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(dueA.items.length).toBe(1);
    const itemA = dueA.items[0]!;
    expect(itemA.partyId).toBe(orgA.partyId);

    // Never-subscribed contact is refused on direct send_reminder (opt-in consent required).
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        { partyId: orgA.neverSubPartyId, kind: 'birthday', cycleKey: itemA.cycleKey, dueOn: itemA.dueOn },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_NOT_SUBSCRIBED', status: 422 });

    // Viewer cannot issue voucher, snooze, or send reminder.
    await expect(
      rt.execute(
        'crm.lifecycle.issue_voucher',
        { partyId: itemA.partyId, kind: itemA.kind, cycleKey: itemA.cycleKey, dueOn: itemA.dueOn },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.execute(
        'crm.lifecycle.snooze',
        { partyId: itemA.partyId, kind: itemA.kind, cycleKey: itemA.cycleKey, dueOn: itemA.dueOn, days: 7 },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Issue single-use party-locked voucher in Org A (idempotent on repeat call).
    const v1 = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      { partyId: itemA.partyId, kind: itemA.kind, cycleKey: itemA.cycleKey, dueOn: itemA.dueOn, discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(v1.alreadyIssued).toBe(false);
    const v2 = await rt.execute<LifecycleIssueVoucherResult>(
      'crm.lifecycle.issue_voucher',
      { partyId: itemA.partyId, kind: itemA.kind, cycleKey: itemA.cycleKey, dueOn: itemA.dueOn, discountKind: 'percent', discountValue: '10' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(v2.alreadyIssued).toBe(true);
    expect(v2.promoCodeId).toBe(v1.promoCodeId);

    // Forged cycleKey (or non-current birthday year) is refused with LIFECYCLE_CYCLE_INVALID before creating extra vouchers or sends.
    await expect(
      rt.execute(
        'crm.lifecycle.issue_voucher',
        { partyId: itemA.partyId, kind: 'birthday', cycleKey: String(Number(itemA.cycleKey) + 1), dueOn: itemA.dueOn },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_CYCLE_INVALID', status: 422 });
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        { partyId: itemA.partyId, kind: 'birthday', cycleKey: `${itemA.cycleKey}-forged`, dueOn: itemA.dueOn },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_CYCLE_INVALID', status: 422 });

    // Promo code is locked to partyA: send_reminder for otherPartyId using v1.promoCodeId MUST fail.
    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgA.otherPartyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        {
          partyId: orgA.otherPartyId,
          kind: 'birthday',
          cycleKey: itemA.cycleKey,
          dueOn: itemA.dueOn,
          promoCodeId: v1.promoCodeId,
        },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'PROMO_PARTY_RESTRICTED', status: 422 });

    // Cross-org RLS isolation: Org B sees 0 lifecycle_reminder rows directly via ludy_app and cannot access Org A's due items.
    const appClient = await pool!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgB.owner, orgB.orgId);
      const rlsRows = await appClient.query(`SELECT id FROM ludy_crm.lifecycle_reminder WHERE org_id = $1::uuid`, [orgA.orgId]);
      expect(rlsRows.rowCount).toBe(0);
      await appClient.query('ROLLBACK');

      // REVOKE DELETE on ludy_crm.lifecycle_reminder under ludy_app.
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query(`DELETE FROM ludy_crm.lifecycle_reminder WHERE id = $1::uuid`, [v1.reminderId]),
      ).rejects.toThrow();
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // Suppression fail-closed: once email is suppressed in ludy_kernel.mail_suppression, party disappears from
    // due_list AND crm.lifecycle.send_reminder refuses with LIFECYCLE_EMAIL_SUPPRESSED.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1::uuid, ludy_kernel.mail_address_hash($2), 'all', 'manual')`,
        [orgA.orgId, orgA.partyEmail],
      ),
    );
    const dueAfterSuppress = await rt.query<LifecycleDueListResult>(
      'crm.lifecycle.due_list',
      { kind: 'birthday', birthdayWindow: 'upcoming_7d', includeActed: true },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(dueAfterSuppress.items.some((i) => i.partyId === orgA.partyId)).toBe(false);

    await expect(
      rt.execute(
        'crm.lifecycle.send_reminder',
        { partyId: itemA.partyId, kind: itemA.kind, cycleKey: itemA.cycleKey, dueOn: itemA.dueOn },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_EMAIL_SUPPRESSED', status: 422 });
  });

  it('enforces zero-PII wake/MCP reads, R2 proposal-only send twin, AI kill-switch fallback, PDPL find/erase, export, and org_purge', async () => {
    const orgA = await seedOrg('pdpl-a');
    const orgB = await seedOrg('pdpl-b');
    const upcoming = vietnamDateParts(1);

    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgA.partyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1992 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgB.partyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day, birthYear: 1993 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    // Create a consumable preset so we also verify zero-PII MCP/wake and export coverage.
    const presetA = await rt.execute<QuotePreset>(
      'crm.quote_preset.create',
      {
        name: 'Serum 30ml',
        description: 'Consumable serum 30ml',
        unit: 'chai',
        unitPrice: '450000',
        vatRate: '8%',
        reorderCycleDays: 30,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(presetA.reorderCycleDays).toBe(30);

    // Zero-PII wake query (`crm.wake.lifecycle_due`) and MCP read (`crm.mcp.lifecycle_due`).
    const grantId = randomUUID();
    const oauthGrantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'dy-client', 'Dy', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4::uuid, now(), now() + interval '30 days', $3::uuid, 'company', NULL)`,
        [orgA.orgId, grantId, orgA.owner, oauthGrantId],
      ),
    );
    const grantActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy-client', clientName: 'Dy', kind: 'company', scopes: ['ludy.read', 'ludy.engage.write'] },
    };
    const wake = await rt.query<EngageWakeLifecycleDue>(
      'crm.wake.lifecycle_due',
      {},
      { actor: grantActor, orgId: orgA.orgId },
    );
    expect(wake.items.length).toBe(1);
    const wakeJson = JSON.stringify(wake);
    expect(wakeJson).not.toContain(NAME_CANARY);
    expect(wakeJson).not.toContain(EMAIL_CANARY);
    expect(wakeJson).not.toContain(PHONE_CANARY);

    const mcpRead = await rt.query<McpLifecycleDueResult>(
      'crm.mcp.lifecycle_due',
      { kind: 'all', limit: 20 },
      { actor: grantActor, orgId: orgA.orgId },
    );
    expect(mcpRead.tainted).toBe(true);
    expect(mcpRead.birthdayCount).toBe(1);
    const mcpJson = JSON.stringify(mcpRead);
    expect(mcpJson).not.toContain(NAME_CANARY);
    expect(mcpJson).not.toContain(EMAIL_CANARY);
    expect(mcpJson).not.toContain(PHONE_CANARY);

    // R2 proposal-only tool (`ludy_crm_lifecycle_send_reminder`) creates a pending proposal, never sends immediately.
    // Also exercise the `ludy_crm_lifecycle_due` MCP wrapper (zero PII, contactPointId pinned) and verify the
    // worker-side SYSTEM `kernel.mail.suppressed_parties` post-filter catches suppressed contacts fail-closed.
    await rt.execute(
      'crm.party_profile.set',
      { partyId: orgA.otherPartyId, lifecycleStage: 'customer', birthMonth: upcoming.month, birthDay: upcoming.day },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1::uuid, ludy_kernel.mail_address_hash($2), 'all', 'manual')`,
        [orgA.orgId, 'other-pdpl-a@example.test'],
      ),
    );
    const tools = toolsFor(rt, grantActor, orgA.orgId, new DraftBudget(), new McpWriteBudget());
    const dueTool = tools.find((t) => t.name === 'ludy_crm_lifecycle_due');
    expect(dueTool).toBeDefined();
    const dueToolRes = (await dueTool!.read({ kind: 'all', limit: 20 })) as McpLifecycleDueResult;
    expect(dueToolRes.tainted).toBe(true);
    expect(dueToolRes.items.map((i) => i.partyId)).toContain(orgA.partyId);
    const dueToolJson = JSON.stringify(dueToolRes);
    expect(dueToolJson).not.toContain(NAME_CANARY);
    expect(dueToolJson).not.toContain(EMAIL_CANARY);
    expect(dueToolJson).not.toContain(PHONE_CANARY);

    const supCheck = await workerRt.query<{ suppressedPartyIds: string[] }>(
      'kernel.mail.suppressed_parties',
      { partyIds: [orgA.partyId, orgA.otherPartyId] },
      { actor: { type: 'system', component: 'mcp-wake-engage' }, orgId: orgA.orgId },
    );
    expect(supCheck.suppressedPartyIds).toEqual([orgA.otherPartyId]);

    const propTool = tools.find((t) => t.name === 'ludy_crm_lifecycle_send_reminder');
    expect(propTool).toBeDefined();
    const wakeItem = wake.items[0]!;
    const dueItem = dueToolRes.items.find((i) => i.partyId === orgA.partyId)!;
    expect(dueItem.contactPointId).toMatch(/^[0-9a-f-]{36}$/);

    // Verify crmLifecycleDueItems emits keys strictly matching mcp_wake_line_check regex.
    const wakeLineItems = crmLifecycleDueItems(wake);
    expect(wakeLineItems.length).toBe(1);
    expect(wakeLineItems[0]!.key).toMatch(
      /^engage_customer_lifecycle_due(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}:[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
    );

    const proposed = (await propTool!.read({
      partyId: wakeItem.partyId,
      contactPointId: dueItem.contactPointId,
      kind: wakeItem.kind,
      cycleKey: wakeItem.cycleKey,
      dueOn: wakeItem.dueOn,
    })) as { proposalId: string; status: string };
    expect(proposed.status).toBe('pending');

    // Verify approval card `about` resolves the exact pinned subscribed email (not a stale party.email).
    const inboxDetail = await rt.query<{ engage?: { about: Array<{ label: string; value: string }> } | null }>(
      'kernel.inbox.get',
      { id: proposed.proposalId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(inboxDetail.engage?.about.find((a) => a.label === 'partyEmail')?.value).toBe(orgA.partyEmail);

    // AI-off / kill-switch parity for metered Dy & Uy helpers (including live org & CRM module kill_switch rows).
    const aiOff = lifecycleAi(null, new DraftBudget());
    const msgFallback = await suggestLifecycleMessageForParty(rt, aiOff, orgA.orgId, asUser(orgA.owner), {
      partyId: orgA.partyId,
      kind: 'birthday',
      locale: 'vi',
    });
    expect(msgFallback.ai).toBe('off');
    expect(msgFallback.tainted).toBe(false);
    expect(msgFallback.body).toContain(NAME_CANARY);

    const campFallback = await suggestLifecycleBirthdayCampaignForOrg(rt, aiOff, orgA.orgId, asUser(orgA.owner), {
      // The birthdays are tomorrow's, which on a month's last day is in the next month, not the default one.
      month: upcoming.month,
      channel: 'email',
      locale: 'vi',
    });
    expect(campFallback.ai).toBe('off');
    expect(campFallback.tainted).toBe(false);
    expect(campFallback.eligibleCount).toBe(1);

    // Engage org-level and CRM module-level kill switches (`released_at IS NULL`) and verify source queries report aiBlocked = true.
    for (const [scope, target] of [
      ['org', '*'],
      ['module', 'crm'],
    ] as const) {
      const ksId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
           VALUES ($1::uuid, $2::uuid, $3, $4, 'invariant test', $5::uuid)`,
          [orgA.orgId, ksId, scope, target, orgA.owner],
        ),
      );
      const src = await rt.query<{ aiBlocked: boolean }>(
        'crm.lifecycle.suggest_message_source',
        { partyId: orgA.partyId, kind: 'birthday', locale: 'vi' },
        { actor: asUser(orgA.owner), orgId: orgA.orgId },
      );
      expect(src.aiBlocked, `kill_switch ${scope}/${target}`).toBe(true);
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $3::uuid WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA.orgId, ksId, orgA.owner],
        ),
      );
    }

    // Create a lifecycle_reminder row in Org A and Org B before export & purge checks.
    await rt.execute(
      'crm.lifecycle.snooze',
      { partyId: wakeItem.partyId, kind: wakeItem.kind, cycleKey: wakeItem.cycleKey, dueOn: wakeItem.dueOn, days: 7 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute(
      'crm.lifecycle.snooze',
      { partyId: orgB.partyId, kind: 'birthday', cycleKey: String(upcoming.year), dueOn: upcoming.iso, days: 7 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    // Offboarding export snapshot includes crm.party_profile birthday columns and crm.lifecycle_reminder rows.
    const exportedReminders: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.lifecycle_reminder' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedReminders.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedReminders.some((r) => r.party_id === orgA.partyId && r.kind === 'birthday')).toBe(true);

    const exportedProfiles: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.party_profile' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedProfiles.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(
      exportedProfiles.some(
        (r) => r.party_id === orgA.partyId && r.birth_month === upcoming.month && r.birth_day === upcoming.day,
      ),
    ).toBe(true);

    // PDPL find discovers birthday PII on party_profile and lifecycle_reminder rows; erase clears birthday columns
    // and rejects/blanks the pending crm.lifecycle.send_reminder_approved proposal via engage_proposal_erase_gone().
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: orgA.partyEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.party_profile.birth_month')).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_crm.lifecycle_reminder.due_on')).toBe(true);

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: orgA.partyEmail },
      { actor: asUser(orgA.owner, true), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.party_profile.birth_month' && e.rows >= 1)).toBe(true);
    expect(erased.erased.some((e) => e.column === 'ludy_crm.lifecycle_reminder.due_on' && e.rows >= 1)).toBe(true);

    const postErase = await admin(async (c) => {
      const prof = await c.query<{ birth_month: number | null; birth_day: number | null; birth_year: number | null }>(
        `SELECT birth_month, birth_day, birth_year FROM ludy_crm.party_profile WHERE org_id = $1::uuid AND party_id = $2::uuid`,
        [orgA.orgId, orgA.partyId],
      );
      const prop = await c.query<{ status: string; payload: Record<string, unknown> }>(
        `SELECT status, payload FROM ludy_kernel.proposal WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA.orgId, proposed.proposalId],
      );
      return { prof: prof.rows[0], propStatus: prop.rows[0]?.status, propPayload: prop.rows[0]?.payload };
    });
    expect(postErase.prof).toEqual({ birth_month: null, birth_day: null, birth_year: null });
    expect(postErase.propStatus).toBe('rejected');
    expect(postErase.propPayload).toEqual({ erased: true });

    // org_purge(30) deletes Org A's ludy_crm.lifecycle_reminder rows while keeping Org B's intact.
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
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.lifecycle_reminder'] ?? 0)).toBeGreaterThanOrEqual(1);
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
        `SELECT (SELECT count(*)::text FROM ludy_crm.lifecycle_reminder WHERE org_id = $1::uuid) AS a,
                (SELECT count(*)::text FROM ludy_crm.lifecycle_reminder WHERE org_id = $2::uuid) AS b`,
        [orgA.orgId, orgB.orgId],
      ),
    );
    expect(Number(remaining.rows[0]!.a)).toBe(0);
    expect(Number(remaining.rows[0]!.b)).toBe(1);
  });
});
