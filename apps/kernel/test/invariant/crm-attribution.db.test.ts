// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Cross-Channel Attribution and Uy Monthly Brief (#12390, Wave F4):
//   1. Cross-org RLS isolation on ludy_crm.attribution_touch (Org B reads/updates/deletes 0 rows of Org A).
//   2. Immutability trigger enforcement: first-touch and deal-snapshot rows refuse UPDATE/DELETE under ludy_app/ludy_tenant
//      (ATTRIBUTION_FIRST_TOUCH_IMMUTABLE / ATTRIBUTION_DEAL_SNAPSHOT_IMMUTABLE).
//   3. Role authorization: viewer is refused (403 FORBIDDEN) on crm.attribution.brief_source while allowed on read-only crm.attribution.report.
//   4. All AI kill switches & budget meter gates enforced on crm.attribution.brief_source:
//      - global_kill_switch_on('ai')
//      - org kill_switch
//      - module 'crm' kill_switch
//      - module 'social' kill_switch
//      - conversation_setting.auto_draft = false
//      - ai_budget_exhausted (monthly spend cap reached)
//   5. PDPL subject erasure scrubs utm_*, source_ref_id, and referrer_host on ludy_crm.attribution_touch while preserving source_kind aggregates.
//   6. Org offboarding export (kernel.org.export.snapshot) streams crm.attribution_touch and ludy_kernel.org_purge deletes all rows cleanly.
// Part of the invariant suite: imports only package/app code under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, EmailTopic, PipelineStage } from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type AttributionBriefSourceOutput } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { emailSignupFormSubmit } from '../../src/email-signup.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

suite('CRM cross-channel attribution security invariants (#12390)', () => {
  const dbName = `ludy_test_crm_attr_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appDb: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const SYSTEM: Actor = { type: 'system', component: 'crm.attribution.inv' };

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(label: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${label}-${randomUUID().slice(0, 6)}@attr-inv.test`,
      name: `Chủ ${label}`,
    });
    const viewer = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `viewer-${label}-${randomUUID().slice(0, 6)}@attr-inv.test`,
      name: `Xem ${label}`,
    });
    const { orgId } = await createOrg(rt, asMfa(owner), `Công ty ${label}`);
    await withClient(adminUrl, async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`, [orgId, viewer]);
    });
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const email = `khach-${label.toLowerCase()}-${randomUUID().slice(0, 6)}@attr-inv.test`;
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: `Khách ${label}`, email, phone: '0289123456' },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    await workerRt.execute(
      'crm.attribution.record',
      {
        partyId: party.partyId,
        sourceKind: 'landing_page',
        sourceRefId: `lp-${label}`,
        utm_source: 'facebook',
        utm_medium: 'cpc',
        utm_campaign: `camp_${label.toLowerCase()}`,
        utm_content: 'ad_1',
        referrer_host: 'l.facebook.com',
      },
      { actor: SYSTEM, orgId, idempotencyKey: randomUUID() },
    );
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: party.partyId, title: `Deal ${label}`, amount: '10000000', expectedClose: null, stageId: openStage.id },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, viewer, partyId: party.partyId, email, dealId: deal.id };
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

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };
    appUrl = loginUrl(dbIds.role('app'), 'test-app-pw');
    workerUrl = loginUrl(dbIds.role('worker'), 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl }, dbIds);
    pools.push(appPool, workerPool);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const commands = [...kernelCommands, ...crmCommands, ...emailCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...emailQueries];
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 60_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces cross-org RLS isolation and first-touch / deal-snapshot immutability triggers', async () => {
    const orgA = await makeOrg('RlsA');
    const orgB = await makeOrg('RlsB');

    // Cross-org RLS: Org B session sees 0 rows belonging to Org A
    await withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgB.orgId, contextToken(orgB.owner, orgB.orgId)]);
      const seenA = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.attribution_touch WHERE org_id = $1`, [orgA.orgId]);
      expect(Number(seenA.rows[0]?.n ?? 0)).toBe(0);
      await c.query('ROLLBACK');
    });

    // Immutability triggers inside Org A: updating or deleting contact first-touch or deal snapshot fails closed
    await withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA.orgId, contextToken(orgA.owner, orgA.orgId)]);

      await c.query('SAVEPOINT sp_first');
      await expect(
        c.query(
          `UPDATE ludy_crm.attribution_touch SET utm_source = 'tampered'
           WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL AND touch_role = 'first'`,
          [orgA.orgId, orgA.partyId],
        ),
      ).rejects.toThrow(/ATTRIBUTION_FIRST_TOUCH_IMMUTABLE/);
      await c.query('ROLLBACK TO SAVEPOINT sp_first');

      await c.query('SAVEPOINT sp_deal');
      await expect(
        c.query(
          `UPDATE ludy_crm.attribution_touch SET utm_source = 'tampered'
           WHERE org_id = $1 AND deal_id = $2`,
          [orgA.orgId, orgA.dealId],
        ),
      ).rejects.toThrow(/ATTRIBUTION_DEAL_SNAPSHOT_IMMUTABLE/);
      await c.query('ROLLBACK TO SAVEPOINT sp_deal');

      await c.query('SAVEPOINT sp_del_first');
      await expect(
        c.query(
          `DELETE FROM ludy_crm.attribution_touch
           WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL AND touch_role = 'first'`,
          [orgA.orgId, orgA.partyId],
        ),
      ).rejects.toThrow(/ATTRIBUTION_TOUCH_DELETE_FORBIDDEN/);
      await c.query('ROLLBACK TO SAVEPOINT sp_del_first');

      await c.query('SAVEPOINT sp_del_deal');
      await expect(
        c.query(
          `DELETE FROM ludy_crm.attribution_touch
           WHERE org_id = $1 AND deal_id = $2`,
          [orgA.orgId, orgA.dealId],
        ),
      ).rejects.toThrow(/ATTRIBUTION_TOUCH_DELETE_FORBIDDEN/);
      await c.query('ROLLBACK TO SAVEPOINT sp_del_deal');

      await c.query('ROLLBACK');
    });
  });

  it('refuses viewers on crm.attribution.brief_source and enforces all AI kill switches + budget meter', async () => {
    const org = await makeOrg('KillSwitch');

    // Viewer can read report, but is strictly refused (403 FORBIDDEN) from triggering Uy brief source
    await expect(
      rt.query('crm.attribution.report', { days: 30, model: 'first' }, { actor: asMfa(org.viewer), orgId: org.orgId }),
    ).resolves.toMatchObject({ days: 30, model: 'first' });

    await expect(
      rt.query('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.viewer), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 } satisfies Partial<DomainError>);

    // Baseline: all switches off, budget available
    const baseline = await rt.query<AttributionBriefSourceOutput>(
      'crm.attribution.brief_source',
      { days: 30, model: 'first' },
      { actor: asMfa(org.owner), orgId: org.orgId },
    );
    expect(baseline.aiStopped).toBe(false);
    expect(baseline.aiAutoDraftOff).toBe(false);
    expect(baseline.aiBudgetSpent).toBe(false);

    // 1. Global AI kill switch (append-only via global_kill_switch_set)
    await withClient(adminUrl, async (c) => {
      await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'inv-test', 'test')`);
    });
    try {
      const res = await rt.query<AttributionBriefSourceOutput>(
        'crm.attribution.brief_source',
        { days: 30, model: 'first' },
        { actor: asMfa(org.owner), orgId: org.orgId },
      );
      expect(res.aiStopped).toBe(true);
    } finally {
      await withClient(adminUrl, async (c) => {
        await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'inv-test-done', 'test')`);
      });
    }

    // 2. Org-level kill switch
    await withClient(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'org', '*', 'inv-test', $2)`,
        [org.orgId, org.owner],
      );
    });
    expect(
      (await rt.query<AttributionBriefSourceOutput>('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.owner), orgId: org.orgId })).aiStopped,
    ).toBe(true);
    await withClient(adminUrl, async (c) => {
      await c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [org.orgId, org.owner]);
    });

    // 3. Module-level 'crm' kill switch
    await withClient(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'crm', 'inv-test', $2)`,
        [org.orgId, org.owner],
      );
    });
    expect(
      (await rt.query<AttributionBriefSourceOutput>('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.owner), orgId: org.orgId })).aiStopped,
    ).toBe(true);
    await withClient(adminUrl, async (c) => {
      await c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [org.orgId, org.owner]);
    });

    // 4. Module-level 'social' kill switch
    await withClient(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by) VALUES ($1, 'module', 'social', 'inv-test', $2)`,
        [org.orgId, org.owner],
      );
    });
    expect(
      (await rt.query<AttributionBriefSourceOutput>('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.owner), orgId: org.orgId })).aiStopped,
    ).toBe(true);
    await withClient(adminUrl, async (c) => {
      await c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [org.orgId, org.owner]);
    });

    // 5. conversation_setting.auto_draft = false
    await withClient(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [org.orgId],
      );
    });
    expect(
      (await rt.query<AttributionBriefSourceOutput>('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.owner), orgId: org.orgId })).aiAutoDraftOff,
    ).toBe(true);

    // 6. Monthly AI budget exhaustion (ludy_kernel.budget_policy hard_stop=true, monthly_limit=0)
    await withClient(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by)
         VALUES ($1, 'org', '*', '0', 80, true, $2)
         ON CONFLICT (org_id, scope, target) DO UPDATE SET monthly_limit = '0', hard_stop = true, updated_by = $2`,
        [org.orgId, org.owner],
      );
    });
    expect(
      (await rt.query<AttributionBriefSourceOutput>('crm.attribution.brief_source', { days: 30, model: 'first' }, { actor: asMfa(org.owner), orgId: org.orgId })).aiBudgetSpent,
    ).toBe(true);
  });

  it('exports crm.attribution_touch, scrubs UTM/referrer fields on PDPL erase while keeping source_kind, and purges cleanly via org_purge', async () => {
    const orgA = await makeOrg('PdplPurge');

    // Offboarding export streams crm.attribution_touch
    const exported: string[] = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'crm.attribution_touch' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        exported.push(...(raw as { lines: string[] }).lines);
      },
    );
    expect(exported.length).toBeGreaterThanOrEqual(4); // first + last for contact, first + last for deal snapshot

    // Non-owner (member) spoofing ludy.pdpl_erase GUC must be rejected by attribution_touch_immutable_guard.
    const member = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `member-spoof-${randomUUID().slice(0, 6)}@attr-inv.test`,
      name: 'Nhân viên không phải chủ',
    });
    await withClient(adminUrl, async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgA.orgId, member]);
    });
    await withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA.orgId, contextToken(member, orgA.orgId)]);
      await c.query(`SELECT pg_catalog.set_config('ludy.pdpl_erase', $1, true)`, [orgA.orgId]);
      await expect(
        c.query(
          `UPDATE ludy_crm.attribution_touch
             SET source_ref_id = NULL,
                 utm_source = NULL,
                 utm_medium = NULL,
                 utm_campaign = NULL,
                 utm_content = NULL,
                 referrer_host = NULL
           WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL AND touch_role = 'first'`,
          [orgA.orgId, orgA.partyId],
        ),
      ).rejects.toThrow(/ATTRIBUTION_FIRST_TOUCH_IMMUTABLE/);
      await c.query('ROLLBACK');
    });

    // Seed an unlinked (party_id IS NULL) web-chat conversation carrying the erased email in its attribution/body
    // to verify kernel.personal_data.erase scrubs unlinked conversations too, not only linked party conversations.
    const unlinkedConvId = randomUUID();
    const unlinkedEmail = `unlinked-${randomUUID().slice(0, 8)}@attr-inv.test`;
    await withClient(adminUrl, async (c) => {
      const connId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'web_chat', $3, 'Web Chat', 'active', $4)`,
        [orgA.orgId, connId, `wc-${connId}`, orgA.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, attribution)
         VALUES ($1, $2, $3, 'direct', $4, NULL, $5::jsonb)`,
        [
          orgA.orgId,
          unlinkedConvId,
          connId,
          `wc:${unlinkedConvId}`,
          JSON.stringify({ utmSource: 'facebook', utmCampaign: unlinkedEmail }),
        ],
      );
    });
    await rt.execute(
      'kernel.personal_data.erase',
      { value: unlinkedEmail },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await withClient(adminUrl, async (c) => {
      const row = (
        await c.query<{ attribution: unknown }>(`SELECT attribution FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          unlinkedConvId,
        ])
      ).rows[0];
      expect(row?.attribution).toBeNull();
    });

    // PDPL erase scrubs utm_* / source_ref_id / referrer_host while keeping source_kind intact
    await rt.execute(
      'kernel.personal_data.erase',
      { value: orgA.email },
      { actor: asMfa(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await withClient(adminUrl, async (c) => {
      const rows = (
        await c.query<{
          source_kind: string;
          source_ref_id: string | null;
          utm_source: string | null;
          utm_medium: string | null;
          utm_campaign: string | null;
          utm_content: string | null;
          referrer_host: string | null;
        }>(
          `SELECT source_kind, source_ref_id, utm_source, utm_medium, utm_campaign, utm_content, referrer_host
           FROM ludy_crm.attribution_touch WHERE org_id = $1 AND party_id = $2`,
          [orgA.orgId, orgA.partyId],
        )
      ).rows;
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const r of rows) {
        expect(r.source_kind).toBe('landing_page');
        expect(r.source_ref_id).toBeNull();
        expect(r.utm_source).toBeNull();
        expect(r.utm_medium).toBeNull();
        expect(r.utm_campaign).toBeNull();
        expect(r.utm_content).toBeNull();
        expect(r.referrer_host).toBeNull();
      }
    });

    // org_purge deletes ludy_crm.attribution_touch cleanly under worker role
    await withClient(adminUrl, async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * DAY),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 35 * DAY),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    await withClient(workerUrl, async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purged = await c.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.attribution_touch'] ?? 0)).toBeGreaterThanOrEqual(4);
      const rem = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_crm.attribution_touch WHERE org_id = $1`, [orgA.orgId]);
      expect(Number(rem.rows[0]?.n ?? 0)).toBe(0);
      await c.query('ROLLBACK');
    });
  });

  it('records email signup attribution inside ludy_email.signup_form_submit over ludy_app pool without enter_system_context failure (#12537)', async () => {
    const org = await makeOrg('EmailSignupAttr');
    const topic = await rt.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Bản tin ưu đãi', preferenceText: 'Nhận bản tin hàng tuần' },
      { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const slug = `attr-form-${randomUUID().slice(0, 8)}`;
    await rt.execute(
      'email.signup_form.create',
      {
        slug,
        title: 'Đăng ký nhận ưu đãi',
        topicId: topic.id,
        consentText: 'Tôi đồng ý nhận email tiếp thị.',
        doubleOptIn: false,
        enabled: true,
      },
      { actor: asMfa(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const leadEmail = `signup-attr-${randomUUID().slice(0, 8)}@attr-inv.test`;
    const submitted = await emailSignupFormSubmit(rt, {
      slug,
      email: leadEmail,
      name: 'Khách Đăng Ký',
      metaSha256: 'a'.repeat(64),
      publicUrl: 'https://ludy.test',
      utm: {
        utmSource: 'newsletter',
        utmMedium: 'email',
        utmCampaign: 'spring_launch',
        utmContent: 'cta_1',
        referrerHost: 'blog.example.com',
      },
    });
    expect(submitted).toEqual({ status: 'subscribed', doubleOptIn: false });

    const touches = await withClient(adminUrl, async (c) => {
      const party = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND lower(email) = $2 LIMIT 1',
        [org.orgId, leadEmail],
      );
      expect(party.rows).toHaveLength(1);
      const r = await c.query<{
        touch_role: string;
        source_kind: string;
        source_ref_id: string | null;
        utm_source: string | null;
        utm_medium: string | null;
        utm_campaign: string | null;
        utm_content: string | null;
        referrer_host: string | null;
      }>(
        `SELECT touch_role, source_kind, source_ref_id, utm_source, utm_medium, utm_campaign, utm_content, referrer_host
           FROM ludy_crm.attribution_touch
          WHERE org_id = $1 AND party_id = $2 AND deal_id IS NULL
          ORDER BY touch_role ASC`,
        [org.orgId, party.rows[0]!.id],
      );
      return r.rows;
    });

    expect(touches).toEqual([
      {
        touch_role: 'first',
        source_kind: 'email_campaign',
        source_ref_id: `form:${slug}`,
        utm_source: 'newsletter',
        utm_medium: 'email',
        utm_campaign: 'spring_launch',
        utm_content: 'cta_1',
        referrer_host: 'blog.example.com',
      },
      {
        touch_role: 'last',
        source_kind: 'email_campaign',
        source_ref_id: `form:${slug}`,
        utm_source: 'newsletter',
        utm_medium: 'email',
        utm_campaign: 'spring_launch',
        utm_content: 'cta_1',
        referrer_host: 'blog.example.com',
      },
    ]);

    // When CRM is turned off for the org, signup still succeeds and writes zero attribution_touch rows.
    await withClient(adminUrl, async (c) => {
      await c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm'] WHERE org_id = $1", [org.orgId]);
    });
    const crmOffEmail = `signup-crm-off-${randomUUID().slice(0, 8)}@attr-inv.test`;
    const crmOffRes = await emailSignupFormSubmit(rt, {
      slug,
      email: crmOffEmail,
      name: 'Khách CRM Tắt',
      metaSha256: 'b'.repeat(64),
      publicUrl: 'https://ludy.test',
      utm: { utmSource: 'facebook', utmMedium: null, utmCampaign: null, utmContent: null, referrerHost: null },
    });
    expect(crmOffRes).toEqual({ status: 'subscribed', doubleOptIn: false });
    await withClient(adminUrl, async (c) => {
      const n = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM ludy_crm.attribution_touch at
           JOIN ludy_kernel.party p ON p.org_id = at.org_id AND p.id = at.party_id
          WHERE at.org_id = $1 AND lower(p.email) = $2`,
        [org.orgId, crmOffEmail],
      );
      expect(Number(n.rows[0]?.n ?? 0)).toBe(0);
    });
  });
});
