// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for #14293 item 1 (Refs #14274):
// Verifies expired mandatory document replacement suppression and dryRun parity for
// ludy_hr.flow_compliance_doc_expiring_snapshot and loadDryRunSamples.
// Kept outside apps/kernel/test/invariant/ so business-rule assertions stay in ordinary *.db.test.ts files.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  localDateInTimeZone,
  type FlowDryRunResult,
  type FlowView,
  type HrFlowComplianceDocExpiring,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

suite('Ludy Flows Wave 47-4 compliance doc renewal suppression (#14293 item 1)', () => {
  const dbName = `ludy_test_flows_w47_compdoc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  const pools: pg.Pool[] = [];
  let appRt: Runtime;
  let workerRt: Runtime;
  let owner = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    pools.push(adminPool);

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    appRt = appBuilt.rt;
    workerRt = workerBuilt.rt;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'test-hr-compdoc-14293',
      subject: randomUUID(),
      email: 'owner@test-hr-compdoc-14293.test',
      name: 'Owner',
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('supersedes expired mandatory docs when a currently effective valid replacement exists, and matches dryRun', async () => {
    const { orgId: orgRenew } = await createOrg(
      appRt,
      asUser(owner),
      'Compliance Doc Renewal 14293',
    );
    const defaultEnt = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgRenew],
    );
    const leInHorizon = defaultEnt.rows[0]!.id;
    const leOnAsOf = randomUUID();
    const leBothPast = randomUUID();
    const leTwoExpiring = randomUUID();
    const leValidBeyond = randomUUID();
    const lePastDueValidSuperseded = randomUUID();
    const leFutureIssuedRepl = randomUUID();
    const leNullExpirySuperseded = randomUUID();
    const leEarlyRenewalExpiring = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES
         ($1, $2, 'Renew On AsOf', 'branch', false, $10),
         ($1, $3, 'Renew Both Past', 'branch', false, $10),
         ($1, $4, 'Renew Two Expiring', 'branch', false, $10),
         ($1, $5, 'Renew Beyond Horizon', 'branch', false, $10),
         ($1, $6, 'Renew PastDue Valid Superseded', 'branch', false, $10),
         ($1, $7, 'Renew Future Issued Repl', 'branch', false, $10),
         ($1, $8, 'Renew Null Expiry Superseded', 'branch', false, $10),
         ($1, $9, 'Renew Early Renewal Expiring', 'branch', false, $10)`,
      [
        orgRenew,
        leOnAsOf,
        leBothPast,
        leTwoExpiring,
        leValidBeyond,
        lePastDueValidSuperseded,
        leFutureIssuedRepl,
        leNullExpirySuperseded,
        leEarlyRenewalExpiring,
        owner,
      ],
    );

    const seedEmp = async (leId: string, name: string) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'active', $5)`,
        [orgRenew, id, leId, name, owner],
      );
      return id;
    };

    const seedDocRow = async (args: {
      leId: string;
      employeeId: string;
      kind: 'cccd_id' | 'degree_certificate' | 'health_check' | 'tax_commitment_08';
      title: string;
      issuedOn?: string | null;
      expiresOn?: string | null;
      status?: 'valid' | 'expired';
    }) => {
      await adminPool.query(
        `INSERT INTO ludy_hr.employee_document (
           org_id, id, legal_entity_id, employee_id, uploaded_by,
           document_kind, title, issued_on, expires_on, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10)`,
        [
          orgRenew,
          randomUUID(),
          args.leId,
          args.employeeId,
          owner,
          args.kind,
          args.title,
          args.issuedOn ?? null,
          args.expiresOn ?? null,
          args.status ?? 'valid',
        ],
      );
    };

    const seedOtherMandatory = async (
      leId: string,
      employeeId: string,
      omit: 'cccd_id' | 'degree_certificate' | 'health_check' | 'tax_commitment_08',
    ) => {
      const all: Array<'cccd_id' | 'degree_certificate' | 'health_check' | 'tax_commitment_08'> = [
        'cccd_id',
        'degree_certificate',
        'health_check',
        'tax_commitment_08',
      ];
      for (const kind of all) {
        if (kind === omit) continue;
        await seedDocRow({ leId, employeeId, kind, title: `Valid ${kind}` });
      }
    };

    // 1. Expired health_check + valid renewed health_check expiring in last horizonDays (2027-03-11).
    const empInHorizon = await seedEmp(leInHorizon, 'Emp In Horizon');
    await seedOtherMandatory(leInHorizon, empInHorizon, 'health_check');
    await seedDocRow({
      leId: leInHorizon,
      employeeId: empInHorizon,
      kind: 'health_check',
      title: 'Old Expired Health',
      expiresOn: '2026-01-01',
      status: 'expired',
    });
    await seedDocRow({
      leId: leInHorizon,
      employeeId: empInHorizon,
      kind: 'health_check',
      title: 'Renewed Expiring Health',
      issuedOn: '2026-03-11',
      expiresOn: '2027-03-11',
      status: 'valid',
    });

    // 2. Expired degree_certificate + valid replacement expiring exactly on asOfDate (2027-03-01).
    const empOnAsOf = await seedEmp(leOnAsOf, 'Emp On AsOf');
    await seedOtherMandatory(leOnAsOf, empOnAsOf, 'degree_certificate');
    await seedDocRow({
      leId: leOnAsOf,
      employeeId: empOnAsOf,
      kind: 'degree_certificate',
      title: 'Old Expired Degree',
      expiresOn: '2026-01-01',
      status: 'expired',
    });
    await seedDocRow({
      leId: leOnAsOf,
      employeeId: empOnAsOf,
      kind: 'degree_certificate',
      title: 'Renewed Degree Today',
      issuedOn: '2026-03-01',
      expiresOn: '2027-03-01',
      status: 'valid',
    });

    // 3. Expired cccd_id + past-due valid cccd_id (< asOfDate): neither supersedes the other.
    const empBothPast = await seedEmp(leBothPast, 'Emp Both Past');
    await seedOtherMandatory(leBothPast, empBothPast, 'cccd_id');
    await seedDocRow({
      leId: leBothPast,
      employeeId: empBothPast,
      kind: 'cccd_id',
      title: 'Old Expired CCCD',
      expiresOn: '2026-01-01',
      status: 'expired',
    });
    await seedDocRow({
      leId: leBothPast,
      employeeId: empBothPast,
      kind: 'cccd_id',
      title: 'Past Due Valid CCCD',
      expiresOn: '2027-02-28',
      status: 'valid',
    });

    // 4. Two expiring-soon tax_commitment_08 docs within horizon: neither supersedes the other.
    const empTwoExpiring = await seedEmp(leTwoExpiring, 'Emp Two Expiring');
    await seedOtherMandatory(leTwoExpiring, empTwoExpiring, 'tax_commitment_08');
    await seedDocRow({
      leId: leTwoExpiring,
      employeeId: empTwoExpiring,
      kind: 'tax_commitment_08',
      title: 'Tax 08 Soon A',
      expiresOn: '2027-03-05',
      status: 'valid',
    });
    await seedDocRow({
      leId: leTwoExpiring,
      employeeId: empTwoExpiring,
      kind: 'tax_commitment_08',
      title: 'Tax 08 Soon B',
      expiresOn: '2027-03-20',
      status: 'valid',
    });

    // 5. Expiring-soon doc superseded by valid replacement > v_horizon_end (2027-06-01 > 2027-03-31).
    const empValidBeyond = await seedEmp(leValidBeyond, 'Emp Valid Beyond');
    await seedOtherMandatory(leValidBeyond, empValidBeyond, 'health_check');
    await seedDocRow({
      leId: leValidBeyond,
      employeeId: empValidBeyond,
      kind: 'health_check',
      title: 'Expiring Health Replaced',
      expiresOn: '2027-03-11',
      status: 'valid',
    });
    await seedDocRow({
      leId: leValidBeyond,
      employeeId: empValidBeyond,
      kind: 'health_check',
      title: 'Replacement Beyond Horizon',
      expiresOn: '2027-06-01',
      status: 'valid',
    });

    // 6. status='valid' with expires_on < asOfDate superseded by valid renewed doc in horizon.
    const empPastDueSuperseded = await seedEmp(lePastDueValidSuperseded, 'Emp PastDue Superseded');
    await seedOtherMandatory(lePastDueValidSuperseded, empPastDueSuperseded, 'health_check');
    await seedDocRow({
      leId: lePastDueValidSuperseded,
      employeeId: empPastDueSuperseded,
      kind: 'health_check',
      title: 'Past Due Valid Health',
      expiresOn: '2027-02-20',
      status: 'valid',
    });
    await seedDocRow({
      leId: lePastDueValidSuperseded,
      employeeId: empPastDueSuperseded,
      kind: 'health_check',
      title: 'Renewed Valid Health In Horizon',
      issuedOn: '2026-03-15',
      expiresOn: '2027-03-15',
      status: 'valid',
    });

    // 7. Future-issued valid replacement (issued_on > asOfDate) does NOT hide an already-expired doc.
    const empFutureIssued = await seedEmp(leFutureIssuedRepl, 'Emp Future Issued Repl');
    await seedOtherMandatory(leFutureIssuedRepl, empFutureIssued, 'health_check');
    await seedDocRow({
      leId: leFutureIssuedRepl,
      employeeId: empFutureIssued,
      kind: 'health_check',
      title: 'Expired Health Currently Uncovered',
      expiresOn: '2027-02-01',
      status: 'expired',
    });
    await seedDocRow({
      leId: leFutureIssuedRepl,
      employeeId: empFutureIssued,
      kind: 'health_check',
      title: 'Future Issued Health Replacement',
      issuedOn: '2027-03-10',
      expiresOn: '2028-03-10',
      status: 'valid',
    });

    // 8. status='expired' with expires_on IS NULL superseded by in-horizon valid renewal.
    const empNullExpiry = await seedEmp(leNullExpirySuperseded, 'Emp Null Expiry');
    await seedOtherMandatory(leNullExpirySuperseded, empNullExpiry, 'degree_certificate');
    await seedDocRow({
      leId: leNullExpirySuperseded,
      employeeId: empNullExpiry,
      kind: 'degree_certificate',
      title: 'Expired Degree Without Date',
      expiresOn: null,
      status: 'expired',
    });
    await seedDocRow({
      leId: leNullExpirySuperseded,
      employeeId: empNullExpiry,
      kind: 'degree_certificate',
      title: 'Renewed Degree In Horizon',
      issuedOn: '2026-03-20',
      expiresOn: '2027-03-20',
      status: 'valid',
    });

    // 9. Early renewal (issued_on > asOfDate, expires_on > v_horizon_end) still suppresses expiring_soon.
    const empEarlyRenewal = await seedEmp(leEarlyRenewalExpiring, 'Emp Early Renewal');
    await seedOtherMandatory(leEarlyRenewalExpiring, empEarlyRenewal, 'health_check');
    await seedDocRow({
      leId: leEarlyRenewalExpiring,
      employeeId: empEarlyRenewal,
      kind: 'health_check',
      title: 'Expiring Health Early Renewed',
      issuedOn: '2026-03-15',
      expiresOn: '2027-03-15',
      status: 'valid',
    });
    await seedDocRow({
      leId: leEarlyRenewalExpiring,
      employeeId: empEarlyRenewal,
      kind: 'health_check',
      title: 'Early Renewal Next Term',
      issuedOn: '2027-03-10',
      expiresOn: '2028-03-10',
      status: 'valid',
    });

    const evalRows = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 30 },
      { actor: SYSTEM_ACTOR, orgId: orgRenew },
    );
    const byEnt = new Map(evalRows.map((r) => [r.legalEntityId, r]));

    expect(byEnt.get(leInHorizon)).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    expect(byEnt.get(leOnAsOf)).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    expect(byEnt.get(leBothPast)).toMatchObject({
      expiredDocCount: 2,
      expiringDocCount: 0,
      missingMandatoryDocCount: 0,
      bucket: 'expired',
    });
    expect(byEnt.get(leTwoExpiring)).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 2,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    expect(byEnt.has(leValidBeyond)).toBe(false);
    expect(byEnt.get(lePastDueValidSuperseded)).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    expect(byEnt.get(leFutureIssuedRepl)).toMatchObject({
      expiredDocCount: 1,
      expiringDocCount: 0,
      missingMandatoryDocCount: 0,
      bucket: 'expired',
    });
    expect(byEnt.get(leNullExpirySuperseded)).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    expect(byEnt.has(leEarlyRenewalExpiring)).toBe(false);

    // Verify dryRun (loadDryRunSamples) matches snapshot SQL for real vnToday renewed-in-horizon
    // and future-issued replacement cases.
    const vnToday = localDateInTimeZone(new Date(), 'Asia/Ho_Chi_Minh');
    const liveLe = randomUUID();
    const liveFutureLe = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES
         ($1, $2, 'Renew Live Parity', 'branch', false, $4),
         ($1, $3, 'Renew Live Future Issued', 'branch', false, $4)`,
      [orgRenew, liveLe, liveFutureLe, owner],
    );
    const liveEmp = await seedEmp(liveLe, 'Live Emp Renewed');
    await seedOtherMandatory(liveLe, liveEmp, 'health_check');
    await seedDocRow({
      leId: liveLe,
      employeeId: liveEmp,
      kind: 'health_check',
      title: 'Live Expired Health',
      expiresOn: addDaysIso(vnToday, -60),
      status: 'expired',
    });
    await seedDocRow({
      leId: liveLe,
      employeeId: liveEmp,
      kind: 'health_check',
      title: 'Live Renewed Health',
      issuedOn: addDaysIso(vnToday, -30),
      expiresOn: addDaysIso(vnToday, 10),
      status: 'valid',
    });

    const liveFutureEmp = await seedEmp(liveFutureLe, 'Live Emp Future Repl');
    await seedOtherMandatory(liveFutureLe, liveFutureEmp, 'health_check');
    await seedDocRow({
      leId: liveFutureLe,
      employeeId: liveFutureEmp,
      kind: 'health_check',
      title: 'Live Expired Health Uncovered',
      expiresOn: addDaysIso(vnToday, -10),
      status: 'expired',
    });
    await seedDocRow({
      leId: liveFutureLe,
      employeeId: liveFutureEmp,
      kind: 'health_check',
      title: 'Live Future Issued Health',
      issuedOn: addDaysIso(vnToday, 5),
      expiresOn: addDaysIso(vnToday, 365),
      status: 'valid',
    });

    const liveFlow = await appRt.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'compliance_doc_expiring_review', enable: true, legalEntityId: liveLe },
      { actor: asUser(owner), orgId: orgRenew },
    );
    const liveFutureFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Compliance Doc Future Issued Dry Run',
        triggerType: 'schedule',
        triggerEvent: 'hr.compliance_doc.expiring_soon',
        triggerConfig: { horizonDays: 30 },
        legalEntityId: liveFutureLe,
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId: orgRenew },
    );

    const liveEval = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: vnToday, horizonDays: 30, legalEntityId: liveLe },
      { actor: SYSTEM_ACTOR, orgId: orgRenew },
    );
    expect(liveEval).toHaveLength(1);
    expect(liveEval[0]).toMatchObject({
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
      bucket: 'expiring_soon',
    });
    const liveDryRun = await appRt.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: liveFlow.id, limit: 10 },
      { actor: asUser(owner), orgId: orgRenew },
    );
    expect(liveDryRun.checked).toBe(1);
    expect(liveDryRun.matched).toBe(1);
    expect(liveDryRun.samples[0]?.summary).toEqual({
      bucket: 'expiring_soon',
      expiredCertCount: 0,
      expiringCertCount: 0,
      expiredDocCount: 0,
      expiringDocCount: 1,
      missingMandatoryDocCount: 0,
    });

    const liveFutureEval = await workerRt.query<HrFlowComplianceDocExpiring[]>(
      'hr.flow.compliance_doc_expiring_eval',
      { asOfDate: vnToday, horizonDays: 30, legalEntityId: liveFutureLe },
      { actor: SYSTEM_ACTOR, orgId: orgRenew },
    );
    expect(liveFutureEval).toHaveLength(1);
    expect(liveFutureEval[0]).toMatchObject({
      expiredDocCount: 1,
      expiringDocCount: 0,
      missingMandatoryDocCount: 0,
      bucket: 'expired',
    });
    const liveFutureDryRun = await appRt.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: liveFutureFlow.id, limit: 10 },
      { actor: asUser(owner), orgId: orgRenew },
    );
    expect(liveFutureDryRun.checked).toBe(1);
    expect(liveFutureDryRun.matched).toBe(1);
    expect(liveFutureDryRun.samples[0]?.summary).toEqual({
      bucket: 'expired',
      expiredCertCount: 0,
      expiringCertCount: 0,
      expiredDocCount: 1,
      expiringDocCount: 0,
      missingMandatoryDocCount: 0,
    });
  });
});
