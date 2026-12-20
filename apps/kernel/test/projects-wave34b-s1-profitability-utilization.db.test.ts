// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 34B Slice 1 (#10621):
//   - Cross-project profitability (`projects.portfolio.profitability`) with decimal.js math,
//     anti-double-count billing-mode rules (fixed_fee, retainer, time_and_materials),
//     strict VND/USD multi-currency isolation per client and portfolio total, and manager-only RBAC
//   - #2604 private-project isolation (zero existence/amount oracle), LE task visibility EXISTS
//     check on time_entry, and cross-org tenancy isolation
//   - Team utilization (`projects.portfolio.utilization`) with HR-off VN holiday fallback,
//     HR-on approved leaves (full + fractional 0.5, pending ignored, org holiday override),
//     zero sensitive HR or financial field leakage, member scope isolation, and > 90-day rejection
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectPortfolioProfitabilityResult,
  zProjectPortfolioUtilizationResult,
  type HrOrgHolidayOverrideView,
  type HrSelfLeaveSubmitResult,
  type HrWritten,
  type ProjectMilestoneMutateResult,
  type ProjectPortfolioProfitabilityResult,
  type ProjectPortfolioUtilizationResult,
  type ProjectTimeMutateResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 34B Slice 1: Cross-Project Profitability, Client Margin & Team Utilization on PG17 (#10621)', () => {
  const dbName = `ludy_test_w34b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;

  const exec = <O>(orgId: string, uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid)) =>
    rt.execute<O>(cmd, input, { actor, orgId, idempotencyKey: randomUUID() });

  const query = <O>(orgId: string, uid: string, q: string, input: unknown = {}) =>
    rt.query<O>(q, input, { actor: asUser(uid), orgId });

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
      commands: [...kernelCommands, ...hrCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...projectsQueries],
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

  it('computes exact multi-currency profitability with anti-double-count billing modes, client rollups, and strict manager-only RBAC', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w34b',
      subject: `owner-${tag}`,
      email: `owner-${tag}@example.com`,
      name: 'Owner One',
    });
    const admin = await upsertIdentity(db, {
      issuer: 'w34b',
      subject: `admin-${tag}`,
      email: `admin-${tag}@example.com`,
      name: 'Admin One',
    });
    const projLead = await upsertIdentity(db, {
      issuer: 'w34b',
      subject: `lead-${tag}`,
      email: `lead-${tag}@example.com`,
      name: 'Project Lead',
    });
    const member = await upsertIdentity(db, {
      issuer: 'w34b',
      subject: `member-${tag}`,
      email: `member-${tag}@example.com`,
      name: 'Regular Member',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w34b',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@example.com`,
      name: 'Read Only Viewer',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W34B Profitability ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, projLead, member, viewer],
    );

    const clientAlpha = (
      await exec<{ partyId: string }>(orgId, owner, 'kernel.party.create', {
        kind: 'organization',
        name: 'Cong ty Alpha',
        taxCode: '0311111110',
        email: `alpha-${tag}@example.com`,
      })
    ).partyId;
    const clientBeta = (
      await exec<{ partyId: string }>(orgId, owner, 'kernel.party.create', {
        kind: 'organization',
        name: 'Cong ty Beta',
        taxCode: '0322222220',
        email: `beta-${tag}@example.com`,
      })
    ).partyId;

    // 1) Fixed-fee VND project for clientAlpha (owned by owner):
    //    - Invoiced milestone: 40,000,000 VND
    //    - Ready-for-acceptance milestone: 20,000,000 VND
    //    - 10h billable time @ 500,000 rate (MUST NOT double-count into fixed-fee revenue!), cost 300,000 -> 3,000,000 labor cost
    //    - 5h non-billable time using default cost 200,000 -> 1,000,000 labor cost
    //    - 5,000,000 VND billable unbilled expense + 1,000,000 VND non-billable expense
    const fixedProjId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Website Fixed Fee VND',
        clientPartyId: clientAlpha,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '100000000',
        defaultHourlyCostRate: '200000',
      })
    ).projectId;

    const ms1 = (
      await exec<ProjectMilestoneMutateResult>(orgId, owner, 'projects.milestone.create', {
        projectId: fixedProjId,
        name: 'Phase 1',
        billableAmount: '40000000',
        billingCurrency: 'VND',
        billingDueOn: '2026-05-10',
      })
    ).milestone.id;
    await exec(orgId, owner, 'projects.milestone.update', {
      projectId: fixedProjId,
      milestoneId: ms1,
      status: 'completed',
    });
    await exec(orgId, owner, 'projects.milestone.update_billing', {
      projectId: fixedProjId,
      milestoneId: ms1,
      billingStatus: 'accepted',
    });
    await exec(orgId, owner, 'projects.milestone.update_billing', {
      projectId: fixedProjId,
      milestoneId: ms1,
      billingStatus: 'invoiced',
      invoiceRef: 'INV-FF-001',
      billedAmount: '40000000',
    });

    const ms2 = (
      await exec<ProjectMilestoneMutateResult>(orgId, owner, 'projects.milestone.create', {
        projectId: fixedProjId,
        name: 'Phase 2',
        billableAmount: '20000000',
        billingCurrency: 'VND',
        billingDueOn: '2026-05-20',
      })
    ).milestone.id;
    await exec(orgId, owner, 'projects.milestone.update', {
      projectId: fixedProjId,
      milestoneId: ms2,
      status: 'completed',
    });

    await exec(orgId, owner, 'projects.time.log', {
      projectId: fixedProjId,
      startedAt: '2026-05-05T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '500000',
      costRate: '300000',
    });
    await exec(orgId, owner, 'projects.time.log', {
      projectId: fixedProjId,
      startedAt: '2026-05-06T02:00:00.000Z',
      durationMinutes: 300,
      billable: false,
    });
    await exec(orgId, owner, 'projects.expense.create', {
      projectId: fixedProjId,
      category: 'contractor',
      title: 'External design',
      incurredOn: '2026-05-06',
      amount: '5000000',
      currency: 'VND',
      billable: true,
    });
    await exec(orgId, owner, 'projects.expense.create', {
      projectId: fixedProjId,
      category: 'software',
      title: 'Staging hosting',
      incurredOn: '2026-05-06',
      amount: '1000000',
      currency: 'VND',
      billable: false,
    });

    // 2) T&M USD project for SAME clientAlpha (owned by projLead) -> verifies multi-currency client bucketing & member owner scope.
    const tmUsdProjId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Advisory T&M USD',
        ownerUserId: projLead,
        clientPartyId: clientAlpha,
        billingMode: 'time_and_materials',
        budgetCurrency: 'USD',
        budgetAmount: '5000',
        defaultHourlyCostRate: '40',
      })
    ).projectId;

    const tmEntry1 = await exec<ProjectTimeMutateResult>(orgId, projLead, 'projects.time.log', {
      projectId: tmUsdProjId,
      startedAt: '2026-05-07T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '100',
      costRate: '50',
    });
    await exec(orgId, projLead, 'projects.time.mark_billed', {
      projectId: tmUsdProjId,
      entryIds: [tmEntry1.entry.id],
      invoiceRef: 'INV-USD-001',
    });
    await exec(orgId, projLead, 'projects.time.log', {
      projectId: tmUsdProjId,
      startedAt: '2026-05-08T02:00:00.000Z',
      durationMinutes: 300,
      billable: true,
      hourlyRate: '100',
    });
    await exec(orgId, projLead, 'projects.expense.create', {
      projectId: tmUsdProjId,
      category: 'travel',
      title: 'Onsite workshop flight',
      incurredOn: '2026-05-08',
      amount: '900',
      currency: 'USD',
      billable: false,
    });

    // 3) Retainer VND project for clientBeta (owned by owner):
    //    - Retainer cap 20h, fee 30,000,000 VND
    //    - Invoiced retainer milestone 30,000,000 VND
    //    - 10h billable unbilled time @ 1,500,000 -> MUST NOT double-count into unbilledWip when retainer milestones exist!
    const retainerProjId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Monthly Retainer VND',
        clientPartyId: clientBeta,
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '250000',
      })
    ).projectId;
    await exec(orgId, owner, 'projects.retainer.update_config', {
      projectId: retainerProjId,
      hoursCap: '20.00',
      feeAmount: '30000000',
      feeCurrency: 'VND',
    });
    const retMs = (
      await exec<ProjectMilestoneMutateResult>(orgId, owner, 'projects.milestone.create', {
        projectId: retainerProjId,
        name: 'Retainer May 2026',
        billableAmount: '30000000',
        billingCurrency: 'VND',
        billingDueOn: '2026-05-31',
      })
    ).milestone.id;
    await exec(orgId, owner, 'projects.milestone.update', {
      projectId: retainerProjId,
      milestoneId: retMs,
      status: 'completed',
    });
    await exec(orgId, owner, 'projects.milestone.update_billing', {
      projectId: retainerProjId,
      milestoneId: retMs,
      billingStatus: 'accepted',
    });
    await exec(orgId, owner, 'projects.milestone.update_billing', {
      projectId: retainerProjId,
      milestoneId: retMs,
      billingStatus: 'invoiced',
      invoiceRef: 'INV-RET-001',
      billedAmount: '30000000',
    });
    // Mark collected and archive the milestone: archived billed/collected milestones must still count in revenue.
    await exec(orgId, owner, 'projects.milestone.update_billing', {
      projectId: retainerProjId,
      milestoneId: retMs,
      billingStatus: 'collected',
    });
    await exec(orgId, owner, 'projects.milestone.update', {
      projectId: retainerProjId,
      milestoneId: retMs,
      status: 'archived',
    });
    await exec(orgId, owner, 'projects.time.log', {
      projectId: retainerProjId,
      startedAt: '2026-05-10T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '1500000',
    });

    // 4) USD Retainer project whose budget_currency stayed at default 'VND' while retainer_fee_currency is 'USD'
    //    (verifies canonical retainer currency resolution and ensures VND time costRate is never mixed into USD!).
    const usdRetainerProjId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Global Retainer USD',
        clientPartyId: clientBeta,
        billingMode: 'retainer',
      })
    ).projectId;
    await exec(orgId, owner, 'projects.retainer.update_config', {
      projectId: usdRetainerProjId,
      hoursCap: '10.00',
      feeAmount: '2000',
      feeCurrency: 'USD',
    });
    const usdRetMs = (
      await exec<ProjectMilestoneMutateResult>(orgId, owner, 'projects.milestone.create', {
        projectId: usdRetainerProjId,
        name: 'Retainer USD May 2026',
        billableAmount: '2000',
        billingCurrency: 'USD',
        billingDueOn: '2026-05-25',
      })
    ).milestone.id;
    await exec(orgId, owner, 'projects.milestone.update', {
      projectId: usdRetainerProjId,
      milestoneId: usdRetMs,
      status: 'completed',
    });
    // Log 60m time with VND costRate 300,000 (because project.budget_currency is 'VND'):
    // MUST count logged minutes (60) without contaminating USD laborCostAmount (stays 0.0000).
    await exec(orgId, owner, 'projects.time.log', {
      projectId: usdRetainerProjId,
      startedAt: '2026-05-12T02:00:00.000Z',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '500000',
      costRate: '300000',
    });

    // Owner view: sees all 4 projects, strict VND + USD totals, 4 client-currency rollups.
    const ownerRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, owner, 'projects.portfolio.profitability', {}),
    );
    expect(ownerRes.canViewFinancials).toBe(true);
    expect(ownerRes.truncated).toBe(false);
    expect(ownerRes.projects).toHaveLength(4);

    // Multi-currency isolation: VND first, USD second (never summed together).
    expect(ownerRes.totalsByCurrency.map((t) => t.currency)).toEqual(['VND', 'USD']);
    const vndTotal = ownerRes.totalsByCurrency[0]!;
    expect(vndTotal).toMatchObject({
      currency: 'VND',
      projectCount: 2,
      billedRevenueAmount: '70000000.0000',
      unbilledWipAmount: '25000000.0000',
      recognizedRevenueAmount: '95000000.0000',
      laborCostAmount: '6500000.0000',
      directExpenseAmount: '6000000.0000',
      totalCostAmount: '12500000.0000',
      netProfitAmount: '82500000.0000',
      netMarginPct: '86.8',
      healthyCount: 2,
      negativeCount: 0,
    });
    const usdTotal = ownerRes.totalsByCurrency[1]!;
    expect(usdTotal).toMatchObject({
      currency: 'USD',
      projectCount: 2,
      billedRevenueAmount: '1000.0000',
      unbilledWipAmount: '2500.0000',
      recognizedRevenueAmount: '3500.0000',
      laborCostAmount: '700.0000',
      directExpenseAmount: '900.0000',
      totalCostAmount: '1600.0000',
      netProfitAmount: '1900.0000',
      netMarginPct: '54.3',
      healthyCount: 1,
      negativeCount: 1,
    });

    // Per-project exact anti-double-count assertions.
    const fixedRow = ownerRes.projects.find((p) => p.projectId === fixedProjId)!;
    expect(fixedRow).toMatchObject({
      currency: 'VND',
      billingMode: 'fixed_fee',
      billedRevenueAmount: '40000000.0000',
      unbilledWipAmount: '25000000.0000',
      recognizedRevenueAmount: '65000000.0000',
      laborCostAmount: '4000000.0000',
      directExpenseAmount: '6000000.0000',
      totalCostAmount: '10000000.0000',
      netProfitAmount: '55000000.0000',
      netMarginPct: '84.6',
      marginHealth: 'healthy',
      effectiveHourlyRate: '4333333',
      totalLoggedHours: '15.00',
    });

    const usdRow = ownerRes.projects.find((p) => p.projectId === tmUsdProjId)!;
    expect(usdRow).toMatchObject({
      currency: 'USD',
      billingMode: 'time_and_materials',
      billedRevenueAmount: '1000.0000',
      unbilledWipAmount: '500.0000',
      recognizedRevenueAmount: '1500.0000',
      totalCostAmount: '1600.0000',
      netProfitAmount: '-100.0000',
      netMarginPct: '-6.7',
      marginHealth: 'negative',
      effectiveHourlyRate: '100.00',
    });

    const retainerRow = ownerRes.projects.find((p) => p.projectId === retainerProjId)!;
    expect(retainerRow).toMatchObject({
      currency: 'VND',
      billingMode: 'retainer',
      contractBudgetAmount: '30000000.0000',
      billedRevenueAmount: '30000000.0000',
      unbilledWipAmount: '0.0000',
      recognizedRevenueAmount: '30000000.0000',
      laborCostAmount: '2500000.0000',
      netProfitAmount: '27500000.0000',
      retainerHoursCap: '20.00',
      retainerHoursUsedRatio: '0.50',
    });

    const usdRetainerRow = ownerRes.projects.find((p) => p.projectId === usdRetainerProjId)!;
    expect(usdRetainerRow).toMatchObject({
      currency: 'USD',
      billingMode: 'retainer',
      contractBudgetAmount: '2000.0000',
      unbilledWipAmount: '2000.0000',
      recognizedRevenueAmount: '2000.0000',
      laborCostAmount: '0.0000',
      totalLoggedMinutes: 60,
      marginHealth: 'healthy',
    });

    // Bounded date window (2026-05-01..2026-05-15) filters out late-May unbilled milestones (billingDueOn 2026-05-20 / 2026-05-25).
    const windowedRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, owner, 'projects.portfolio.profitability', {
        fromOn: '2026-05-01',
        toOn: '2026-05-15',
        currency: 'USD',
      }),
    );
    expect(windowedRes.projects.map((p) => p.projectId).sort()).toEqual([tmUsdProjId, usdRetainerProjId].sort());
    expect(windowedRes.projects.find((p) => p.projectId === usdRetainerProjId)?.unbilledWipAmount).toBe('0.0000');
    expect(windowedRes.projects.find((p) => p.projectId === tmUsdProjId)?.recognizedRevenueAmount).toBe('1500.0000');

    // Client rollups: clientAlpha and clientBeta each split strictly into VND and USD buckets.
    expect(ownerRes.clients).toHaveLength(4);
    const alphaVnd = ownerRes.clients.find((c) => c.clientPartyId === clientAlpha && c.currency === 'VND')!;
    const alphaUsd = ownerRes.clients.find((c) => c.clientPartyId === clientAlpha && c.currency === 'USD')!;
    expect(alphaVnd.recognizedRevenueAmount).toBe('65000000.0000');
    expect(alphaUsd.recognizedRevenueAmount).toBe('1500.0000');
    expect(alphaUsd.netProfitAmount).toBe('-100.0000');

    // Admin sees identical full portfolio.
    const adminRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, admin, 'projects.portfolio.profitability', {}),
    );
    expect(adminRes.canViewFinancials).toBe(true);
    expect(adminRes.projects).toHaveLength(4);

    // Project-owner member sees ONLY projects they own (tmUsdProjId).
    const leadRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, projLead, 'projects.portfolio.profitability', {}),
    );
    expect(leadRes.canViewFinancials).toBe(true);
    expect(leadRes.projects.map((p) => p.projectId)).toEqual([tmUsdProjId]);
    expect(leadRes.totalsByCurrency.map((t) => t.currency)).toEqual(['USD']);

    // Non-manager member receives strictly redacted empty response.
    const memberRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, member, 'projects.portfolio.profitability', {}),
    );
    expect(memberRes).toMatchObject({
      canViewFinancials: false,
      totalsByCurrency: [],
      clients: [],
      projects: [],
      truncated: false,
    });

    // Viewer receives strictly redacted empty response.
    const viewerRes = zProjectPortfolioProfitabilityResult.parse(
      await query<ProjectPortfolioProfitabilityResult>(orgId, viewer, 'projects.portfolio.profitability', {}),
    );
    expect(viewerRes).toMatchObject({
      canViewFinancials: false,
      totalsByCurrency: [],
      clients: [],
      projects: [],
      truncated: false,
    });

    // Window > 366 days is rejected.
    await expect(
      query(orgId, owner, 'projects.portfolio.profitability', {
        fromOn: '2025-01-01',
        toOn: '2026-01-10',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
  });

  it('enforces #2604 private-project isolation, LE task visibility EXISTS on time_entry, and cross-org tenancy isolation', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const ownerA = await upsertIdentity(db, {
      issuer: 'w34b-iso',
      subject: `ownerA-${tag}`,
      email: `owner-a-${tag}@example.com`,
      name: 'Org A Owner',
    });
    const leadA = await upsertIdentity(db, {
      issuer: 'w34b-iso',
      subject: `leadA-${tag}`,
      email: `lead-a-${tag}@example.com`,
      name: 'Org A Lead',
    });
    const leRestrictedLead = await upsertIdentity(db, {
      issuer: 'w34b-iso',
      subject: `leLead-${tag}`,
      email: `le-lead-${tag}@example.com`,
      name: 'LE Restricted Lead',
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'w34b-iso',
      subject: `ownerB-${tag}`,
      email: `owner-b-${tag}@example.com`,
      name: 'Org B Owner',
    });

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), `W34B Iso OrgA ${tag}`);
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), `W34B Iso OrgB ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgA, leadA, leRestrictedLead],
    );

    // Private project owned by ownerA (leadA is NOT a member).
    const privateProjId = (
      await exec<{ projectId: string }>(orgA, ownerA, 'projects.project.create', {
        name: 'Confidential M&A Project',
        visibility: 'private',
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '500000',
      })
    ).projectId;
    await exec(orgA, ownerA, 'projects.time.log', {
      projectId: privateProjId,
      startedAt: '2026-05-04T02:00:00.000Z',
      durationMinutes: 240,
      billable: true,
      hourlyRate: '2000000',
    });

    // Public project owned by leadA so leadA is a manager.
    const leadPublicProjId = (
      await exec<{ projectId: string }>(orgA, ownerA, 'projects.project.create', {
        name: 'Lead Public Project',
        ownerUserId: leadA,
        visibility: 'org',
      })
    ).projectId;
    await exec(orgA, leadA, 'projects.time.log', {
      projectId: leadPublicProjId,
      startedAt: '2026-05-04T03:00:00.000Z',
      durationMinutes: 120,
      billable: true,
      hourlyRate: '300000',
    });

    // Outsider leadA cannot see privateProjId in profitability or utilization, and projectId filter returns 404.
    const leadProf = await query<ProjectPortfolioProfitabilityResult>(orgA, leadA, 'projects.portfolio.profitability', {});
    expect(leadProf.projects.map((p) => p.projectId)).toEqual([leadPublicProjId]);

    const leadUtil = await query<ProjectPortfolioUtilizationResult>(orgA, leadA, 'projects.portfolio.utilization', {
      fromOn: '2026-05-04',
      toOn: '2026-05-08',
    });
    const allBreakdownProjectIds = leadUtil.members.flatMap((m) => m.projectBreakdown.map((b) => b.projectId));
    expect(allBreakdownProjectIds).not.toContain(privateProjId);

    await expect(
      query(orgA, leadA, 'projects.portfolio.utilization', {
        fromOn: '2026-05-04',
        toOn: '2026-05-08',
        projectId: privateProjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org tenancy isolation: Org B cannot see Org A's projects or pass Org A's projectId.
    const orgBProf = await query<ProjectPortfolioProfitabilityResult>(orgB, ownerB, 'projects.portfolio.profitability', {});
    expect(orgBProf.projects).toEqual([]);
    await expect(
      query(orgB, ownerB, 'projects.portfolio.utilization', {
        fromOn: '2026-05-04',
        toOn: '2026-05-08',
        projectId: leadPublicProjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // LE task visibility EXISTS check on time_entry:
    // Restrict leRestrictedLead to leA only; attach one task in leA and one in leB on leRestrictedLead's own project.
    const leARes = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [orgA],
    );
    const leAId = leARes.rows[0]!.id;
    const leBId = (
      await exec<{ id: string }>(
        orgA,
        ownerA,
        'kernel.legal_entity.create',
        { name: 'Branch B', kind: 'company', taxCode: '0399999990', parentId: null },
        asMfa(ownerA),
      )
    ).id;
    await exec(
      orgA,
      ownerA,
      'kernel.member.role.assign',
      { userId: leRestrictedLead, roleKey: 'external_accountant', legalEntityId: leAId },
      asMfa(ownerA),
    );

    const leProjId = (
      await exec<{ projectId: string }>(orgA, ownerA, 'projects.project.create', {
        name: 'Multi-LE Project',
        ownerUserId: leRestrictedLead,
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
        defaultHourlyCostRate: '200000',
      })
    ).projectId;

    const taskAId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task
           (org_id, title, source, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, 'LE-A Task', 'human', 'user', $2, $3)
         RETURNING id`,
        [orgA, ownerA, leAId],
      )
    ).rows[0]!.id;
    const taskBId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task
           (org_id, title, source, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, 'LE-B Hidden Task', 'human', 'user', $2, $3)
         RETURNING id`,
        [orgA, ownerA, leBId],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by)
       VALUES ($1, $2, $3, 1, $5), ($1, $2, $4, 2, $5)`,
      [orgA, leProjId, taskAId, taskBId, ownerA],
    );

    // Log 120m (2h) on LE-A task (1,000,000 VND) and 180m (3h) on LE-B task (1,500,000 VND).
    await exec(orgA, ownerA, 'projects.time.log', {
      projectId: leProjId,
      taskId: taskAId,
      startedAt: '2026-05-05T02:00:00.000Z',
      durationMinutes: 120,
      billable: true,
      hourlyRate: '500000',
    });
    await exec(orgA, ownerA, 'projects.time.log', {
      projectId: leProjId,
      taskId: taskBId,
      startedAt: '2026-05-05T05:00:00.000Z',
      durationMinutes: 180,
      billable: true,
      hourlyRate: '500000',
    });

    // Unrestricted ownerA sees all 300m (2,500,000 VND) on leProjId.
    const ownerLeProf = await query<ProjectPortfolioProfitabilityResult>(orgA, ownerA, 'projects.portfolio.profitability', {});
    const ownerLeRow = ownerLeProf.projects.find((p) => p.projectId === leProjId)!;
    expect(ownerLeRow.totalLoggedMinutes).toBe(300);
    expect(ownerLeRow.unbilledWipAmount).toBe('2500000.0000');

    // LE-restricted owner sees ONLY taskA's 120m (1,000,000 VND); taskB's 180m is excluded in both profitability & utilization.
    const restrictedProf = await query<ProjectPortfolioProfitabilityResult>(
      orgA,
      leRestrictedLead,
      'projects.portfolio.profitability',
      {},
    );
    const restrictedRow = restrictedProf.projects.find((p) => p.projectId === leProjId)!;
    expect(restrictedRow.totalLoggedMinutes).toBe(120);
    expect(restrictedRow.unbilledWipAmount).toBe('1000000.0000');

    const restrictedUtil = await query<ProjectPortfolioUtilizationResult>(
      orgA,
      leRestrictedLead,
      'projects.portfolio.utilization',
      { fromOn: '2026-05-04', toOn: '2026-05-08', projectId: leProjId },
    );
    const ownerMemberInUtil = restrictedUtil.members.find((m) => m.userId === ownerA)!;
    expect(ownerMemberInUtil.totalLoggedMinutes).toBe(120);
  });

  it('computes team utilization with HR-off holiday fallback, HR-on leaves & overrides, zero sensitive/financial leakage, and > 90-day rejection', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w34b-util',
      subject: `owner-${tag}`,
      email: `util-owner-${tag}@example.com`,
      name: 'Util Owner',
    });
    const projLead = await upsertIdentity(db, {
      issuer: 'w34b-util',
      subject: `lead-${tag}`,
      email: `util-lead-${tag}@example.com`,
      name: 'Util Lead',
    });
    const memberA = await upsertIdentity(db, {
      issuer: 'w34b-util',
      subject: `memberA-${tag}`,
      email: `util-a-${tag}@example.com`,
      name: 'Member Alpha',
    });
    const memberB = await upsertIdentity(db, {
      issuer: 'w34b-util',
      subject: `memberB-${tag}`,
      email: `util-b-${tag}@example.com`,
      name: 'Member Beta',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w34b-util',
      subject: `viewer-${tag}`,
      email: `util-viewer-${tag}@example.com`,
      name: 'Util Viewer',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W34B Util ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, projLead, memberA, memberB, viewer],
    );

    const projectId = (
      await exec<{ projectId: string }>(orgId, owner, 'projects.project.create', {
        name: 'Delivery Ops Q2',
        ownerUserId: projLead,
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
        budgetAmount: '80000000',
        defaultHourlyCostRate: '300000',
      })
    ).projectId;

    // Set explicit weekly capacity override for memberA (2400m = 40h/week = 480m/day).
    await exec(orgId, owner, 'projects.capacity.upsert', {
      userId: memberA,
      weeklyMinutes: 2400,
      maxActiveTasks: 5,
    });

    // Window 2026-04-27..2026-05-03 (Mon-Sun): Thu 30/4 & Fri 1/5 are VN public holidays -> 3 working days initially.
    // memberA logs 1200m (20h) billable + 360m (6h) non-billable = 1560m (26h).
    // memberB logs 720m (12h) billable.
    const memberABillable = await exec<ProjectTimeMutateResult>(orgId, memberA, 'projects.time.log', {
      projectId,
      startedAt: '2026-04-27T02:00:00.000Z',
      durationMinutes: 1200,
      billable: true,
      hourlyRate: '900000',
    });
    await exec(orgId, owner, 'projects.time.update', {
      projectId,
      entryId: memberABillable.entry.id,
      costRate: '350000',
    });
    await exec(orgId, memberA, 'projects.time.log', {
      projectId,
      startedAt: '2026-04-28T02:00:00.000Z',
      durationMinutes: 360,
      billable: false,
    });
    await exec(orgId, memberB, 'projects.time.log', {
      projectId,
      startedAt: '2026-04-29T02:00:00.000Z',
      durationMinutes: 720,
      billable: true,
      hourlyRate: '700000',
    });

    // (a) HR OFF -> graceful fallback to Vietnam statutory holidays.
    await exec(orgId, owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));

    const hrOff = zProjectPortfolioUtilizationResult.parse(
      await query<ProjectPortfolioUtilizationResult>(orgId, owner, 'projects.portfolio.utilization', {
        fromOn: '2026-04-27',
        toOn: '2026-05-03',
      }),
    );
    expect(hrOff.canViewUtilization).toBe(true);
    expect(hrOff.scope).toBe('org');
    expect(hrOff.hrSyncStatus).toBe('hr_unavailable');
    expect(hrOff.workingDaysInRange).toBe(3);
    expect(hrOff.holidayDays).toBe(2);
    const offA = hrOff.members.find((m) => m.userId === memberA)!;
    expect(hrOff.members.some((m) => m.userId === viewer)).toBe(false);
    expect(offA).toMatchObject({
      hasCapacityOverride: true,
      grossCapacityMinutes: 1440,
      availableCapacityMinutes: 1440,
      leaveDays: '0.00',
      totalLoggedMinutes: 1560,
      billableLoggedMinutes: 1200,
      nonBillableLoggedMinutes: 360,
      billableUtilizationPct: '83.3',
      totalUtilizationPct: '108.3',
      status: 'overloaded',
    });

    // (b) HR ON -> link employees, approve full leave (memberA) + half-day leave (memberB),
    //     keep pending leave unapproved, and add compensatory workday on Sat 2026-05-02.
    await exec(orgId, owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(owner));

    const empA = await exec<HrWritten>(
      orgId,
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Secret HR Record Alpha',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '22500000' },
      },
      asMfa(owner),
    );
    await exec(
      orgId,
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: empA.employeeId as string, userId: memberA },
      asMfa(owner),
    );

    const empB = await exec<HrWritten>(
      orgId,
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Secret HR Record Beta',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '19500000' },
      },
      asMfa(owner),
    );
    await exec(
      orgId,
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: empB.employeeId as string, userId: memberB },
      asMfa(owner),
    );

    const leaveA = await exec<HrSelfLeaveSubmitResult>(orgId, memberA, 'hr.self.leave.request_submit', {
      startOn: '2026-04-27',
      endOn: '2026-04-27',
      kind: 'sickness_bhxh',
      days: '1',
      reason: 'Private inpatient treatment',
      hospitalDischargeOn: '2026-04-27',
      bhxhCertificateNo: '998877/C65-HD',
    });
    await exec(orgId, owner, 'hr.leave_request.approve_final', {
      requestId: leaveA.requestId,
      note: 'Internal HR approval note',
    });

    // Pending leave on Tue 2026-04-28 -> MUST be ignored.
    await exec<HrSelfLeaveSubmitResult>(orgId, memberB, 'hr.self.leave.request_submit', {
      startOn: '2026-04-28',
      endOn: '2026-04-28',
      kind: 'annual_leave',
      days: '1',
      reason: 'Still pending',
    });
    // Approved half-day leave on Wed 2026-04-29.
    const leaveB = await exec<HrSelfLeaveSubmitResult>(orgId, memberB, 'hr.self.leave.request_submit', {
      startOn: '2026-04-29',
      endOn: '2026-04-29',
      kind: 'annual_leave',
      days: '0.5',
      reason: 'Half day family errand',
    });
    await exec(orgId, owner, 'hr.leave_request.approve_final', { requestId: leaveB.requestId });

    // Saturday 2026-05-02 compensatory workday -> workingDaysInRange becomes 4 (Mon, Tue, Wed, Sat).
    await exec<HrOrgHolidayOverrideView>(orgId, owner, 'hr.attendance.holidays.upsert', {
      overrideDate: '2026-05-02',
      kind: 'compensatory_workday',
      label: 'Make-up workday',
    });

    const hrOn = zProjectPortfolioUtilizationResult.parse(
      await query<ProjectPortfolioUtilizationResult>(orgId, owner, 'projects.portfolio.utilization', {
        fromOn: '2026-04-27',
        toOn: '2026-05-03',
      }),
    );
    expect(hrOn.hrSyncStatus).toBe('synced');
    expect(hrOn.workingDaysInRange).toBe(4);
    expect(hrOn.holidayDays).toBe(2);

    // memberA: gross 4*480=1920m, leave 1.00d (480m) => available 1440m (3.00d), logged 1560m => 108.3% overloaded.
    const onA = hrOn.members.find((m) => m.userId === memberA)!;
    expect(onA).toMatchObject({
      grossCapacityMinutes: 1920,
      leaveDays: '1.00',
      availableWorkingDays: '3.00',
      availableCapacityMinutes: 1440,
      totalUtilizationPct: '108.3',
      billableUtilizationPct: '83.3',
      status: 'overloaded',
    });

    // memberB: gross 4*480=1920m, leave 0.50d (240m; pending 1.00d ignored) => available 1680m (3.50d), logged 720m => 42.9% underutilized.
    const onB = hrOn.members.find((m) => m.userId === memberB)!;
    expect(onB).toMatchObject({
      grossCapacityMinutes: 1920,
      leaveDays: '0.50',
      availableWorkingDays: '3.50',
      availableCapacityMinutes: 1680,
      totalUtilizationPct: '42.9',
      billableUtilizationPct: '42.9',
      status: 'underutilized',
    });

    // Zero sensitive HR fields and zero financial fields anywhere in utilization output.
    const serialized = JSON.stringify(hrOn);
    for (const forbidden of [
      'sickness_bhxh',
      'annual_leave',
      'Private inpatient',
      '998877/C65-HD',
      'Internal HR approval note',
      'Secret HR Record',
      '22500000',
      '19500000',
      'hourlyRate',
      'costRate',
      'laborCost',
      'netProfit',
      'netMargin',
      'effectiveHourlyRate',
      'budgetAmount',
      '900000',
      '350000',
      '80000000',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // Project-owner member gets managed_and_self scope with HR overlay degraded to self_only (no coworker leave leakage).
    // Note: owner is auto-enrolled in project_member as project creator alongside projLead.
    const leadUtil = zProjectPortfolioUtilizationResult.parse(
      await query<ProjectPortfolioUtilizationResult>(orgId, projLead, 'projects.portfolio.utilization', {
        fromOn: '2026-04-27',
        toOn: '2026-05-03',
      }),
    );
    expect(leadUtil.scope).toBe('managed_and_self');
    expect(leadUtil.hrSyncStatus).toBe('self_only');
    expect(leadUtil.members.map((m) => m.userId).sort()).toEqual([memberA, memberB, owner, projLead].sort());
    expect(leadUtil.members.find((m) => m.userId === memberA)?.leaveDays).toBe('0.00');
    expect(leadUtil.members.find((m) => m.userId === memberB)?.leaveDays).toBe('0.00');

    // Regular memberA gets self_only scope (sees only self + own approved leave).
    const selfUtil = zProjectPortfolioUtilizationResult.parse(
      await query<ProjectPortfolioUtilizationResult>(orgId, memberA, 'projects.portfolio.utilization', {
        fromOn: '2026-04-27',
        toOn: '2026-05-03',
      }),
    );
    expect(selfUtil.scope).toBe('self_only');
    expect(selfUtil.hrSyncStatus).toBe('self_only');
    expect(selfUtil.members.map((m) => m.userId)).toEqual([memberA]);
    expect(selfUtil.members[0]!.leaveDays).toBe('1.00');

    // Viewer gets redacted empty response.
    const viewerUtil = zProjectPortfolioUtilizationResult.parse(
      await query<ProjectPortfolioUtilizationResult>(orgId, viewer, 'projects.portfolio.utilization', {
        fromOn: '2026-04-27',
        toOn: '2026-05-03',
      }),
    );
    expect(viewerUtil).toMatchObject({
      canViewUtilization: false,
      scope: 'none',
      workingDaysInRange: 0,
      holidayDays: 0,
      members: [],
    });

    // Window > 90 calendar days is strictly rejected.
    await expect(
      query(orgId, owner, 'projects.portfolio.utilization', {
        fromOn: '2026-01-01',
        toOn: '2026-04-02',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
  });
});
