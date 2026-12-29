// SPDX-License-Identifier: AGPL-3.0-only
// Product flow database tests for Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363) on PostgreSQL 17:
// verifies end-to-end deterministic multi-variant draft generation, owner VND decimal spend-cap clamping,
// saving through Runtime.execute with AI provenance metadata, and 1-tap approval proposal handoff.
// Security invariants (RLS isolation, viewer denial, cap privacy, AI budget/kill-switch, and A2 launch refusal)
// live in apps/kernel/test/invariant/ads-autopilot-draft.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdsCampaignDraftView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { runAdsAutopilotDraft } from '../src/ads-autopilot-draft-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Uy AI Ads Autopilot Slice 1 product flow on PostgreSQL (#13370)', () => {
  const dbName = `ludy_test_ads_autopilot_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, params)).rows);

  const person = async (name: string) =>
    (await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@ads-autopilot.test`,
      name: null,
    })) as string;

  async function seedOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Coffee SME ${randomUUID().slice(0, 6)}`);
    const connectionId = randomUUID();
    const accountId = randomUUID();
    const pageConnectionId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'meta_ads', $3, 'Meta Ads SME', 'active', $4),
              ($1, $5, 'facebook_page', $6, 'Trang Ca Phe Moc', 'active', $4)`,
      [orgId, connectionId, `act-${randomUUID().slice(0, 8)}`, owner, pageConnectionId, `page-${randomUUID().slice(0, 8)}`],
    );
    await rows(
      `INSERT INTO ludy_ads.ad_account
         (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone)
       VALUES ($1, $2, $3, 'meta_ads', $4, 'Tai khoan Meta SME', '2025-10-01', 'VND', 'Asia/Ho_Chi_Minh')`,
      [orgId, accountId, connectionId, `act-${randomUUID().slice(0, 8)}`],
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('ALTER TABLE ludy_ads.ad_account DISABLE TRIGGER switch_guard');
      await c.query('UPDATE ludy_ads.ad_account SET write_enabled = true WHERE org_id = $1 AND id = $2', [orgId, accountId]);
      await c.query('ALTER TABLE ludy_ads.ad_account ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('ALTER TABLE ludy_ads.ad_org_setting DISABLE TRIGGER switch_guard');
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false)', [orgId]);
      await c.query('ALTER TABLE ludy_ads.ad_org_setting ENABLE ALWAYS TRIGGER switch_guard');
      await c.query('COMMIT');
    });
    await rows(
      `INSERT INTO ludy_ads.ad_spend_cap (org_id, id, scope, period, amount, currency, set_by)
       VALUES ($1, $2, 'org', 'daily', '200000', 'VND', $4),
              ($1, $3, 'org', 'monthly', '5000000', 'VND', $4)`,
      [orgId, randomUUID(), randomUUID(), owner],
    );
    return { orgId, owner, accountId, pageConnectionId };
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
    appUrl = app.toString();
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    const registered = {
      commands: [...kernelCommands, ...adsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...adsQueries],
    };
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register(registered);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('clamps owner VND budget to org caps, saves multi-variant draft, and hands off 1-tap approval proposal', async () => {
    const orgA = await seedOrg();
    const actor = asUser(orgA.owner);

    // Monthly 5,000,000 / 31 = 161,290 (stricter than daily 200,000 and requested 350,000).
    const preview = await runAdsAutopilotDraft(
      { runtime: rt },
      { orgId: orgA.orgId, actor },
      {
        adAccountId: orgA.accountId,
        brief: 'Cà phê Arabica Đà Lạt rang mộc cho quán nhỏ tại Đà Nẵng',
        objective: 'traffic',
        dailyBudgetCap: '350000',
        totalBudgetCap: '3000000',
        durationDays: 7,
        destinationUrl: 'https://moc.example.com/arabica',
        language: 'vi',
        mode: 'deterministic',
      },
    );
    expect(preview.aiState).toBe('deterministic');
    expect(preview.deterministicFallback).toBe(true);
    expect(preview.variants).toHaveLength(3);
    expect(preview.dailyBudget).toBe('161290');
    expect(preview.maxSpend).toBe('1129030');
    expect(preview.plan.targeting?.locations[0]?.region).toBe('Đà Nẵng');

    const saved = await rt.execute<AdsCampaignDraftView>(
      'ads.campaign.draft_save',
      {
        adAccountId: orgA.accountId,
        plan: preview.plan,
        aiGeneratedFields: ['name', 'variants'],
      },
      { actor, orgId: orgA.orgId },
    );
    expect(saved.status).toBe('draft');
    expect(saved.origin).toBe('ai');
    expect(saved.aiFields).toEqual(['name', 'variants']);
    expect(saved.issues.filter((i) => i.severity === 'error')).toEqual([]);

    // A change of picture alone keeps the ad texts marked as drafted; a changed text does not (#13638).
    const resave = (variants: NonNullable<typeof preview.plan.variants>) =>
      rt.execute<AdsCampaignDraftView>(
        'ads.campaign.draft_save',
        { draftId: saved.id, adAccountId: orgA.accountId, plan: { ...preview.plan, variants } },
        { actor, orgId: orgA.orgId },
      );
    const drafted = preview.plan.variants ?? [];
    const pictureOnly = await resave(drafted.map((v) => ({ ...v, mediaFileId: null })));
    expect(pictureOnly.plan.variants?.[0]?.mediaFileId).toBeNull();
    expect(pictureOnly.aiFields).toEqual(['name', 'variants']);
    const reworded = await resave(drafted.map((v, i) => (i === 0 ? { ...v, headline: 'Cà phê mộc của quán' } : v)));
    expect(reworded.aiFields).toEqual(['name']);

    const requested = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'ads.campaign.launch', input: { draftId: saved.id } },
      { actor, orgId: orgA.orgId },
    );
    expect(requested.proposalId).toMatch(/^[0-9a-f-]{36}$/i);
  });
});
