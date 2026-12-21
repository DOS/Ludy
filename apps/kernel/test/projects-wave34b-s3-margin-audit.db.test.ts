// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 34B Slice 3 (#10694):
//   - Bounded manager-only query `projects.portfolio.margin_audit_inputs` reusing S1 profitability
//     & utilization calculations with strict VND/USD currency isolation and zero PII/UUIDs/notes.
//   - Anonymous `M1..M6` utilization hotspots (never leaking employee names, emails, or user UUIDs).
//   - #2604 private-project isolation (non-member owner/admin/lead never leaks private project data).
//   - Project-owner member sees only their managed projects; ordinary member & viewer denied
//     (`aiAllowed: false`, `aiState: 'forbidden'`, zero AI calls).
//   - Empty filter short-circuit (`aiState: 'empty'`, zero AI calls).
//   - AI-off deterministic VI/EN brief, metered AI-on via `withAiScope` under
//     `'projects.portfolio_margin_audit'` (zero PII in meter), `AiBudgetExhaustedError` -> `'budget'`,
//     org kill-switch -> `'paused'`, `DraftBudget` -> `'busy'`, and cross-org isolation.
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
import { zProjectPortfolioMarginAuditResult } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortfolioMarginAuditInputs,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectMarginAudit,
  projectMarginAuditAi,
} from '../src/project-margin-audit-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Projects Wave 34B Slice 3: Metered @Vy Margin Leak & Rate-Card Advisor on PG17 (#10694)', () => {
  const dbName = `ludy_test_w34b_s3_margin_audit_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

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

  it('enforces manager-only RBAC, #2604 private isolation, multi-currency bounds, anonymous M1..M6 hotspots, metered Vy audit, kill-switch/budget/busy states, and cross-org isolation', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@example.com`,
      name: 'Nguyen Owner SecretName',
    });
    const admin = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `admin-${tag}`,
      email: `admin-${tag}@example.com`,
      name: 'Tran Admin SecretName',
    });
    const projLead = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `lead-${tag}`,
      email: `lead-${tag}@example.com`,
      name: 'Le Lead SecretName',
    });
    const ordinaryMember = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `member-${tag}`,
      email: `member-${tag}@example.com`,
      name: 'Pham Member SecretName',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@example.com`,
      name: 'Vo Viewer SecretName',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w34bs3',
      subject: `other-${tag}`,
      email: `other-${tag}@example.com`,
      name: 'Other Org Owner',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W34B S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W34B S3 Other ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, projLead, ordinaryMember, viewer],
    );

    const exec = <O>(uid: string, cmd: string, input: unknown, targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor: asUser(uid), orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const clientMinhAn = (
      await exec<{ partyId: string }>(owner, 'kernel.party.create', {
        kind: 'organization',
        name: 'Công ty Minh An',
        taxCode: '0319000111',
        email: `minhan-${tag}@example.com`,
      })
    ).partyId;

    // 1) Over-serviced VND retainer project (owned by owner, org visibility):
    //    Fee = 15,000,000 VND, cap = 20h, billable time = 25h @ 800,000 cost = 20,000,000 labor cost -> negative margin
    //    Plus 3,000,000 VND billable unbilled expense -> unbilled WIP drain.
    const { projectId: vndRetainerId } = await exec<{ projectId: string }>(
      owner,
      'projects.project.create',
      {
        name: 'Gói bảo trì Minh An',
        visibility: 'org',
        clientPartyId: clientMinhAn,
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '800000',
      },
    );
    await exec(owner, 'projects.retainer.update_config', {
      projectId: vndRetainerId,
      cadence: 'monthly',
      hoursCap: '20',
      feeAmount: '15000000',
      feeCurrency: 'VND',
      autoRollover: true,
    });
    const vndTask = await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: vndRetainerId,
      title: 'Over-serviced maintenance',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.time.log', {
      projectId: vndRetainerId,
      taskId: vndTask.taskId,
      startedAt: '2026-05-05T02:00:00.000Z',
      durationMinutes: 1500, // 25h > 20h cap (125%) -> labor cost 20,000,000 VND
      billable: true,
      costRate: '800000',
    });
    await exec(owner, 'projects.expense.create', {
      projectId: vndRetainerId,
      category: 'contractor',
      title: 'Emergency patch',
      incurredOn: '2026-05-06',
      amount: '3000000',
      currency: 'VND',
      billable: true,
    });

    // 2) Healthy USD T&M project owned by projLead (org visibility):
    //    10h billable @ 150 USD rate (1,500 USD unbilled WIP), cost 50 USD -> 500 USD cost -> 1,000 USD profit (66.7%)
    const { projectId: usdTmId } = await exec<{ projectId: string }>(
      owner,
      'projects.project.create',
      {
        name: 'Advisory USD Sprint',
        visibility: 'org',
        ownerUserId: projLead,
        clientPartyId: clientMinhAn,
        billingMode: 'time_and_materials',
        budgetCurrency: 'USD',
        defaultHourlyCostRate: '50',
      },
    );
    await exec(projLead, 'projects.time.log', {
      projectId: usdTmId,
      startedAt: '2026-05-06T03:00:00.000Z',
      durationMinutes: 600, // 10h
      billable: true,
      hourlyRate: '150',
      costRate: '50',
    });

    // 3) Private EUR project created by admin (org owner/admin bypass private projects under ADR-0056,
    //    while non-member project-owner projLead is strictly isolated under #2604!).
    const { projectId: privateEurId } = await exec<{ projectId: string }>(
      admin,
      'projects.project.create',
      {
        name: 'Secret M&A Board Audit',
        visibility: 'private',
        billingMode: 'time_and_materials',
        budgetCurrency: 'EUR',
        defaultHourlyCostRate: '100',
      },
    );
    await exec(admin, 'projects.time.log', {
      projectId: privateEurId,
      startedAt: '2026-05-07T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '80',
      costRate: '100',
    });

    // Owner audit inputs for May 2026: under ADR-0056 org owner sees all 3 projects (VND, USD, EUR)
    // including private projects -> includesPrivateProjects = true, strictly separated by currency!
    const ownerInputs = await query<ProjectPortfolioMarginAuditInputs>(
      owner,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31' },
    );
    expect(ownerInputs.aiAllowed).toBe(true);
    expect(ownerInputs.includesPrivateProjects).toBe(true);
    expect(ownerInputs.counts.managedProjectCount).toBe(3);
    expect(ownerInputs.counts.overServicedRetainerCount).toBe(1);
    expect(ownerInputs.counts.unbilledWipProjectCount).toBe(3);
    expect(ownerInputs.currencyTotals.map((c) => c.currency)).toEqual(['VND', 'USD', 'EUR']);
    expect(ownerInputs.overServicedRetainers[0]?.projectName).toBe('Gói bảo trì Minh An');
    expect(ownerInputs.overServicedRetainers[0]?.retainerHoursUsedPct).toBe('125.0');

    // Zero PII, zero member names, zero emails, zero UUIDs in inputs JSON!
    const serializedInputs = JSON.stringify(ownerInputs);
    expect(serializedInputs).not.toContain('SecretName');
    expect(serializedInputs).not.toContain('@example.com');
    expect(UUID_RE.test(serializedInputs)).toBe(false);
    for (const h of ownerInputs.utilizationHotspots) {
      expect(h.memberLabel).toMatch(/^M[1-6]$/);
    }

    // Admin also sees private EUR project (includesPrivateProjects = true)
    const adminInputs = await query<ProjectPortfolioMarginAuditInputs>(
      admin,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31' },
    );
    expect(adminInputs.aiAllowed).toBe(true);
    expect(adminInputs.includesPrivateProjects).toBe(true);
    expect(adminInputs.counts.managedProjectCount).toBe(3);
    expect(adminInputs.currencyTotals.map((c) => c.currency)).toEqual(['VND', 'USD', 'EUR']);

    // Project-owner member (projLead) sees ONLY their managed USD project; NEVER sees private EUR project (#2604)!
    const leadInputs = await query<ProjectPortfolioMarginAuditInputs>(
      projLead,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31' },
    );
    expect(leadInputs.aiAllowed).toBe(true);
    expect(leadInputs.includesPrivateProjects).toBe(false);
    expect(leadInputs.counts.managedProjectCount).toBe(1);
    expect(leadInputs.currencyTotals.map((c) => c.currency)).toEqual(['USD']);
    const serializedLeadInputs = JSON.stringify(leadInputs);
    expect(serializedLeadInputs).not.toContain('Gói bảo trì Minh An');
    expect(serializedLeadInputs).not.toContain('Secret M&A Board Audit');
    expect(serializedLeadInputs).not.toContain('EUR');
    expect(serializedLeadInputs).not.toContain('SecretName');
    expect(serializedLeadInputs).not.toContain('@example.com');
    expect(UUID_RE.test(serializedLeadInputs)).toBe(false);

    // Ordinary non-managing member and viewer are strictly forbidden (zero AI spend, empty payload)
    let forbiddenAiCalls = 0;
    const countingAi = projectMarginAuditAi(
      {
        projectMarginAudit: async () => {
          forbiddenAiCalls += 1;
          throw new Error('must not be called');
        },
      },
      new DraftBudget(),
    );
    for (const deniedUid of [ordinaryMember, viewer]) {
      const deniedInputs = await query<ProjectPortfolioMarginAuditInputs>(
        deniedUid,
        'projects.portfolio.margin_audit_inputs',
        { fromOn: '2026-05-01', toOn: '2026-05-31' },
      );
      expect(deniedInputs.aiAllowed).toBe(false);
      expect(deniedInputs.currencyTotals).toEqual([]);
      const deniedRes = await prepareProjectMarginAudit(
        countingAi,
        orgId,
        deniedUid,
        deniedInputs,
        'vi',
      );
      expect(zProjectPortfolioMarginAuditResult.parse(deniedRes).aiState).toBe('forbidden');
      expect(deniedRes.source).toBe('deterministic');
      expect(deniedRes.tainted).toBe(false);
    }
    expect(forbiddenAiCalls).toBe(0);

    // Empty filter short-circuits with aiState='empty' and zero AI calls
    // (also verifies currency='EUR' cannot leak admin's private EUR project to projLead)
    const emptyInputs = await query<ProjectPortfolioMarginAuditInputs>(
      projLead,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31', currency: 'EUR' },
    );
    expect(emptyInputs.aiAllowed).toBe(true);
    expect(emptyInputs.includesPrivateProjects).toBe(false);
    expect(emptyInputs.counts.managedProjectCount).toBe(0);
    const emptyRes = await prepareProjectMarginAudit(
      countingAi,
      orgId,
      projLead,
      emptyInputs,
      'en',
    );
    expect(zProjectPortfolioMarginAuditResult.parse(emptyRes).aiState).toBe('empty');
    expect(forbiddenAiCalls).toBe(0);

    // AI-off deterministic VI & EN briefs
    const offVi = await prepareProjectMarginAudit(
      projectMarginAuditAi(null, new DraftBudget()),
      orgId,
      owner,
      ownerInputs,
      'vi',
    );
    expect(zProjectPortfolioMarginAuditResult.parse(offVi).aiState).toBe('off');
    expect(offVi.source).toBe('deterministic');
    expect(offVi.tainted).toBe(false);
    expect(offVi.markdown).toContain('VND');
    expect(offVi.markdown).toContain('USD');
    expect(offVi.markdown).not.toMatch(/[\u2013\u2014]/);

    const offEn = await prepareProjectMarginAudit(
      projectMarginAuditAi(null, new DraftBudget()),
      orgId,
      owner,
      ownerInputs,
      'en',
    );
    expect(zProjectPortfolioMarginAuditResult.parse(offEn).aiState).toBe('off');
    expect(offEn.markdown).toContain('VND');
    expect(offEn.markdown).toContain('USD');

    // AI-on metered path via InboxReader + withAiScope under 'projects.portfolio_margin_audit' (zero PII in meter)
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meteredFeatures.push(entry.feature);
        expect(JSON.stringify(entry)).not.toContain('Gói bảo trì Minh An');
        expect(JSON.stringify(entry)).not.toContain('Công ty Minh An');
        expect(JSON.stringify(entry)).not.toContain('SecretName');
      },
    };
    const fakeInboxReader = new InboxReader(
      { baseURL: 'http://localhost:0', apiKey: 'test', model: 'test-model' },
      {
        projectMarginAudit: async () =>
          metered('projects.portfolio_margin_audit', async () => ({
            output: {
              bullets: [
                'Danh mục có 3 dự án với 1 gói định kỳ vượt công và 3 dự án có doanh thu chưa xuất hóa đơn thuộc nhóm VND, USD và EUR.',
                'Gói bảo trì Minh An đã dùng 25/20 giờ (125%) với 3.000.000 VND chưa xuất hóa đơn cần rà soát lại hạn mức và đơn giá.',
              ],
            },
            usage: { inputTokens: 210, outputTokens: 95 },
          })),
      },
    );
    const aiRes = await prepareProjectMarginAudit(
      projectMarginAuditAi(
        { projectMarginAudit: fakeInboxReader.projectMarginAudit.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter },
    );
    expect(meteredFeatures).toEqual(['projects.portfolio_margin_audit']);
    expect(zProjectPortfolioMarginAuditResult.parse(aiRes).aiState).toBe('used');
    expect(aiRes.source).toBe('ai');
    expect(aiRes.tainted).toBe(true);

    // Budget exhaustion -> aiState='budget'
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await prepareProjectMarginAudit(
      projectMarginAuditAi(
        { projectMarginAudit: fakeInboxReader.projectMarginAudit.bind(fakeInboxReader) },
        new DraftBudget(),
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter: budgetMeter },
    );
    expect(budgetRes.aiState).toBe('budget');
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.tainted).toBe(false);

    // DraftBudget busy -> aiState='busy'
    const saturatedBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = saturatedBudget.take(orgId, owner);
    expect(held.allowed).toBe(true);
    const busyRes = await prepareProjectMarginAudit(
      projectMarginAuditAi(
        { projectMarginAudit: fakeInboxReader.projectMarginAudit.bind(fakeInboxReader) },
        saturatedBudget,
      ),
      orgId,
      owner,
      ownerInputs,
      'vi',
      { meter },
    );
    if (held.allowed) held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.source).toBe('deterministic');

    // Kill-switch active -> aiStopped: true -> aiState='paused'
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'projects', 'maintenance test', $2)`,
      [orgId, owner],
    );
    const pausedInputs = await query<ProjectPortfolioMarginAuditInputs>(
      owner,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31' },
    );
    expect(pausedInputs.aiStopped).toBe(true);
    const pausedRes = await prepareProjectMarginAudit(
      projectMarginAuditAi(
        { projectMarginAudit: fakeInboxReader.projectMarginAudit.bind(fakeInboxReader) },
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

    // Cross-org isolation: otherOrgOwner sees zero projects from orgId
    const otherInputs = await query<ProjectPortfolioMarginAuditInputs>(
      otherOrgOwner,
      'projects.portfolio.margin_audit_inputs',
      { fromOn: '2026-05-01', toOn: '2026-05-31' },
      otherOrgId,
    );
    expect(otherInputs.counts.managedProjectCount).toBe(0);
    expect(otherInputs.currencyTotals).toEqual([]);
    expect(JSON.stringify(otherInputs)).not.toContain('Gói bảo trì Minh An');
    expect(JSON.stringify(otherInputs)).not.toContain('Advisory USD Sprint');
  });
});
