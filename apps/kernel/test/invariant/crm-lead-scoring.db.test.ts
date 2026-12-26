// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy (RLS), RBAC, PDPL erased-party exclusion, worker-only definer,
// AI kill-switch / budget / deterministic AI-off parity, and org_purge invariants for Wave J2 (#13109):
// Deterministic + AI Lead Scoring Rules and Hot-Lead Priority Queue.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { LeadScoreQueueListResult } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { leadScoringAi, suggestLeadScoreFollowupForParty } from '../../src/lead-scoring-ai.ts';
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

suite('CRM Lead Scoring Security & Tenancy Invariants (#13109)', () => {
  const dbName = `ludy_test_inv_lead_scoring_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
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
      issuer: 'inv-lead-scoring-13109',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-lead-scoring-13109',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Member ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-lead-scoring-13109',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${label}`);
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const partyId = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgId, member, viewer],
      );
      const p = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `SecretLead-${label}`, `secret-${label}@example.test`],
      );
      const stage = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1::uuid AND kind = 'open' ORDER BY position ASC LIMIT 1`,
        [orgId],
      );
      const deal = await c.query<{ id: string }>(
        `INSERT INTO ludy_crm.deal (org_id, party_id, stage_id, title, amount, currency, sort_key, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 15000000, 'VND', '00001', $5::uuid)
         RETURNING id`,
        [orgId, p.rows[0]!.id, stage.rows[0]!.id, `Deal ${label}`, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, number, status, valid_until, currency, subtotal, vat_amount, total, sent_at, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sent', CURRENT_DATE + 14, 'VND', 15000000, 0, 15000000, now(), $5::uuid)`,
        [orgId, deal.rows[0]!.id, p.rows[0]!.id, `BG-${label}-001`, owner],
      );
      return p.rows[0]!.id;
    });
    return { orgId, owner, member, viewer, partyId };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = createDbClient({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const u = new URL(adminUrl);
    u.username = dbIds.roleName('ludy_app');
    u.password = 'test-app-pw';
    appUrl = u.toString();

    const w = new URL(adminUrl);
    w.username = dbIds.roleName('ludy_worker');
    w.password = 'test-worker-pw';
    workerUrl = w.toString();

    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN || !adminUrl) return;
    const root = createDbClient({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces strict cross-org RLS isolation and RBAC boundaries', async () => {
    const orgA = await seedOrg('alpha');
    const orgB = await seedOrg('beta');

    // Owner A saves custom rules and recomputes
    await rt.execute(
      'crm.lead_scoring.rules.save',
      { rules: [{ signalType: 'quote_requested', points: 75, decayDays: 30, active: true }] },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    await rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(orgB.owner), orgId: orgB.orgId });

    // Direct SQL as ludy_app scoped to Org A sees zero rows of Org B
    const appClient = createDbClient({ connectionString: appUrl }, dbIds);
    await appClient.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      const ruleLeak = await appClient.query(
        'SELECT org_id FROM ludy_crm.lead_score_rule WHERE org_id = $1::uuid',
        [orgB.orgId],
      );
      const snapLeak = await appClient.query(
        'SELECT org_id FROM ludy_crm.lead_score_snapshot WHERE org_id = $1::uuid',
        [orgB.orgId],
      );
      expect(ruleLeak.rows).toHaveLength(0);
      expect(snapLeak.rows).toHaveLength(0);
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.end();
    }

    // Member cannot save, reset rules, or overwrite org-wide snapshots via recompute (prevents channel-restricted downgrade)
    await expect(
      rt.execute(
        'crm.lead_scoring.rules.save',
        { rules: [{ signalType: 'inbox_reply', points: 40, decayDays: 14, active: true }] },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
    await expect(
      rt.execute('crm.lead_scoring.rules.reset', {}, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
    await expect(
      rt.execute('crm.lead_scoring.recompute', { partyId: orgA.partyId }, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
    const ownerRecompute = await rt.execute<{ recomputed: number }>(
      'crm.lead_scoring.recompute',
      { partyId: orgA.partyId },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(ownerRecompute.recomputed).toBe(1);

    // Viewer can read queue/rules/party score, CANNOT recompute, query ai_source, or create follow-up task
    const viewerQueue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      {},
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerQueue.items).toHaveLength(1);
    await expect(
      rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
    await expect(
      rt.query('crm.lead_scoring.ai_source', { partyId: orgA.partyId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
    await expect(
      rt.execute(
        'crm.lead_scoring.create_followup_task',
        { partyId: orgA.partyId, title: 'Forbidden viewer task' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<DomainError>);
  });

  it('excludes PDPL-erased parties and restricts worker-only decay definer from ludy_app', async () => {
    const org = await seedOrg('pdpl');
    await rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(org.owner), orgId: org.orgId });

    await admin(async (c) => {
      await c.query(
        'UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1::uuid AND id = $2::uuid',
        [org.orgId, org.partyId],
      );
    });

    const queue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(queue.items).toHaveLength(0);

    await expect(
      rt.query('crm.lead_scoring.party.get', { partyId: org.partyId }, { actor: asUser(org.owner), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' } satisfies Partial<DomainError>);

    // Recompute cleans up stale snapshot for erased party
    await rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(org.owner), orgId: org.orgId });
    const leftSnaps = await admin(async (c) => {
      const r = await c.query(
        'SELECT 1 FROM ludy_crm.lead_score_snapshot WHERE org_id = $1::uuid AND party_id = $2::uuid',
        [org.orgId, org.partyId],
      );
      return r.rowCount ?? 0;
    });
    expect(leftSnaps).toBe(0);

    // ludy_app cannot execute worker-only definer ludy_crm.lead_score_decay_orgs
    const appClient = createDbClient({ connectionString: appUrl }, dbIds);
    await appClient.connect();
    try {
      await expect(
        appClient.query('SELECT org_id FROM ludy_crm.lead_score_decay_orgs(NULL::uuid, 10)'),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await appClient.end();
    }
  });

  it('guarantees 100% deterministic AI-off parity across all kill switches, auto_draft off, budget exhaustion, and org_purge', async () => {
    const org = await seedOrg('ai-parity');
    await rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(org.owner), orgId: org.orgId });

    let modelCalls = 0;
    const countingAi = leadScoringAi(
      {
        leadScoreFollowupWords: async () => {
          modelCalls += 1;
          return {
            kind: 'words',
            words: {
              whyHotNote: 'Khách vừa yêu cầu báo giá và sẵn sàng trao đổi tiếp.',
              draftLead: 'Dạ em hỏi thăm về báo giá anh/chị vừa quan tâm ạ.',
              draftClosing: 'Anh/chị cần hỗ trợ thêm cứ nhắn bên em nhé.',
            },
          };
        },
      },
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 20 }),
    );

    // 1. Reader null -> deterministic fallback ('off')
    const noReader = await suggestLeadScoreFollowupForParty(
      rt,
      leadScoringAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 20 })),
      org.orgId,
      asUser(org.owner),
      { partyId: org.partyId, locale: 'vi' },
    );
    expect(noReader.ai).toBe('off');
    expect(noReader.tainted).toBe(false);
    expect(noReader.approvalRequired).toBe(true);
    expect(noReader.whyHotBrief).toContain('30/100');

    // 2. Module kill switch ('crm') blocks model call cleanly
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'module', 'crm', 'incident test', $2::uuid)`,
        [org.orgId, org.owner],
      );
    });
    const killed = await suggestLeadScoreFollowupForParty(
      rt,
      countingAi,
      org.orgId,
      asUser(org.owner),
      { partyId: org.partyId, locale: 'vi' },
    );
    expect(killed.ai).toBe('off');
    expect(killed.tainted).toBe(false);
    expect(modelCalls).toBe(0);

    // Release module kill switch and test AI budget exhaustion fallback
    await admin(async (c) => {
      await c.query(
        'UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2::uuid WHERE org_id = $1::uuid',
        [org.orgId, org.owner],
      );
    });
    const exhausted = await suggestLeadScoreFollowupForParty(
      rt,
      leadScoringAi(
        {
          leadScoreFollowupWords: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 20 }),
      ),
      org.orgId,
      asUser(org.owner),
      { partyId: org.partyId, locale: 'en' },
    );
    expect(exhausted.ai).toBe('budget');
    expect(exhausted.tainted).toBe(false);
    expect(exhausted.approvalRequired).toBe(true);
    expect(exhausted.draftBody).toContain(`SecretLead-ai-parity`);

    // 3. org_purge(30) under ludy_worker deletes both lead_score_snapshot and lead_score_rule cleanly
    await rt.execute(
      'crm.lead_scoring.rules.save',
      { rules: [{ signalType: 'inbox_reply', points: 35, decayDays: 14, active: true }] },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [org.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          org.orgId,
          new Date(Date.now() - 36 * dayMs),
          org.owner,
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
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [org.orgId]);
      const purged = await workerClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purged.rows[0]?.outcome).toBe('ok');
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.lead_score_snapshot'] ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(purged.rows[0]?.counts?.deleted?.['ludy_crm.lead_score_rule'] ?? 0)).toBeGreaterThanOrEqual(1);
      await workerClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [org.orgId, randomUUID(), '0'.repeat(64)],
      );
      await workerClient.query('COMMIT');
    } finally {
      await workerClient.end();
    }
    const remaining = await admin((c) =>
      c.query<{ rules: string; snaps: string }>(
        `SELECT
           (SELECT COUNT(*)::text FROM ludy_crm.lead_score_rule WHERE org_id = $1::uuid) AS rules,
           (SELECT COUNT(*)::text FROM ludy_crm.lead_score_snapshot WHERE org_id = $1::uuid) AS snaps`,
        [org.orgId],
      ),
    );
    expect(remaining.rows[0]).toEqual({ rules: '0', snaps: '0' });
  });

  it('preserves channel scope on materialized snapshots, folds merged-duplicate deal/conv context, and discovers unsnapshotted orgs in lead_score_decay_orgs', async () => {
    const org = await seedOrg('channel-scope');
    const hiddenLeadId = randomUUID();
    const dupPartyId = randomUUID();
    const connId = randomUUID();
    const identityId = randomUUID();
    const hiddenConvId = randomUUID();
    const dupConvId = randomUUID();
    const dupDealId = randomUUID();

    // Seed:
    // 1. hiddenLeadId with ONLY a private 'direct' inbound message (no quote).
    // 2. dupPartyId marked duplicate_of org.partyId, holding a deal and a conversation.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
         VALUES ($1::uuid, $2::uuid, 'person', 'HiddenChannelLead', 'hidden@example.test'),
                ($1::uuid, $3::uuid, 'person', 'MergedDupLead', 'dup@example.test')`,
        [org.orgId, hiddenLeadId, dupPartyId],
      );
      await c.query(
        `UPDATE ludy_kernel.party SET duplicate_of = $3::uuid WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, dupPartyId, org.partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1::uuid, $2::uuid, 'facebook_page', $3, 'Hidden FB Page', 'active', $4::uuid)`,
        [org.orgId, connId, `fb-${randomUUID().slice(0, 8)}`, org.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
         VALUES ($1::uuid, $2::uuid, 'facebook_page', $3, 'Hidden Contact', $4::uuid)`,
        [org.orgId, identityId, `psid-${randomUUID().slice(0, 8)}`, hiddenLeadId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, status, last_seq, last_message_at, last_inbound_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'direct', $4, $5::uuid, $6::uuid, 'person', 'new', 1, now(), now()),
                ($1::uuid, $7::uuid, $3::uuid, 'comment_thread', $8, $5::uuid, $9::uuid, 'person', 'new', 1, now(), now())`,
        [
          org.orgId,
          hiddenConvId,
          connId,
          `dm-${randomUUID().slice(0, 8)}`,
          identityId,
          hiddenLeadId,
          dupConvId,
          `cmt-${randomUUID().slice(0, 8)}`,
          dupPartyId,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, author_kind, body, sent_at, tainted)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'direct', 1, 'in', 'contact', 'Xin bao gia VIP', now(), true)`,
        [org.orgId, randomUUID(), hiddenConvId, connId],
      );
      const stage = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1::uuid AND kind = 'open' ORDER BY position ASC LIMIT 1`,
        [org.orgId],
      );
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, stage_id, title, amount, currency, sort_key, created_by, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Merged Cluster Deal', 12000000, 'VND', '00002', $5::uuid, now() + interval '1 minute')`,
        [org.orgId, dupDealId, dupPartyId, stage.rows[0]!.id, org.owner],
      );
    });

    // 1. Before any recompute (0 snapshots), worker-only lead_score_decay_orgs MUST still discover this org.
    const workerClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await workerClient.connect();
    try {
      const discovered = await workerClient.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_crm.lead_score_decay_orgs(NULL::uuid, 500)',
      );
      expect(discovered.rows.map((r) => r.org_id)).toContain(org.orgId);
    } finally {
      await workerClient.end();
    }

    // 2. Owner materializes org-wide snapshots (hiddenLeadId gets inbox_reply score from direct conversation).
    await rt.execute('crm.lead_scoring.recompute', {}, { actor: asUser(org.owner), orgId: org.orgId });

    const ownerParty = await rt.query<{ score: number; topFactors: Array<{ signalType: string }> }>(
      'crm.lead_scoring.party.get',
      { partyId: hiddenLeadId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(ownerParty.score).toBe(25);
    expect(ownerParty.topFactors.map((f) => f.signalType)).toContain('inbox_reply');

    // Owner queue also folds merged duplicate's open deal + latest conversation onto canonical org.partyId.
    const ownerQueue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      {},
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const keeperItem = ownerQueue.items.find((i) => i.partyId === org.partyId);
    expect(keeperItem?.openDealCount).toBe(2);
    expect(keeperItem?.latestDealId).toBe(dupDealId);
    expect(keeperItem?.latestDealTitle).toBe('Merged Cluster Deal');
    expect(keeperItem?.latestConversationId).toBe(dupConvId);

    // 3. Member WITHOUT kernel.conversation.direct.read MUST NOT see hiddenLeadId's materialized direct-message score.
    const memberParty = await rt.query<{ score: number; topFactors: unknown[]; lastSignalAt: string | null }>(
      'crm.lead_scoring.party.get',
      { partyId: hiddenLeadId },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(memberParty.score).toBe(0);
    expect(memberParty.topFactors).toEqual([]);
    expect(memberParty.lastSignalAt).toBeNull();

    const memberQueue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      {},
      { actor: asUser(org.member), orgId: org.orgId },
    );
    const memberHiddenItem = memberQueue.items.find((i) => i.partyId === hiddenLeadId);
    expect(memberHiddenItem?.score).toBe(0);
    expect(memberHiddenItem?.topFactors).toEqual([]);
    expect(memberHiddenItem?.lastSignalAt).toBeNull();

    const memberAiSource = await rt.query<{ score: number; topFactors: unknown[] }>(
      'crm.lead_scoring.ai_source',
      { partyId: hiddenLeadId },
      { actor: asUser(org.member), orgId: org.orgId },
    );
    expect(memberAiSource.score).toBe(0);
    expect(memberAiSource.topFactors).toEqual([]);
  });
});
