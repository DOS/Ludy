// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 35D Slice 3 (#10898):
//   - Manager-only deterministic brief inputs query `projects.retainer.month_end_brief_inputs`
//     composing S1 (`month_end_console`) + S2 (`upcoming_inflows`) under strict caller RLS.
//   - RBAC: owner/admin and project-manager member receive `aiAllowed: true` scoped to managed retainers;
//     ordinary member and viewer receive `aiAllowed: false` (`aiState: 'forbidden'`, zero AI calls).
//   - Private-project isolation: project-manager member cannot see another manager's private retainer.
//   - Multi-currency separation (VND + USD), AR 131 already-invoiced exclusion, PII minimization
//     (zero client personal emails/owner names in payload), metered `@Vy` execution under
//     `'projects.retainer_month_end_brief'`, kill-switch (`'paused'`), and cross-org isolation.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zProjectRetainerMonthEndBriefResult } from '@ludy/kernel-contract';
import { reducedRateApplies } from '@ludy/l10n-vn';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectRetainerMonthEndBriefInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectRetainerMonthEndBrief,
  projectRetainerMonthEndBriefAi,
} from '../src/project-retainer-month-end-brief-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 35D Slice 3: Metered @Vy Month-End Retainer Brief on PG17 (#10898)', () => {
  const dbName = `ludy_test_w35d_s3_retainer_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(
      new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO),
    );

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('composes S1 + S2 under caller RLS, enforces manager-only RBAC, AR 131 exclusion, metered Vy brief, kill-switch, and cross-org isolation', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w35ds3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@example.com`,
      name: 'Nguyen Owner SecretName',
    });
    const projLead = await upsertIdentity(db, {
      issuer: 'w35ds3',
      subject: `lead-${tag}`,
      email: `lead-${tag}@example.com`,
      name: 'Le Lead SecretName',
    });
    const ordinaryMember = await upsertIdentity(db, {
      issuer: 'w35ds3',
      subject: `member-${tag}`,
      email: `member-${tag}@example.com`,
      name: 'Pham Member SecretName',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w35ds3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@example.com`,
      name: 'Vo Viewer SecretName',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w35ds3',
      subject: `other-${tag}`,
      email: `other-${tag}@example.com`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W35D S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W35D S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, projLead, ordinaryMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, {
        actor: asUser(uid),
        orgId: targetOrgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const clientPartyId = (
      await exec<{ partyId: string }>(owner, 'kernel.party.create', {
        kind: 'organization',
        name: 'SecretClient Corp',
        email: `secret-client-${tag}@example.com`,
      })
    ).partyId;

    // Determine current VN billing month from Postgres so elapsed-month & 30d inflows align deterministically.
    const { rows: clockRows } = await adminPool.query<{ today_vn: string; ym: string }>(
      `SELECT
         pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
         pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM') AS ym`,
    );
    const todayVn = clockRows[0]!.today_vn;
    const billingMonth = clockRows[0]!.ym;
    const startedAtIso = `${billingMonth}-01T03:00:00.000Z`;

    // 1) Over-serviced VND retainer owned by owner (org visibility), materialized & ready to propose billing.
    const { projectId: vndProjId } = await exec<{ projectId: string }>(
      owner,
      'projects.project.create',
      {
        name: 'Vận hành SME',
        visibility: 'org',
        clientPartyId,
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '800000',
      },
    );
    await exec(owner, 'projects.retainer.update_config', {
      projectId: vndProjId,
      cadence: 'monthly',
      hoursCap: '20',
      feeAmount: '15000000',
      feeCurrency: 'VND',
      autoRollover: true,
    });
    await exec(owner, 'projects.retainer.batch_month_end_rollover', {
      billingMonth,
      target: 'current_month',
      projectIds: [vndProjId],
    });
    await exec(owner, 'projects.time.log', {
      projectId: vndProjId,
      startedAt: startedAtIso,
      durationMinutes: 1500, // 25h > 20h cap (125% burn) -> labor cost 20,000,000 > 15,000,000 fee
      billable: true,
      costRate: '800000',
    });

    // 2) USD retainer owned by projLead (org visibility), unmaterialized cycle.
    const { projectId: usdProjId } = await exec<{ projectId: string }>(
      owner,
      'projects.project.create',
      {
        name: 'USD Retainer Advisory',
        visibility: 'org',
        ownerUserId: projLead,
        clientPartyId,
        billingMode: 'retainer',
        budgetCurrency: 'USD',
        defaultHourlyCostRate: '50',
      },
    );
    await exec(projLead, 'projects.retainer.update_config', {
      projectId: usdProjId,
      cadence: 'monthly',
      hoursCap: '30',
      feeAmount: '3000',
      feeCurrency: 'USD',
      autoRollover: false,
    });

    // 3) Private VND retainer owned by owner (strictly invisible to projLead).
    const { projectId: privProjId } = await exec<{ projectId: string }>(
      owner,
      'projects.project.create',
      {
        name: 'Secret Board Retainer',
        visibility: 'private',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
      },
    );
    await exec(owner, 'projects.retainer.update_config', {
      projectId: privProjId,
      cadence: 'monthly',
      hoursCap: '10',
      feeAmount: '25000000',
      feeCurrency: 'VND',
      autoRollover: false,
    });

    // 4) Already-invoiced milestone on vndProjId (must be excluded from S2 inflows to prevent AR 131 double-count).
    await adminPool.query(
      `INSERT INTO ludy_projects.project_milestone
         (org_id, project_id, name, status, sort_key, target_on, billing_due_on, billable_amount, billing_currency, billing_status, billed_amount)
       VALUES
         ($1, $2, 'Already Invoiced Milestone', 'completed', 'z9', $3::date, $3::date, 9000000, 'VND', 'invoiced', 9000000)`,
      [orgId, vndProjId, todayVn],
    );

    // Owner sees all 3 retainers across VND and USD, over-serviced vndProjId, collection bottlenecks, and excluded AR 131 count.
    const ownerInputs = await query<ProjectRetainerMonthEndBriefInputs>(
      owner,
      'projects.retainer.month_end_brief_inputs',
      { billingMonth },
    );
    expect(ownerInputs.aiAllowed).toBe(true);
    expect(ownerInputs.counts.totalProjects).toBe(3);
    expect(ownerInputs.counts.overServicedCount).toBeGreaterThanOrEqual(1);
    expect(ownerInputs.counts.excludedAlreadyInvoicedCount).toBeGreaterThanOrEqual(1);
    expect(ownerInputs.includesPrivateProjects).toBe(true);
    expect(ownerInputs.currencyTotals.map((c) => c.currency)).toEqual(['VND', 'USD']);
    expect(ownerInputs.overServicedRetainers.some((r) => r.projectId === vndProjId)).toBe(true);
    expect(ownerInputs.collectionBottlenecks.length).toBeGreaterThanOrEqual(2);
    // PII minimization: never leak client name/email or user secret names into brief inputs.
    const ownerJson = JSON.stringify(ownerInputs);
    expect(ownerJson).not.toContain('SecretClient Corp');
    expect(ownerJson).not.toContain(`secret-client-${tag}@example.com`);
    expect(ownerJson).not.toContain('Nguyen Owner SecretName');

    // Project manager member (projLead) sees ONLY usdProjId (never owner's org/private retainers).
    const leadInputs = await query<ProjectRetainerMonthEndBriefInputs>(
      projLead,
      'projects.retainer.month_end_brief_inputs',
      { billingMonth },
    );
    expect(leadInputs.aiAllowed).toBe(true);
    expect(leadInputs.counts.totalProjects).toBe(1);
    expect(leadInputs.includesPrivateProjects).toBe(false);
    expect(leadInputs.currencyTotals.map((c) => c.currency)).toEqual(['USD']);
    const leadJson = JSON.stringify(leadInputs);
    expect(leadJson).not.toContain('Secret Board Retainer');
    expect(leadJson).not.toContain('Vận hành SME');

    // Ordinary member & viewer are strictly denied (aiAllowed: false, empty risk lists, aiState: 'forbidden').
    for (const deniedUser of [ordinaryMember, viewer]) {
      const deniedInputs = await query<ProjectRetainerMonthEndBriefInputs>(
        deniedUser,
        'projects.retainer.month_end_brief_inputs',
        { billingMonth },
      );
      expect(deniedInputs.aiAllowed).toBe(false);
      expect(deniedInputs.counts.totalProjects).toBe(0);
      expect(deniedInputs.overServicedRetainers).toEqual([]);
      expect(deniedInputs.collectionBottlenecks).toEqual([]);
      const deniedBrief = await prepareProjectRetainerMonthEndBrief(
        projectRetainerMonthEndBriefAi(null, new DraftBudget()),
        orgId,
        deniedUser,
        deniedInputs,
        'vi',
      );
      expect(zProjectRetainerMonthEndBriefResult.parse(deniedBrief).aiState).toBe('forbidden');
    }

    // AI off still renders deterministic risk lists and actionable triggers.
    const offRes = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(null, new DraftBudget()),
      orgId,
      owner,
      ownerInputs,
      'vi',
    );
    expect(zProjectRetainerMonthEndBriefResult.parse(offRes).aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.overServicedRetainers.length).toBeGreaterThanOrEqual(1);
    expect(offRes.collectionBottlenecks.length).toBeGreaterThanOrEqual(1);

    // Metered @Vy AI call through InboxReader + withAiScope records feature 'projects.retainer_month_end_brief'.
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async (call) => {
        meteredFeatures.push(call.feature);
      },
      record: async () => {},
    };
    const fakeReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1', apiKey: 'test', model: 'test' },
      {
        projectRetainerMonthEndBrief: async () =>
          metered('projects.retainer_month_end_brief', async () => ({
            output: {
              summary: `Kỳ ${billingMonth} có ${ownerInputs.counts.totalProjects} dự án retainer cần theo dõi.`,
              riskCategories: [
                {
                  category: 'over_serviced' as const,
                  headline: 'Vượt định mức giờ',
                  detail: 'Vận hành SME cần rà soát định mức giờ tháng này.',
                },
              ],
              recommendedActions: [
                {
                  kind: 'review_project' as const,
                  projectId: vndProjId,
                  milestoneId: null,
                  label: 'Rà soát phạm vi',
                  reason: 'Vận hành SME đang vượt định mức giờ.',
                },
              ],
            },
            usage: { inputTokens: 100, outputTokens: 50 },
          })),
      },
    );

    const aiRes = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(
        {
          projectRetainerMonthEndBrief:
            fakeReader.projectRetainerMonthEndBrief.bind(fakeReader),
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter },
    );
    expect(meteredFeatures).toEqual(['projects.retainer_month_end_brief']);
    expect(zProjectRetainerMonthEndBriefResult.parse(aiRes).aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);

    // Budget exhaustion -> aiState: 'budget_exhausted'.
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(
        {
          projectRetainerMonthEndBrief:
            fakeReader.projectRetainerMonthEndBrief.bind(fakeReader),
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter: budgetMeter },
    );
    expect(budgetRes.aiState).toBe('budget_exhausted');
    expect(budgetRes.source).toBe('deterministic');

    // Org module kill-switch -> aiStopped: true -> aiState: 'paused'.
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'projects', 'wave35d s3 test', $2)`,
      [orgId, owner],
    );
    const pausedInputs = await query<ProjectRetainerMonthEndBriefInputs>(
      owner,
      'projects.retainer.month_end_brief_inputs',
      { billingMonth },
    );
    expect(pausedInputs.aiStopped).toBe(true);
    const pausedRes = await prepareProjectRetainerMonthEndBrief(
      projectRetainerMonthEndBriefAi(
        {
          projectRetainerMonthEndBrief:
            fakeReader.projectRetainerMonthEndBrief.bind(fakeReader),
        },
        new DraftBudget(),
      ),
      orgId,
      owner,
      pausedInputs,
      'vi',
      { meter },
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.source).toBe('deterministic');

    // Cross-org isolation: otherOrgOwner sees zero retainers from orgId.
    const otherInputs = await query<ProjectRetainerMonthEndBriefInputs>(
      otherOrgOwner,
      'projects.retainer.month_end_brief_inputs',
      { billingMonth },
      otherOrgId,
    );
    expect(otherInputs.counts.totalProjects).toBe(0);
    expect(otherInputs.currencyTotals).toEqual([]);
    expect(JSON.stringify(otherInputs)).not.toContain('Vận hành SME');
    expect(JSON.stringify(otherInputs)).not.toContain('USD Retainer Advisory');
  });

  it('excludes non-retainer and null-cadence projects, inherits VAT default from prior proposals, and exposes full rolloverTargetByProject beyond top-8 bottlenecks (#10975)', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w36e',
      subject: `owner-${tag}`,
      email: `owner-${tag}@example.com`,
      name: 'Owner Polish Test',
    });
    const { orgId } = await createOrg(rt, asUser(owner), `W36E Polish Org ${tag}`);

    const exec = <O>(cmd: string, input: unknown) =>
      rt.execute<O>(cmd, input, {
        actor: asUser(owner),
        orgId,
        idempotencyKey: randomUUID(),
      });
    const query = <O>(q: string, input: unknown = {}) =>
      rt.query<O>(q, input, { actor: asUser(owner), orgId });

    const { rows: clockRows } = await adminPool.query<{ today_vn: string; ym: string }>(
      `SELECT
         pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
         pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM') AS ym`,
    );
    const todayVn = clockRows[0]!.today_vn;
    const billingMonth = clockRows[0]!.ym;

    // 1) Non-retainer (fixed_fee) project with an accepted unbilled 30d milestone -> MUST be excluded from retainer bottlenecks.
    const { projectId: fixedProjId } = await exec<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Fixed Fee Website',
        visibility: 'org',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
      },
    );
    await adminPool.query(
      `INSERT INTO ludy_projects.project_milestone
         (org_id, project_id, name, status, sort_key, target_on, billing_due_on, billable_amount, billing_currency, billing_status)
       VALUES
         ($1, $2, 'Fixed Fee Phase 1', 'completed', 'a1', $3::date, $3::date, 50000000, 'VND', 'accepted')`,
      [orgId, fixedProjId, todayVn],
    );

    // 2) Retainer project with retainer_cadence = NULL and an accepted unbilled 30d milestone -> MUST be excluded from retainer bottlenecks & rolloverTargetByProject.
    const { projectId: nullCadenceProjId } = await exec<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Unconfigured Retainer',
        visibility: 'org',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
      },
    );
    await adminPool.query(
      `INSERT INTO ludy_projects.project_milestone
         (org_id, project_id, name, status, sort_key, target_on, billing_due_on, billable_amount, billing_currency, billing_status)
       VALUES
         ($1, $2, 'Null Cadence Milestone', 'completed', 'a1', $3::date, $3::date, 40000000, 'VND', 'accepted')`,
      [orgId, nullCadenceProjId, todayVn],
    );

    // 3) Configured retainer with prior approved billing proposal using VAT 0% -> inherits defaultVatRate: '0%'.
    const { projectId: vatZeroProjId } = await exec<{ projectId: string }>(
      'projects.project.create',
      {
        name: 'Export Software Retainer',
        visibility: 'org',
        billingMode: 'retainer',
        budgetCurrency: 'USD',
      },
    );
    await exec('projects.retainer.update_config', {
      projectId: vatZeroProjId,
      cadence: 'monthly',
      hoursCap: '40',
      feeAmount: '5000',
      feeCurrency: 'USD',
      autoRollover: false,
    });
    await exec('projects.retainer.batch_month_end_rollover', {
      billingMonth,
      target: 'current_month',
      projectIds: [vatZeroProjId],
    });
    const { rows: vatProjMilestones } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_projects.project_milestone WHERE org_id = $1 AND project_id = $2 LIMIT 1`,
      [orgId, vatZeroProjId],
    );
    const vatZeroMilestoneId = vatProjMilestones[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_projects.project_automation_proposal
         (org_id, project_id, action_type, status, title, payload, created_by)
       VALUES
         ($1, $2, 'create_milestone_invoice_draft', 'approved', 'Prior 0% export VAT invoice', '{"vatRate":"0%"}'::jsonb, $3)`,
      [orgId, vatZeroProjId, owner],
    );

    // 4) 9 additional unmaterialized monthly retainer projects (>8 bottleneck cap) to prove full rolloverTargetByProject map.
    const unmaterializedIds: string[] = [];
    for (let i = 1; i <= 9; i += 1) {
      const { projectId } = await exec<{ projectId: string }>('projects.project.create', {
        name: `Unmaterialized Retainer ${String(i).padStart(2, '0')}`,
        visibility: 'org',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
      });
      await exec('projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        hoursCap: '10',
        feeAmount: String(10_000_000 + i * 1_000_000),
        feeCurrency: 'VND',
        autoRollover: false,
      });
      unmaterializedIds.push(projectId);
    }

    const inputs = await query<ProjectRetainerMonthEndBriefInputs>(
      'projects.retainer.month_end_brief_inputs',
      { billingMonth },
    );

    // Non-retainer and null-cadence projects are completely excluded from bottlenecks & rolloverTargetByProject.
    expect(inputs.collectionBottlenecks.some((b) => b.projectId === fixedProjId)).toBe(false);
    expect(inputs.collectionBottlenecks.some((b) => b.projectId === nullCadenceProjId)).toBe(false);
    expect(inputs.rolloverTargetByProject[fixedProjId]).toBeUndefined();
    expect(inputs.rolloverTargetByProject[nullCadenceProjId]).toBeUndefined();

    // Prior 0% VAT proposal is inherited on the bottleneck and materialized project targets next_month.
    const vatZeroBottleneck = inputs.collectionBottlenecks.find(
      (b) => b.projectId === vatZeroProjId && b.milestoneId === vatZeroMilestoneId,
    );
    expect(vatZeroBottleneck?.defaultVatRate).toBe('0%');
    expect(inputs.rolloverTargetByProject[vatZeroProjId]).toBe('next_month');

    // Top-8 bottleneck cap holds while rolloverTargetByProject covers ALL 9 unmaterialized projects.
    expect(inputs.collectionBottlenecks).toHaveLength(8);
    const bottleneckProjIds = new Set(inputs.collectionBottlenecks.map((b) => b.projectId));
    const droppedFromTop8 = unmaterializedIds.filter((id) => !bottleneckProjIds.has(id));
    expect(droppedFromTop8.length).toBeGreaterThanOrEqual(1);
    for (const id of unmaterializedIds) {
      expect(inputs.rolloverTargetByProject[id]).toBe('current_month');
    }
  });

  it('exempts global orgs from the VN reduced-rate filter on saved 8% retainer defaults (#14183)', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w35d-vat',
      subject: `owner-${tag}`,
      email: `owner-${tag}@example.com`,
      name: 'Owner VAT Test',
    });

    const { orgId: vnOrgId } = await createOrg(rt, asUser(owner), `VN VAT Org ${tag}`);
    const { orgId: globalOrgId } = await createOrg(rt, asUser(owner), `Global VAT Org ${tag}`);
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET localization_pack = 'global' WHERE org_id = $1`,
      [globalOrgId],
    );

    const { rows: clockRows } = await adminPool.query<{ ym: string }>(
      `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM') AS ym`,
    );
    const billingMonth = clockRows[0]!.ym;

    const setupRetainerWithEightPct = async (targetOrgId: string, name: string) => {
      const exec = <O>(cmd: string, input: unknown) =>
        rt.execute<O>(cmd, input, {
          actor: asUser(owner),
          orgId: targetOrgId,
          idempotencyKey: randomUUID(),
        });
      const { projectId } = await exec<{ projectId: string }>('projects.project.create', {
        name,
        visibility: 'org',
        billingMode: 'retainer',
        budgetCurrency: 'USD',
      });
      await exec('projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        hoursCap: '20',
        feeAmount: '2500',
        feeCurrency: 'USD',
        autoRollover: false,
      });
      await exec('projects.retainer.batch_month_end_rollover', {
        billingMonth,
        target: 'current_month',
        projectIds: [projectId],
      });
      await adminPool.query(
        `INSERT INTO ludy_projects.project_automation_proposal
           (org_id, project_id, action_type, status, title, payload, created_by)
         VALUES
           ($1, $2, 'create_milestone_invoice_draft', 'approved', 'Prior 8% VAT invoice', '{"vatRate":"8%"}'::jsonb, $3)`,
        [targetOrgId, projectId, owner],
      );
      return projectId;
    };

    const vnProjectId = await setupRetainerWithEightPct(vnOrgId, 'VN 8pct Retainer');
    const globalProjectId = await setupRetainerWithEightPct(globalOrgId, 'Global 8pct Retainer');

    const [vnInputs, globalInputs] = await Promise.all([
      rt.query<ProjectRetainerMonthEndBriefInputs>(
        'projects.retainer.month_end_brief_inputs',
        { billingMonth },
        { actor: asUser(owner), orgId: vnOrgId },
      ),
      rt.query<ProjectRetainerMonthEndBriefInputs>(
        'projects.retainer.month_end_brief_inputs',
        { billingMonth },
        { actor: asUser(owner), orgId: globalOrgId },
      ),
    ]);

    const vnBottleneck = vnInputs.collectionBottlenecks.find((b) => b.projectId === vnProjectId);
    const globalBottleneck = globalInputs.collectionBottlenecks.find(
      (b) => b.projectId === globalProjectId,
    );

    expect(globalBottleneck?.defaultVatRate).toBe('8%');
    expect(vnBottleneck?.defaultVatRate).toBe(reducedRateApplies(vnInputs.asOfDate) ? '8%' : null);
  });
});
