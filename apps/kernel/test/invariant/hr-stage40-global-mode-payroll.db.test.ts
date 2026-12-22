// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-5 Wave 2 (#11631, docs/plan/payroll.md section 42):
// Self-contained PostgreSQL 17 security invariant suite for Global Mode HR & Multi-Currency Core Payroll:
// 1. Tenancy, RLS & Purge (ludy_hr.global_deduction_rule): cross-org isolation, le_scope enforcement,
//    b_legal_entity trigger, created_by anti-forgery, mcp_sealed_closed, member_vy_sealed_closed,
//    DELETE false (org_purge-only delete guard), strictly owner/admin-only SELECT/INSERT/UPDATE
//    (zero member or viewer SQL/oRPC access), org_purge FK-safe cleanup, PDPL erasure redaction,
//    and pg_proc search_path=pg_catalog, pg_temp hardening.
// 2. Vietnam (vn) zero-regression: Vietnam statutory holidays (Tet, Hung Kings, 30/4, 1/5, 2/9),
//    full BHXH/BHYT/BHTN/KPCD/PIT calculations, TT133 and TT99 GL postings, VND 0-decimal enforcement,
//    and payroll_run_totals cashLarge preservation with zero drift.
// 3. Global Mode zero VN statutory leak: global orgs (USD, EUR, JPY) receive zero Vietnam holidays
//    across holidays.ts, leave, overtime, attendance, shifts, and recruiting; every Global payroll line
//    produces employee_insurance = 0, employer_insurance = 0, union_fee = 0, breakdown.insurance.funds = [],
//    rules_used = [], exact decimal.js currency-precision Net (gross - pit - advance - damage - other = net);
//    and payroll_run_totals suppresses VN 5M VND cashLarge for global runs.
// 4. Multi-currency GL posting & Finance bridge isolation: balanced multi-currency journal proposals
//    post cleanly under us_gaap, uk_gaap, and ifrs_sme with assertBookAmount currency-scale validation;
//    currency mismatch (run.currency !== tenant.base_currency or payout.currency !== tenant.base_currency)
//    fails closed (422); hr.budget.forecast.get unlocks Finance revenue bridge for global orgs with
//    0% VN employer burden and graceful apps_off fallback.
// 5. Payslip PDF & generic CSV bank export security: hr.payroll.line.payslipPdf and hr.self.payslip.pdf
//    enforce self-only isolation (403/404 on peer payslip) and emit clean English PDFs without VN
//    statutory lines; hr.payroll.bank_file.exportCsv requires fresh MFA (STEP_UP_REQUIRED), commits
//    audit row before decrypt (zero raw names/accounts/amounts in audit_event), and neutralizes CSV
//    formula prefixes (=, +, -, @, tab, CR).
// 6. Ly checks, metered brief & Vy watches: all 3 llmCost: 0 checks (global_missing_payout_details,
//    global_net_variance_outlier, global_vn_statutory_leak_guard), AI_FEATURES['hr.global_payroll_brief'],
//    PayrollPromptLeakError pseudonymization guard, deterministic AI-off fallback, and content-free
//    VyTasksRail watches (global-payroll-draft-open, global-payroll-missing-payout-details).
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  PayrollPromptLeakError,
  askGlobalPayrollBrief,
  buildGlobalPayrollBriefPrompt,
  evaluateGlobalPayrollDeterministicChecks,
  type HrGlobalPayrollBriefSource,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday } from '@ludy/kernel-contract';
import type {
  HrActionFeedResult,
  HrAttendanceListResult,
  HrBankFileCsvExportResult,
  HrBudgetForecastResult,
  HrBudgetPlanSeedBaselineResult,
  HrContractorPayoutWriteResult,
  HrGlobalDeductionRuleActionResult,
  HrGlobalDeductionRuleListResult,
  HrInterviewSlotsResult,
  HrOrgHolidayListResult,
  HrPayslipPdfResult,
  HrRunSheet,
  HrRunWritten,
  HrSelfHolidayListResult,
  HrSelfLeaveSubmitResult,
  HrSelfOvertimePreviewResult,
  HrShiftCoverageSnapshot,
  HrShiftTemplateView,
  HrWorkloadAvailabilityResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrGlobalDeductionRuleList,
  hrGlobalDeductionRuleUpsert,
  hrQueries,
  neutralizeFormulaText,
  type HrGlobalPayrollBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { generateHrGlobalPayrollBrief, hrGlobalPayrollAi } from '../../src/hr-global-payroll-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

/** Self-contained PDF ToUnicode stream decoder for Identity-H payslip PDF verification. */
function decodePdfUnicode(b64: string): string {
  const raw = Buffer.from(b64, 'base64').toString('latin1');
  const objs = new Map<number, { dict: string; stream: Buffer | null }>();
  for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj\n/g)) {
    const sm = /^([\s\S]*?)\nstream\n([\s\S]*)\nendstream$/.exec(m[2] ?? '');
    objs.set(
      Number(m[1]),
      sm
        ? { dict: sm[1] ?? '', stream: inflateSync(Buffer.from(sm[2] ?? '', 'latin1')) }
        : { dict: m[2] ?? '', stream: null },
    );
  }
  const pagesDict = objs.get(2)?.dict ?? '';
  const fmaps = new Map<string, Map<number, string>>();
  for (const fm of pagesDict.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const fd = objs.get(Number(fm[2]))?.dict ?? '';
    const tu = Number(/\/ToUnicode (\d+) 0 R/.exec(fd)?.[1] ?? 0);
    const cmap = objs.get(tu)?.stream?.toString('latin1') ?? '';
    const gm = new Map<number, string>();
    for (const r of cmap.matchAll(/<([0-9a-fA-F]{4})> <([0-9a-fA-F]+)>/g)) {
      const units: number[] = [];
      const hx = r[2] ?? '';
      for (let i = 0; i < hx.length; i += 4) units.push(Number.parseInt(hx.slice(i, i + 4), 16));
      gm.set(Number.parseInt(r[1] ?? '0', 16), String.fromCharCode(...units));
    }
    fmaps.set(fm[1] ?? '', gm);
  }
  const kids = /\/Kids \[([^\]]+)\]/.exec(pagesDict)?.[1] ?? '';
  const pages: string[] = [];
  for (const pm of kids.matchAll(/(\d+) 0 R/g)) {
    const cid = Number(/\/Contents (\d+) 0 R/.exec(objs.get(Number(pm[1]))?.dict ?? '')?.[1] ?? 0);
    const cs = objs.get(cid)?.stream?.toString('latin1') ?? '';
    const linesByY: Array<{ y: string; text: string }> = [];
    for (const tj of cs.matchAll(/\/(F\d+) [\d.]+ Tf [\d.]+ ([\d.]+) Td <([0-9a-fA-F]+)> Tj/g)) {
      const gm = fmaps.get(tj[1] ?? '');
      const y = tj[2] ?? '';
      const hx = tj[3] ?? '';
      let txt = '';
      for (let i = 0; i < hx.length; i += 4) {
        txt += gm?.get(Number.parseInt(hx.slice(i, i + 4), 16)) ?? '';
      }
      const prev = linesByY.at(-1);
      if (prev && prev.y === y) prev.text += txt;
      else linesByY.push({ y, text: txt });
    }
    pages.push(linesByY.map((l) => l.text).join(' '));
  }
  return pages.join(' ').replace(/\s+/g, ' ');
}

/** Picks the next future weekday among Vietnam fixed holidays (30/4, 1/5, 2/9) and a nearby non-holiday weekday. */
function nextFutureVnFixedHolidayPair(): { holidayDate: string; ordinaryWeekday: string } {
  const minDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const startYear = Number(minDate.slice(0, 4));
  let holidayDate: string | null = null;
  for (let year = startYear; year <= startYear + 8 && !holidayDate; year += 1) {
    for (const md of ['04-30', '05-01', '09-02'] as const) {
      const candidate = `${year}-${md}`;
      if (candidate <= minDate) continue;
      const dow = new Date(`${candidate}T00:00:00Z`).getUTCDay();
      if (dow >= 1 && dow <= 5) {
        holidayDate = candidate;
        break;
      }
    }
  }
  if (!holidayDate) throw new Error('Could not resolve a future weekday Vietnam fixed holiday');

  let ordinaryWeekday: string | null = null;
  const baseMs = Date.parse(`${holidayDate}T00:00:00Z`);
  for (let offset = 1; offset <= 14; offset += 1) {
    const d = new Date(baseMs + offset * 86_400_000);
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (dow >= 1 && dow <= 5 && !isVietnamHoliday(iso)) {
      ordinaryWeekday = iso;
      break;
    }
  }
  if (!ordinaryWeekday) throw new Error('Could not resolve a nearby ordinary weekday');
  return { holidayDate, ordinaryWeekday };
}

suite('Stage 40 S40-5 Wave 2 Global Mode HR & Multi-Currency Payroll Security Invariants (#11631)', () => {
  const dbName = `ludy_inv_hr40w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asStaleMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000) - 600,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function withTenantCtx<T>(
    ctxObj: Record<string, unknown>,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ${dbIds.schema('kernel')}.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function expectSqlRejects(
    client: pg.PoolClient,
    sqlText: string,
    params: readonly unknown[],
    code: string,
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT inv_s40_sp');
    try {
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject({ code });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT inv_s40_sp');
      await client.query('RELEASE SAVEPOINT inv_s40_sp');
    }
  }

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
    booksRegime?: 'tt133' | 'tt99' | 'us_gaap' | 'uk_gaap' | 'ifrs_sme',
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr40w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr40w2-inv.test`,
        name,
      });

    const owner = await person('owner', 'Org Owner S40W2');
    const admin = await person('admin', 'Org Admin S40W2');
    const member = await person('member', 'Org Member S40W2');
    const member2 = await person('member2', 'Org Member2 S40W2');
    const viewer = await person('viewer', 'Org Viewer S40W2');

    const { orgId } = await createOrg(rt, asMfa(owner), `Org S40W2 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ${dbIds.schema('kernel')}.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'viewer')`,
      [orgId, admin, member, member2, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asMfa(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(
      userId: string,
      name: string,
      input: unknown = {},
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asMfa(userId),
    ) => rt.query<O>(name, input, { actor, orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ${dbIds.schema('kernel')}.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    if (booksRegime === 'us_gaap' || booksRegime === 'uk_gaap' || booksRegime === 'ifrs_sme') {
      await exec(owner, 'finance.books.configure_global', {
        legalEntityId,
        regime: booksRegime,
        fiscalYearEndMonth: 12,
      });
    } else if (booksRegime === 'tt99') {
      await adminPool.query(
        `INSERT INTO ${dbIds.schema('finance')}.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from)
         VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`,
        [orgId, legalEntityId],
      );
    }

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      member,
      member2,
      viewer,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    adminPool.on('error', () => {});
    appPool.on('error', () => {});
    workerPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  // ============================================================================
  // Pillar 1: Tenancy, RLS, Sealed Contexts, PDPL Erasure & org_purge
  // ============================================================================

  it('Pillar 1: enforces tenancy, RLS, le_scope, b_legal_entity, created_by, mcp/member_vy sealed denial, DELETE false, PDPL erasure, and org_purge on ludy_hr.global_deduction_rule', async () => {
    const orgA = await setupOrg('p1-a', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const orgB = await setupOrg('p1-b', {
      countryCode: 'SG',
      localizationPack: 'global',
      baseCurrency: 'SGD',
    });

    const empA = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
      legalEntityId: orgA.legalEntityId,
      displayName: 'Global Pillar One Staff',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '5000.00',
        region: 'I',
      },
    });
    const secondLeA = randomUUID();
    await adminPool.query(
      `INSERT INTO ${dbIds.schema('kernel')}.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'US Branch Entity', 'branch', false, $3)`,
      [orgA.orgId, secondLeA, orgA.owner],
    );

    const orgARule = await orgA.exec<HrGlobalDeductionRuleActionResult>(
      orgA.owner,
      'hr.globalDeduction.rule.upsert',
      {
        code: 'ORG_WHT',
        label: 'Org Withholding Tax',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        ratePct: '10',
        appliesToAll: true,
        note: 'Org wide rule note',
      },
    );
    const empARule = await orgA.exec<HrGlobalDeductionRuleActionResult>(
      orgA.admin,
      'hr.globalDeduction.rule.upsert',
      {
        code: 'EMP_HEALTH',
        label: 'Employee Health Plan',
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: '120.50',
        appliesToAll: false,
        employeeId: empA.employeeId,
        note: 'Private employee benefit note',
      },
    );
    const orgBRule = await orgB.exec<HrGlobalDeductionRuleActionResult>(
      orgB.owner,
      'hr.globalDeduction.rule.upsert',
      {
        code: 'SG_PLAN',
        label: 'Singapore Benefit',
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: '80.00',
        appliesToAll: true,
      },
    );

    // 1. Owner/admin list succeeds; member & viewer refused 403 on list/upsert/archive.
    const ownerList = await orgA.query<HrGlobalDeductionRuleListResult>(orgA.owner, 'hr.globalDeduction.rule.list', {});
    expect(ownerList.rules.map((r) => r.code).sort()).toEqual(['EMP_HEALTH', 'ORG_WHT']);
    for (const deniedUser of [orgA.member, orgA.viewer]) {
      await expect(orgA.query(deniedUser, 'hr.globalDeduction.rule.list', {})).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        orgA.exec(deniedUser, 'hr.globalDeduction.rule.upsert', {
          code: 'DENIED_ROLE',
          label: 'Denied',
          kind: 'other_deduction',
          calcMode: 'flat',
          flatAmount: '10.00',
          appliesToAll: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        orgA.exec(deniedUser, 'hr.globalDeduction.rule.archive', { id: orgARule.ruleId }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. Direct SQL RLS: member and viewer see 0 rows and fail INSERT & UPDATE with 42501.
    for (const [roleLabel, userId, role] of [
      ['member', orgA.member, 'member'],
      ['viewer', orgA.viewer, 'viewer'],
    ] as const) {
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] },
        async (client) => {
          const sel = await client.query(
            `SELECT id FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1`,
            [orgA.orgId],
          );
          expect(sel.rows, `${roleLabel} SELECT`).toHaveLength(0);
          await expectSqlRejects(
            client,
            `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
               (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
             VALUES ($1, $2, 'NOPE', 'Nope', 'other_deduction', 'flat', 10, 'USD', true, $3)`,
            [orgA.orgId, orgA.legalEntityId, userId],
            '42501',
            `${roleLabel} INSERT`,
          );
          const upd = await client.query(
            `UPDATE ${dbIds.schema('hr')}.global_deduction_rule SET label = 'Tampered' WHERE org_id = $1 AND id = $2 RETURNING id`,
            [orgA.orgId, orgARule.ruleId],
          );
          expect(upd.rows, `${roleLabel} UPDATE affects 0 rows`).toHaveLength(0);
        },
      );
    }

    // 3. Cross-org isolation: Org B owner sees 0 Org A rows and cannot update Org A rows.
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const sel = await client.query(
          `SELECT id FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE id = $1`,
          [orgARule.ruleId],
        );
        expect(sel.rows).toHaveLength(0);
        const upd = await client.query(
          `UPDATE ${dbIds.schema('hr')}.global_deduction_rule SET label = 'CrossOrg' WHERE id = $1 RETURNING id`,
          [orgARule.ruleId],
        );
        expect(upd.rows).toHaveLength(0);
      },
    );

    // 4. le_scope RLS & handler enforcement: scoped to secondLeA sees 0 default-entity rules & blocks INSERT.
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [secondLeA], flags: [] },
      async (client) => {
        const sel = await client.query(
          `SELECT id FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1`,
          [orgA.orgId],
        );
        expect(sel.rows).toHaveLength(0);
        await expectSqlRejects(
          client,
          `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
             (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
           VALUES ($1, $2, 'OUT_LE', 'Out LE', 'other_deduction', 'flat', 10, 'USD', true, $3)`,
          [orgA.orgId, orgA.legalEntityId, orgA.owner],
          '42501',
          'le_scope out-of-scope INSERT',
        );
      },
    );
    const adminDb = createDb(adminPool);
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ${sql.raw(dbIds.schema('kernel'))}.ctx_write(jsonb_build_object(
        'v', 1, 'org', ${orgA.orgId}::uuid, 'actor', 'user', 'user', ${orgA.admin}::uuid,
        'role', 'admin', 'le_scope', jsonb_build_array(${orgA.legalEntityId}::text), 'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ${sql.raw(dbIds.role('tenant'))}`.execute(trx);
      const qCtx = {
        trx,
        orgId: orgA.orgId,
        actor: asMfa(orgA.admin),
        role: 'admin' as const,
        query: async () => ({ status: 'not_installed' as const, module: 'hr' }),
        reviserOf: () => null,
        agent: null,
        memberVy: null,
        installed: () => true,
        command: () => null,
        open: async () => ({ erased: true as const }),
        openMany: async () => [],
      } as unknown as Parameters<typeof hrGlobalDeductionRuleList.handler>[0];
      await expect(hrGlobalDeductionRuleList.handler(qCtx, { legalEntityId: secondLeA })).rejects.toMatchObject({
        status: 403,
      });
      const cCtx = {
        ...qCtx,
        now: new Date(),
        audit: () => {},
        emit: () => {},
      } as unknown as Parameters<typeof hrGlobalDeductionRuleUpsert.handler>[0];
      await expect(
        hrGlobalDeductionRuleUpsert.handler(cCtx, {
          legalEntityId: secondLeA,
          code: 'SCOPED_DENY',
          label: 'Scoped Deny',
          kind: 'other_deduction',
          calcMode: 'flat',
          flatAmount: '15.00',
          appliesToAll: true,
        }),
      ).rejects.toMatchObject({ status: 403 });
    });

    // 5. b_legal_entity trigger, created_by anti-forgery, and DELETE false.
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        // Omitting legal_entity_id triggers b_legal_entity default fill.
        const filled = await client.query<{ legal_entity_id: string }>(
          `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
             (org_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
           VALUES ($1, 'AUTO_LE', 'Auto LE', 'other_deduction', 'flat', 5, 'USD', true, $2)
           RETURNING legal_entity_id`,
          [orgA.orgId, orgA.owner],
        );
        expect(filled.rows[0]?.legal_entity_id).toBe(orgA.legalEntityId);

        // Cross-org legal_entity_id is rejected by b_legal_entity / FK guard.
        await client.query('SAVEPOINT inv_b_le_sp');
        await expect(
          client.query(
            `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
               (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
             VALUES ($1, $2, 'FOREIGN_LE', 'Foreign LE', 'other_deduction', 'flat', 5, 'USD', true, $3)`,
            [orgA.orgId, orgB.legalEntityId, orgA.owner],
          ),
        ).rejects.toThrow();
        await client.query('ROLLBACK TO SAVEPOINT inv_b_le_sp');
        await client.query('RELEASE SAVEPOINT inv_b_le_sp');

        // Forged created_by is rejected by BEFORE INSERT trigger with 23514 (check_violation).
        await expectSqlRejects(
          client,
          `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
             (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
           VALUES ($1, $2, 'FORGED_BY', 'Forged By', 'other_deduction', 'flat', 5, 'USD', true, $3)`,
          [orgA.orgId, orgA.legalEntityId, orgA.admin],
          '23514',
          'forged created_by rejected',
        );

        // DELETE false (org_purge-only delete guard).
        await expectSqlRejects(
          client,
          `DELETE FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, orgARule.ruleId],
          '42501',
          'owner DELETE rejected',
        );
      },
    );

    // 6. mcp_sealed_closed and member_vy_sealed_closed: 0 rows visible and INSERT denied (42501).
    for (const sealedKind of ['mcp_read', 'mcp_engage_write', 'member_vy'] as const) {
      await withTenantCtx(
        {
          v: 1,
          org: orgA.orgId,
          actor: 'user',
          user: orgA.owner,
          role: 'owner',
          kind: sealedKind,
          le_scope: ['*'],
          flags: [],
        },
        async (client) => {
          const sel = await client.query(
            `SELECT id FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1`,
            [orgA.orgId],
          );
          expect(sel.rows, `${sealedKind} SELECT`).toHaveLength(0);
          await expectSqlRejects(
            client,
            `INSERT INTO ${dbIds.schema('hr')}.global_deduction_rule
               (org_id, legal_entity_id, code, label, kind, calc_mode, flat_amount, currency, applies_to_all, created_by)
             VALUES ($1, $2, 'SEALED_NOPE', 'Sealed', 'other_deduction', 'flat', 10, 'USD', true, $3)`,
            [orgA.orgId, orgA.legalEntityId, orgA.owner],
            '42501',
            `${sealedKind} INSERT`,
          );
        },
      );
    }

    // 7. PDPL employee erasure redacts employee-scoped rule while preserving org-wide rule.
    await adminPool.query(
      `UPDATE ${dbIds.schema('hr')}.payroll_employee
          SET status = 'ended',
              ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date,
              updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [orgA.orgId, empA.employeeId],
    );
    await orgA.exec(orgA.owner, 'hr.payroll.employee.erase', { employeeId: empA.employeeId });
    const afterErase = await adminPool.query<{ id: string; label: string; active: boolean; note: string | null }>(
      `SELECT id, label, active, note
         FROM ${dbIds.schema('hr')}.global_deduction_rule
        WHERE org_id = $1
        ORDER BY applies_to_all DESC`,
      [orgA.orgId],
    );
    expect(afterErase.rows).toEqual([
      { id: orgARule.ruleId, label: 'Org Withholding Tax', active: true, note: 'Org wide rule note' },
      { id: empARule.ruleId, label: 'Erased deduction rule', active: false, note: null },
    ]);

    // 8. org_purge deletes Org A rows in FK-safe order while keeping Org B completely intact.
    const dayMs = 86_400_000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ${dbIds.schema('kernel')}.tenant SET status = 'offboarding' WHERE org_id = $1`, [
        orgA.orgId,
      ]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ${dbIds.schema('kernel')}.audit_event
           (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 40 S40-5 invariant org_purge' });
    expect(purged.kind).toBe('purged');

    const leftA = await adminPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1`,
      [orgA.orgId],
    );
    const leftB = await adminPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${dbIds.schema('hr')}.global_deduction_rule WHERE org_id = $1`,
      [orgB.orgId],
    );
    expect(leftA.rows[0]?.n).toBe(0);
    expect(leftB.rows[0]?.n).toBe(1);
    expect(orgBRule.ruleId).toBeTruthy();

    // 9. Stage 40 SQL functions pin search_path = pg_catalog, pg_temp.
    const stage40Fns = [
      'global_deduction_rule_write_guard',
      'global_deduction_rule_delete_guard',
      'payroll_locale_columns_immutable',
      'payroll_line_money_scale_guard',
      'payroll_employment_money_scale_guard',
      'payroll_run_totals',
    ];
    const fnRows = await adminPool.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = ANY($2::text[])`,
      [dbIds.schema('hr'), stage40Fns],
    );
    expect(fnRows.rows.map((r) => r.proname).sort()).toEqual([...stage40Fns].sort());
    for (const row of fnRows.rows) {
      expect(row.proconfig ?? [], row.proname).toContain('search_path=pg_catalog, pg_temp');
    }
  });

  // ============================================================================
  // Pillar 2: Vietnam (vn) Zero-Regression
  // ============================================================================

  it('Pillar 2: preserves 100% Vietnam (vn) holidays, BHXH/BHYT/BHTN/KPCD/PIT, TT133 & TT99 GL postings, and VND 0-decimal enforcement', async () => {
    const vn133 = await setupOrg('p2-vn133', undefined, 'tt133');
    const vn99 = await setupOrg('p2-vn99', undefined, 'tt99');

    // 1. Vietnam statutory holidays retained intact (Tet, Hung Kings, 30/4, 1/5, 2/9).
    const vnHolidays = await vn133.query<HrOrgHolidayListResult>(vn133.owner, 'hr.attendance.holidays.list', {
      year: 2026,
    });
    const dates = vnHolidays.holidays.map((h) => h.date);
    expect(dates).toContain('2026-02-16');
    expect(dates).toContain('2026-04-26');
    expect(dates).toContain('2026-04-30');
    expect(dates).toContain('2026-05-01');
    expect(dates).toContain('2026-09-02');

    // 2. Full BHXH/BHYT/BHTN/KPCD/PIT calculation + TT133 and TT99 GL postings.
    for (const [label, o, expectedExpensePrefix] of [
      ['tt133', vn133, '642'],
      ['tt99', vn99, '642'],
    ] as const) {
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: `Nhan vien VN ${label}`,
        bankCode: 'VCB',
        accountNumber: '190388442211',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          baseWage: '30000000',
          region: 'I',
        },
      });
      const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
      const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      expect(sheet.run.currency, label).toBe('VND');
      expect(sheet.run.localizationPack, label).toBe('vn');
      expect(sheet.rules.length, `${label} rules_used`).toBeGreaterThan(0);

      const line = sheet.lines[0]!;
      expect(line.status, label).toBe('calculated');
      expect(money(line.figures!.employeeInsurance).greaterThan('0'), `${label} employeeInsurance`).toBe(true);
      expect(money(line.figures!.employerInsurance).greaterThan('0'), `${label} employerInsurance`).toBe(true);
      expect(money(line.figures!.unionFee).greaterThan('0'), `${label} unionFee`).toBe(true);
      expect(money(line.figures!.pit).greaterThan('0'), `${label} pit`).toBe(true);
      const breakdown = line.breakdown as { insurance?: { funds?: unknown[] } };
      expect((breakdown.insurance?.funds ?? []).length, `${label} insurance funds`).toBeGreaterThan(0);

      // Exact decimal.js net identity: gross - employeeInsurance - pit === net (zero deductions).
      const computedNet = money(line.figures!.gross)
        .minus(money(line.figures!.employeeInsurance))
        .minus(money(line.figures!.pit));
      expect(computedNet.equals(money(line.figures!.net)), `${label} net identity`).toBe(true);

      await o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: sheet.fingerprint,
        acceptFlags: true,
      });

      // payroll_run_totals retains cashLarge === 1 for VND run >= 5,000,000.
      const totals = await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          const r = await client.query<{ totals: Record<string, unknown> }>(
            `SELECT ${dbIds.schema('hr')}.payroll_run_totals($1::uuid) AS totals`,
            [run.runId],
          );
          return r.rows[0]!.totals;
        },
      );
      expect((totals.counts as Record<string, number>).cashLarge, `${label} cashLarge`).toBe(1);
      expect((totals.counts as Record<string, number>).badLines, `${label} badLines`).toBe(0);

      // Post via R3 Inbox approval under tt133 and tt99.
      const req = await o.exec<{ proposalId: string }>(
        o.admin,
        'kernel.proposal.request',
        { command: 'finance.payroll_posting.record', input: { runId: run.runId } },
        asUser(o.admin),
      );
      const inbox = await o.query<{ revision: number }>(o.owner, 'kernel.inbox.get', { id: req.proposalId });
      const posted = await o.exec<{ journalEntryId: string }>(o.owner, 'kernel.proposal.approve', {
        id: req.proposalId,
        revision: inbox.revision,
      });
      const glLines = (
        await adminPool.query<{ account_code: string; debit: string; credit: string }>(
          `SELECT account_code, debit::text, credit::text
             FROM ${dbIds.schema('finance')}.journal_line
            WHERE org_id = $1 AND entry_id = $2`,
          [o.orgId, posted.journalEntryId],
        )
      ).rows;
      expect(glLines.length, `${label} GL lines`).toBeGreaterThanOrEqual(4);
      expect(glLines.some((l) => l.account_code.startsWith(expectedExpensePrefix)), `${label} expense acct`).toBe(true);
      expect(glLines.some((l) => l.account_code.startsWith('334')), `${label} 334 payable`).toBe(true);
      expect(glLines.some((l) => l.account_code.startsWith('338')), `${label} 338 insurance`).toBe(true);
      const debitSum = glLines.reduce((acc, l) => acc.plus(money(l.debit)), money('0'));
      const creditSum = glLines.reduce((acc, l) => acc.plus(money(l.credit)), money('0'));
      expect(debitSum.equals(creditSum), `${label} balanced GL`).toBe(true);
    }

    // 3. VND 0-decimal enforcement: fractional VND journal voucher is refused with AMOUNT_SCALE (422).
    await expect(
      vn133.exec(
        vn133.admin,
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: {
            date: '2026-10-15',
            description: 'Fractional VND check',
            lines: [
              { account: '6422', partyId: null, debit: '1000.5', credit: '0' },
              { account: '1111', partyId: null, debit: '0', credit: '1000.5' },
            ],
          },
        },
        asUser(vn133.admin),
      ),
    ).rejects.toMatchObject({ code: 'AMOUNT_SCALE', status: 422 });
  });

  // ============================================================================
  // Pillar 3: Global Mode Zero VN Statutory & Holiday Leak (USD, EUR, JPY)
  // ============================================================================

  it('Pillar 3: guarantees zero VN holidays across all 6 HR surfaces, zero VN statutory payroll lines across USD/EUR/JPY, exact decimal.js Net, and cashLarge suppression', async () => {
    const vnOrg = await setupOrg('p3-vn');
    const usOrg = await setupOrg('p3-us', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    const euOrg = await setupOrg('p3-eu', { countryCode: 'DE', localizationPack: 'global', baseCurrency: 'EUR' });
    const jpOrg = await setupOrg('p3-jp', { countryCode: 'JP', localizationPack: 'global', baseCurrency: 'JPY' });

    // Seed employees & link member accounts for VN and Global orgs.
    const linkEmp = async (
      o: Awaited<ReturnType<typeof setupOrg>>,
      name: string,
      baseWage: string,
      userId: string,
    ) => {
      const emp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: name,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          baseWage,
          region: 'I',
        },
      });
      await adminPool.query(
        `UPDATE ${dbIds.schema('hr')}.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
        [o.orgId, emp.employeeId, userId],
      );
      return emp.employeeId as string;
    };

    const vnEmpId = await linkEmp(vnOrg, 'VN Holiday Staff', '20000000', vnOrg.member);
    const usEmpId = await linkEmp(usOrg, 'US Holiday Staff', '5250.50', usOrg.member);
    const euEmpId = await linkEmp(euOrg, 'EU Holiday Staff', '4320.75', euOrg.member);
    const jpEmpId = await linkEmp(jpOrg, 'JP Holiday Staff', '6000000', jpOrg.member);

    // 1. Holidays across ALL 6 HR surfaces: Global (USD/EUR/JPY) receives ZERO VN holidays while VN receives them.
    for (const [label, gOrg] of [
      ['USD', usOrg],
      ['EUR', euOrg],
      ['JPY', jpOrg],
    ] as const) {
      // (a) holidays.ts (admin & self)
      const adminHol = await gOrg.query<HrOrgHolidayListResult>(gOrg.owner, 'hr.attendance.holidays.list', {
        year: 2026,
      });
      expect(adminHol.holidays, `${label} admin holidays`).toEqual([]);
      const selfHol = await gOrg.query<HrSelfHolidayListResult>(gOrg.member, 'hr.self.holidays.list', {
        year: 2026,
      });
      expect(selfHol.holidays, `${label} self holidays`).toEqual([]);
    }

    // (b) Leave: submitting leave on 2026-04-30 (VN Reunification Day) counts 1 workday in Global vs 0 in VN;
    // workload availability returns [] holidays for Global vs VN statutory dates for VN.
    const usLeave = await usOrg.exec<HrSelfLeaveSubmitResult>(usOrg.member, 'hr.self.leave.request_submit', {
      startOn: '2026-04-30',
      endOn: '2026-04-30',
      kind: 'unpaid_leave',
      days: '1',
    });
    expect(usLeave.effectiveWorkdays).toBe(1);
    expect(usLeave.excludedHolidayCount).toBe(0);

    const vnLeave = await vnOrg.exec<HrSelfLeaveSubmitResult>(vnOrg.member, 'hr.self.leave.request_submit', {
      startOn: '2026-04-30',
      endOn: '2026-04-30',
      kind: 'unpaid_leave',
      days: '1',
    });
    expect(vnLeave.effectiveWorkdays).toBe(0);
    expect(vnLeave.excludedHolidayCount).toBe(1);

    const usWorkload = await usOrg.query<HrWorkloadAvailabilityResult>(usOrg.owner, 'hr.workload.availability', {
      startOn: '2026-04-25',
      endOn: '2026-05-05',
    });
    expect(usWorkload.holidays).toEqual([]);
    const vnWorkload = await vnOrg.query<HrWorkloadAvailabilityResult>(vnOrg.owner, 'hr.workload.availability', {
      startOn: '2026-04-25',
      endOn: '2026-05-05',
    });
    expect(vnWorkload.holidays.map((h) => h.date)).toContain('2026-04-30');

    // (c) Overtime: 2026-04-30 resolves as weekday with null holidayLabel for Global vs holiday for VN.
    const usOt = await usOrg.query<HrSelfOvertimePreviewResult>(usOrg.member, 'hr.self.overtime.preview', {
      workDate: '2026-04-30',
      hours: '2',
    });
    expect(usOt.resolvedDayType).toBe('weekday');
    expect(usOt.holidayLabel).toBeNull();
    const vnOt = await vnOrg.query<HrSelfOvertimePreviewResult>(vnOrg.member, 'hr.self.overtime.preview', {
      workDate: '2026-04-30',
      hours: '2',
    });
    expect(vnOt.resolvedDayType).toBe('holiday');

    // (d) Attendance: attendance log on 2026-04-30 triggers holiday_work anomaly in VN, NEVER in Global.
    await adminPool.query(
      `INSERT INTO ${dbIds.schema('hr')}.attendance_log
         (org_id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, check_in_method, worked_minutes, status)
       VALUES ($1, $2, $3, '2026-04-30', '2026-04-30T08:00:00Z', '2026-04-30T17:00:00Z', 'web', 480, 'present'),
              ($4, $5, $6, '2026-04-30', '2026-04-30T08:00:00Z', '2026-04-30T17:00:00Z', 'web', 480, 'present')`,
      [usOrg.orgId, usOrg.legalEntityId, usEmpId, vnOrg.orgId, vnOrg.legalEntityId, vnEmpId],
    );
    const usAtt = await usOrg.query<HrAttendanceListResult>(usOrg.owner, 'hr.attendance.list', { month: '2026-04' });
    expect(usAtt.logs[0]?.anomalies ?? []).not.toContain('holiday_work');
    const vnAtt = await vnOrg.query<HrAttendanceListResult>(vnOrg.owner, 'hr.attendance.list', { month: '2026-04' });
    expect(vnAtt.logs[0]?.anomalies ?? []).toContain('holiday_work');

    // (e) Shifts: shift assigned on 2026-04-30 triggers public_holiday conflict in VN, ZERO in Global.
    const usTpl = await usOrg.exec<HrShiftTemplateView>(usOrg.owner, 'hr.shift.template.create', {
      code: 'DAY',
      name: 'Day Shift',
      startMinute: 540,
      endMinute: 1080,
      breakMinutes: 60,
    });
    await usOrg.exec(usOrg.owner, 'hr.shift.assignment.upsert', {
      employeeId: usEmpId,
      shiftTemplateId: usTpl.id,
      workDate: '2026-04-30',
    });
    const usCov = await usOrg.query<HrShiftCoverageSnapshot>(usOrg.owner, 'hr.shift.coverage.read', {
      weekStart: '2026-04-27',
    });
    expect(usCov.conflicts.some((c) => c.kind === 'public_holiday')).toBe(false);

    const vnTpl = await vnOrg.exec<HrShiftTemplateView>(vnOrg.owner, 'hr.shift.template.create', {
      code: 'CA1',
      name: 'Ca sang',
      startMinute: 480,
      endMinute: 1020,
      breakMinutes: 60,
    });
    await vnOrg.exec(vnOrg.owner, 'hr.shift.assignment.upsert', {
      employeeId: vnEmpId,
      shiftTemplateId: vnTpl.id,
      workDate: '2026-04-30',
    });
    const vnCov = await vnOrg.query<HrShiftCoverageSnapshot>(vnOrg.owner, 'hr.shift.coverage.read', {
      weekStart: '2026-04-27',
    });
    expect(vnCov.conflicts.some((c) => c.kind === 'public_holiday')).toBe(true);

    // (f) Recruiting: interview slots on the next future weekday VN fixed holiday (30/4, 1/5, or 2/9)
    //     are available in Global and blocked in VN, while VN still returns slots on a nearby ordinary weekday.
    const { holidayDate, ordinaryWeekday } = nextFutureVnFixedHolidayPair();
    const usSlots = await usOrg.query<HrInterviewSlotsResult>(usOrg.owner, 'hr.recruiting.interview_slots', {
      interviewerUserId: usOrg.owner,
      from: `${holidayDate}T00:00:00Z`,
      to: `${holidayDate}T23:59:59Z`,
    });
    expect(usSlots.slots.length).toBeGreaterThan(0);
    const vnSlotsOnHoliday = await vnOrg.query<HrInterviewSlotsResult>(vnOrg.owner, 'hr.recruiting.interview_slots', {
      interviewerUserId: vnOrg.owner,
      from: `${holidayDate}T00:00:00Z`,
      to: `${holidayDate}T23:59:59Z`,
    });
    expect(vnSlotsOnHoliday.slots).toEqual([]);
    const vnSlotsOnOrdinaryDay = await vnOrg.query<HrInterviewSlotsResult>(
      vnOrg.owner,
      'hr.recruiting.interview_slots',
      {
        interviewerUserId: vnOrg.owner,
        from: `${ordinaryWeekday}T00:00:00Z`,
        to: `${ordinaryWeekday}T23:59:59Z`,
      },
    );
    expect(vnSlotsOnOrdinaryDay.slots.length).toBeGreaterThan(0);

    // 2. Multi-currency Global payroll lines across USD (2dp), EUR (2dp), JPY (0dp):
    //    zero VN statutory fields, rules_used = [], exact decimal.js net, and cashLarge = 0.
    const configs = [
      {
        label: 'USD',
        org: usOrg,
        empId: usEmpId,
        ratePct: '12.5',
        flatAmount: '150.25',
        advance: '200.10',
        damage: '25.05',
        otherDeduction: '10.00',
        expectedPit: '656.31', // 5250.50 * 0.125 = 656.3125 -> 656.31
        expectedNet: '4208.79', // 5250.50 - 656.31 - 200.10 - 25.05 - (150.25 + 10.00)
      },
      {
        label: 'EUR',
        org: euOrg,
        empId: euEmpId,
        ratePct: '15',
        flatAmount: '85.50',
        advance: '100.00',
        damage: '0',
        otherDeduction: '14.50',
        expectedPit: '648.11', // 4320.75 * 0.15 = 648.1125 -> 648.11
        expectedNet: '3472.64', // 4320.75 - 648.11 - 100.00 - 0 - (85.50 + 14.50)
      },
      {
        label: 'JPY',
        org: jpOrg,
        empId: jpEmpId,
        ratePct: '10',
        flatAmount: '25000',
        advance: '50000',
        damage: '5000',
        otherDeduction: '10000',
        expectedPit: '600000', // 6000000 * 0.10 = 600000
        expectedNet: '5310000', // 6000000 - 600000 - 50000 - 5000 - (25000 + 10000) >= 5M!
      },
    ] as const;

    for (const cfg of configs) {
      await cfg.org.exec(cfg.org.owner, 'hr.globalDeduction.rule.upsert', {
        code: `${cfg.label}_WHT`,
        label: `${cfg.label} Withholding`,
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        ratePct: cfg.ratePct,
        appliesToAll: true,
      });
      await cfg.org.exec(cfg.org.owner, 'hr.globalDeduction.rule.upsert', {
        code: `${cfg.label}_BEN`,
        label: `${cfg.label} Benefit`,
        kind: 'benefit_deduction',
        calcMode: 'flat',
        flatAmount: cfg.flatAmount,
        appliesToAll: false,
        employeeId: cfg.empId,
      });

      const run = await cfg.org.exec<HrRunWritten>(cfg.org.owner, 'hr.payroll.run.open', { month: '2026-10' });
      const sheet0 = await cfg.org.query<HrRunSheet>(cfg.org.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      const line0 = sheet0.lines[0]!;
      await cfg.org.exec(cfg.org.owner, 'hr.payroll.line.inputs.set', {
        lineId: line0.id,
        inputs: {
          advance: cfg.advance,
          deductions: [
            ...(cfg.damage !== '0' ? [{ label: 'Equipment damage', amount: cfg.damage, kind: 'damage' as const }] : []),
            { label: 'Misc fee', amount: cfg.otherDeduction, kind: 'other' as const },
          ],
        },
      });

      const sheet = await cfg.org.query<HrRunSheet>(cfg.org.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      expect(sheet.run.currency, cfg.label).toBe(cfg.label);
      expect(sheet.run.localizationPack, cfg.label).toBe('global');
      expect(sheet.rules, `${cfg.label} sheet rules`).toEqual([]);

      const line = sheet.lines[0]!;
      expect(line.status, cfg.label).toBe('calculated');
      expect(money(line.figures!.employeeInsurance).isZero(), `${cfg.label} empIns=0`).toBe(true);
      expect(money(line.figures!.employerInsurance).isZero(), `${cfg.label} erIns=0`).toBe(true);
      expect(money(line.figures!.unionFee).isZero(), `${cfg.label} union=0`).toBe(true);
      expect(money(line.figures!.pit).equals(money(cfg.expectedPit)), `${cfg.label} pit`).toBe(true);
      expect(money(line.figures!.net).equals(money(cfg.expectedNet)), `${cfg.label} net`).toBe(true);

      // Direct DB check on ludy_hr.payroll_line: zero VN statutory columns, funds = [], rules_used = [].
      const dbRow = (
        await adminPool.query<{
          employee_insurance: string;
          employer_insurance: string;
          union_fee: string;
          gross: string;
          pit: string;
          net: string;
          rules_used: unknown;
          breakdown: {
            insurance?: { funds?: unknown[] };
            deductions?: { advance?: string; damage?: string; other?: string };
          };
        }>(
          `SELECT employee_insurance::text, employer_insurance::text, union_fee::text,
                  gross::text, pit::text, net::text, rules_used, breakdown
             FROM ${dbIds.schema('hr')}.payroll_line
            WHERE org_id = $1 AND id = $2`,
          [cfg.org.orgId, line.id],
        )
      ).rows[0]!;
      expect(money(dbRow.employee_insurance).isZero(), `${cfg.label} db empIns`).toBe(true);
      expect(money(dbRow.employer_insurance).isZero(), `${cfg.label} db erIns`).toBe(true);
      expect(money(dbRow.union_fee).isZero(), `${cfg.label} db union`).toBe(true);
      expect(dbRow.rules_used, `${cfg.label} db rules_used`).toEqual([]);
      expect(dbRow.breakdown.insurance?.funds ?? [], `${cfg.label} db funds`).toEqual([]);

      // Exact decimal.js net identity: gross - pit - advance - damage - other = net.
      const ded = dbRow.breakdown.deductions ?? {};
      const expectedIdentity = money(dbRow.gross)
        .minus(money(dbRow.pit))
        .minus(money(ded.advance ?? '0'))
        .minus(money(ded.damage ?? '0'))
        .minus(money(ded.other ?? '0'));
      expect(expectedIdentity.equals(money(dbRow.net)), `${cfg.label} exact decimal.js Net identity`).toBe(true);

      await cfg.org.exec(cfg.org.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: sheet.fingerprint,
        acceptFlags: true,
      });

      // payroll_run_totals suppresses VN 5M VND cashLarge for global runs (even JPY 5,310,000 >= 5M).
      const totals = await withTenantCtx(
        { v: 1, org: cfg.org.orgId, actor: 'user', user: cfg.org.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          const r = await client.query<{ totals: Record<string, unknown> }>(
            `SELECT ${dbIds.schema('hr')}.payroll_run_totals($1::uuid) AS totals`,
            [run.runId],
          );
          return r.rows[0]!.totals;
        },
      );
      expect(totals.currency, `${cfg.label} totals currency`).toBe(cfg.label);
      expect(totals.localizationPack, `${cfg.label} totals pack`).toBe('global');
      expect((totals.counts as Record<string, number>).cashLarge, `${cfg.label} cashLarge suppressed`).toBe(0);
      expect((totals.counts as Record<string, number>).badLines, `${cfg.label} badLines`).toBe(0);
    }
  });

  // ============================================================================
  // Pillar 4: Multi-Currency GL Posting & Finance Bridge Isolation
  // ============================================================================

  it('Pillar 4: posts balanced us_gaap/uk_gaap/ifrs_sme GL with assertBookAmount validation, refuses currency mismatch (422), and unlocks Finance budget bridge with apps_off fallback', async () => {
    const usOrg = await setupOrg(
      'p4-us',
      { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' },
      'us_gaap',
    );
    const ukOrg = await setupOrg(
      'p4-uk',
      { countryCode: 'GB', localizationPack: 'global', baseCurrency: 'GBP' },
      'uk_gaap',
    );
    const jpOrg = await setupOrg(
      'p4-jp',
      { countryCode: 'JP', localizationPack: 'global', baseCurrency: 'JPY' },
      'ifrs_sme',
    );

    // 1. Balanced multi-currency GL posting under us_gaap (USD), uk_gaap (GBP), and ifrs_sme (JPY).
    for (const [label, o, wage] of [
      ['us_gaap', usOrg, '5000.50'],
      ['uk_gaap', ukOrg, '4200.25'],
      ['ifrs_sme', jpOrg, '550000'],
    ] as const) {
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        legalEntityId: o.legalEntityId,
        displayName: `GL Staff ${label}`,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          baseWage: wage,
          region: 'I',
        },
      });
      await o.exec(o.owner, 'hr.globalDeduction.rule.upsert', {
        code: 'TAX10',
        label: 'Voluntary Tax',
        kind: 'withholding_tax',
        calcMode: 'pct_of_gross',
        ratePct: '10',
        appliesToAll: true,
      });

      const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
      const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      await o.exec(o.owner, 'hr.payroll.run.approve', {
        runId: run.runId,
        fingerprint: sheet.fingerprint,
        acceptFlags: true,
      });

      const req = await o.exec<{ proposalId: string }>(
        o.admin,
        'kernel.proposal.request',
        { command: 'finance.payroll_posting.record', input: { runId: run.runId } },
        asUser(o.admin),
      );
      const inbox = await o.query<{ revision: number }>(o.owner, 'kernel.inbox.get', { id: req.proposalId });
      const posted = await o.exec<{ journalEntryId: string }>(o.owner, 'kernel.proposal.approve', {
        id: req.proposalId,
        revision: inbox.revision,
      });
      const glLines = (
        await adminPool.query<{ account_code: string; debit: string; credit: string }>(
          `SELECT account_code, debit::text, credit::text
             FROM ${dbIds.schema('finance')}.journal_line
            WHERE org_id = $1 AND entry_id = $2
            ORDER BY account_code ASC`,
          [o.orgId, posted.journalEntryId],
        )
      ).rows;
      expect(glLines.map((l) => l.account_code), `${label} accounts`).toEqual(['2110', '2220', '6200']);
      const debitSum = glLines.reduce((acc, l) => acc.plus(money(l.debit)), money('0'));
      const creditSum = glLines.reduce((acc, l) => acc.plus(money(l.credit)), money('0'));
      expect(debitSum.equals(creditSum), `${label} balanced`).toBe(true);
      expect(debitSum.equals(money(wage)), `${label} gross match`).toBe(true);
    }

    // 2. assertBookAmount currency-scale validation via finance.journal_voucher.record (USD 2dp & JPY 0dp).
    await expect(
      usOrg.exec(
        usOrg.admin,
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: {
            date: '2026-10-15',
            description: 'Over-scale USD',
            lines: [
              { account: '6200', partyId: null, debit: '100.555', credit: '0' },
              { account: '2110', partyId: null, debit: '0', credit: '100.555' },
            ],
          },
        },
        asUser(usOrg.admin),
      ),
    ).rejects.toMatchObject({ code: 'AMOUNT_SCALE', status: 422 });
    await expect(
      jpOrg.exec(
        jpOrg.admin,
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: {
            date: '2026-10-15',
            description: 'Over-scale JPY',
            lines: [
              { account: '6200', partyId: null, debit: '500.5', credit: '0' },
              { account: '2110', partyId: null, debit: '0', credit: '500.5' },
            ],
          },
        },
        asUser(jpOrg.admin),
      ),
    ).rejects.toMatchObject({ code: 'AMOUNT_SCALE', status: 422 });

    // 3. Currency mismatch fail-closed (422 HR_POSTING_CURRENCY_MISMATCH) on BOTH payroll run AND contractor payout.
    const novRun = await usOrg.exec<HrRunWritten>(usOrg.owner, 'hr.payroll.run.open', { month: '2026-11' });
    const novSheet = await usOrg.query<HrRunSheet>(usOrg.owner, 'hr.payroll.run.sheet', { runId: novRun.runId });
    await usOrg.exec(usOrg.owner, 'hr.payroll.run.approve', {
      runId: novRun.runId,
      fingerprint: novSheet.fingerprint,
      acceptFlags: true,
    });
    const contractor = await usOrg.exec<{ contractorId: string }>(usOrg.owner, 'hr.contractor.create', {
      legalEntityId: usOrg.legalEntityId,
      displayName: 'Mismatch Contractor US',
      residencyStatus: 'resident',
      bankCode: 'CHASUS33',
      bankAccount: 'US89370400440532013000',
    });
    const payout = await usOrg.exec<HrContractorPayoutWriteResult>(usOrg.owner, 'hr.contractor.payout.create', {
      contractorId: contractor.contractorId,
      payoutDate: '2026-11-15',
      description: 'November advisory',
      costFunction: 'admin',
      grossAmount: '1200.00',
      paymentMethod: 'bank',
    });
    await usOrg.exec(usOrg.owner, 'hr.contractor.payout.approve', { payoutId: payout.payoutId });

    // Flip tenant base_currency away from USD -> both payroll posting and contractor posting fail closed 422.
    await adminPool.query(
      `UPDATE ${dbIds.schema('kernel')}.tenant SET base_currency = 'EUR' WHERE org_id = $1`,
      [usOrg.orgId],
    );
    await expect(
      usOrg.exec(usOrg.admin, 'kernel.proposal.request', {
        command: 'finance.payroll_posting.record',
        input: { runId: novRun.runId },
      }),
    ).rejects.toMatchObject({ code: 'HR_POSTING_CURRENCY_MISMATCH', status: 422 });
    await expect(
      usOrg.exec(usOrg.admin, 'hr.contractor.posting.submit', {
        payoutMonth: '2026-11',
        payoutIds: [payout.payoutId],
      }),
    ).rejects.toMatchObject({ code: 'HR_POSTING_CURRENCY_MISMATCH', status: 422 });
    await adminPool.query(
      `UPDATE ${dbIds.schema('kernel')}.tenant SET base_currency = 'USD' WHERE org_id = $1`,
      [usOrg.orgId],
    );

    // 4. hr.budget.forecast.get unlocks Finance revenue bridge with 0% VN employer burden, zero Finance mutations,
    //    and graceful apps_off fallback.
    await usOrg.exec(usOrg.owner, 'finance.opening_balance.post', {
      asOf: '2026-01-01',
      rows: [
        { rowNo: 1, accountCode: '1010', accountName: '', debit: '150000.00', credit: '' },
        { rowNo: 2, accountCode: '3000', accountName: '', debit: '', credit: '150000.00' },
      ],
    });
    const seeded = await usOrg.exec<HrBudgetPlanSeedBaselineResult>(
      usOrg.owner,
      'hr.budget.plan.seed_baseline',
      {
        legalEntityId: usOrg.legalEntityId,
        fiscalYear: 2026,
        mode: 'annual_org',
        targetRevenueVnd: '50000.00',
        targetPayrollPctOfRevenue: '25',
        fallbackMonthlyCapVnd: '12500.00',
      },
    );
    expect(seeded.currency).toBe('USD');
    expect(seeded.localizationPack).toBe('global');

    const journalCountBefore = (
      await adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${dbIds.schema('finance')}.journal_entry WHERE org_id = $1`,
        [usOrg.orgId],
      )
    ).rows[0]!.n;

    const forecast = await usOrg.query<HrBudgetForecastResult>(usOrg.owner, 'hr.budget.forecast.get', {
      legalEntityId: usOrg.legalEntityId,
      startMonth: '2026-10',
      horizonMonths: 6,
      includeTetAccrual: true,
      includeUnionFee: true,
    });
    expect(forecast.currency).toBe('USD');
    expect(forecast.localizationPack).toBe('global');
    expect(forecast.revenueBridge.financeAppEnabled).toBe(true);
    expect(forecast.revenueBridge.cashBalanceVnd).toBe('150000.00');
    expect(forecast.totals.totalEmployerBurdenVnd).toBe('0');
    expect(forecast.totals.totalTetAccrualVnd).toBe('0');
    expect(forecast.totals.totalTetPayoutCliffVnd).toBe('0');

    const journalCountAfter = (
      await adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${dbIds.schema('finance')}.journal_entry WHERE org_id = $1`,
        [usOrg.orgId],
      )
    ).rows[0]!.n;
    expect(journalCountAfter).toBe(journalCountBefore);

    await adminPool.query(
      `UPDATE ${dbIds.schema('kernel')}.tenant SET apps_off = ARRAY['finance'] WHERE org_id = $1`,
      [usOrg.orgId],
    );
    const fallbackForecast = await usOrg.query<HrBudgetForecastResult>(usOrg.owner, 'hr.budget.forecast.get', {
      legalEntityId: usOrg.legalEntityId,
      startMonth: '2026-10',
      horizonMonths: 6,
    });
    expect(fallbackForecast.revenueBridge.financeAppEnabled).toBe(false);
    expect(fallbackForecast.revenueBridge.revenueSource).toBe('manual_target');
    expect(fallbackForecast.revenueBridge.monthlyRevenueVnd).toBe('50000.00');
  });

  // ============================================================================
  // Pillar 5: Payslip PDF Self-Isolation & Step-Up MFA Formula-Safe CSV Export
  // ============================================================================

  it('Pillar 5: enforces English payslip PDF self-isolation, fresh MFA STEP_UP_REQUIRED on CSV export, audit-before-decrypt zero PII, and all 6 CSV formula prefixes', async () => {
    const o = await setupOrg('p5-pdf-csv', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    // Seed employees covering formula-injection prefixes: =, +, -, @, leading tab+formula, leading CR+formula.
    const empEq = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: '=CMD|Alice Formula',
      accountNumber: 'US110000111122223333',
      bankCode: 'CHASUS33',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '5000.00', region: 'I' },
    });
    const empPlus = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: '+SUM(1,2) Bob Plus',
      accountNumber: 'US220000111122224444',
      bankCode: 'BOFAUS3N',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '4100.50', region: 'I' },
    });
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: '-2+3 Carol Minus',
      accountNumber: 'US330000111122225555',
      bankCode: 'CITIUS33',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '3800.00', region: 'I' },
    });
    const empAt = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: '@SUM(A1) Dave At',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '3200.00', region: 'I' },
    });

    await adminPool.query(
      `UPDATE ${dbIds.schema('hr')}.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, empEq.employeeId, o.member],
    );
    await adminPool.query(
      `UPDATE ${dbIds.schema('hr')}.payroll_employee SET user_id = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, empPlus.employeeId, o.member2],
    );

    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
    await o.exec(o.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: sheet.fingerprint,
      acceptFlags: true,
    });

    const lineEq = sheet.lines.find((l) => l.employeeId === empEq.employeeId)!;
    const linePlus = sheet.lines.find((l) => l.employeeId === empPlus.employeeId)!;

    // 1. Payslip PDF: owner/admin allowed; member/viewer refused on admin route; self route enforces self-only isolation.
    //    Decode deflated Identity-H Unicode text (ToUnicode CMap) on Global admin/self PDFs AND a VN positive control.
    const adminPdf = await o.query<HrPayslipPdfResult>(o.owner, 'hr.payroll.line.payslipPdf', {
      lineId: lineEq.id,
    });
    expect(adminPdf.currency).toBe('USD');
    expect(adminPdf.localizationPack).toBe('global');
    const adminPdfBytes = Buffer.from(adminPdf.pdfBase64, 'base64');
    expect(adminPdfBytes.subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');
    const adminPdfText = decodePdfUnicode(adminPdf.pdfBase64);
    expect(adminPdfText).toContain('PAYSLIP');
    expect(adminPdfText).toContain('NET PAY');
    expect(adminPdfText).toContain('USD');
    expect(adminPdfText).not.toMatch(/PHIẾU LƯƠNG|Bảo hiểm bắt buộc|Thuế TNCN|BHXH|BHYT|BHTN|KPCD/);

    await expect(
      o.query(o.member, 'hr.payroll.line.payslipPdf', { lineId: lineEq.id }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.payroll.line.payslipPdf', { lineId: lineEq.id }),
    ).rejects.toMatchObject({ status: 403 });

    const selfPdf = await o.query<HrPayslipPdfResult>(o.member, 'hr.self.payslip.pdf', {
      lineId: lineEq.id,
    });
    expect(Buffer.from(selfPdf.pdfBase64, 'base64').subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');
    const selfPdfText = decodePdfUnicode(selfPdf.pdfBase64);
    expect(selfPdfText).toContain('PAYSLIP');
    expect(selfPdfText).toContain('NET PAY');
    expect(selfPdfText).toContain('USD');
    expect(selfPdfText).not.toMatch(/PHIẾU LƯƠNG|Bảo hiểm bắt buộc|Thuế TNCN|BHXH|BHYT|BHTN|KPCD/);

    // Positive control: a Vietnam (vn) payslip PDF decodes to Vietnamese statutory headings & deduction lines.
    const vnPdfCtrl = await setupOrg('p5-vn-pdf-ctrl');
    await vnPdfCtrl.exec<HrWritten>(vnPdfCtrl.owner, 'hr.payroll.employee.add', {
      legalEntityId: vnPdfCtrl.legalEntityId,
      displayName: 'Nguyen Van Control',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '25000000', region: 'I' },
    });
    const vnCtrlRun = await vnPdfCtrl.exec<HrRunWritten>(vnPdfCtrl.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const vnCtrlSheet = await vnPdfCtrl.query<HrRunSheet>(vnPdfCtrl.owner, 'hr.payroll.run.sheet', {
      runId: vnCtrlRun.runId,
    });
    const vnCtrlPdf = await vnPdfCtrl.query<HrPayslipPdfResult>(vnPdfCtrl.owner, 'hr.payroll.line.payslipPdf', {
      lineId: vnCtrlSheet.lines[0]!.id,
    });
    expect(Buffer.from(vnCtrlPdf.pdfBase64, 'base64').subarray(0, 8).toString('ascii')).toBe('%PDF-1.7');
    const vnCtrlText = decodePdfUnicode(vnCtrlPdf.pdfBase64);
    expect(vnCtrlText).toContain('PHIẾU LƯƠNG');
    expect(vnCtrlText).toContain('Bảo hiểm bắt buộc');
    expect(vnCtrlText).toContain('Thuế TNCN');

    // Peer member and viewer cannot download another employee's payslip PDF (404 / 403).
    await expect(
      o.query(o.member, 'hr.self.payslip.pdf', { lineId: linePlus.id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      o.query(o.viewer, 'hr.self.payslip.pdf', { lineId: lineEq.id }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Generic CSV bank export: requires fresh MFA (aal1 & stale mfaAt -> 403 STEP_UP_REQUIRED); member/viewer -> 403.
    await expect(
      o.query(o.owner, 'hr.payroll.bank_file.exportCsv', { runId: run.runId }, asUser(o.owner)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(
      o.query(o.owner, 'hr.payroll.bank_file.exportCsv', { runId: run.runId }, asStaleMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    await expect(
      o.query(o.member, 'hr.payroll.bank_file.exportCsv', { runId: run.runId }, asMfa(o.member)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.query(o.viewer, 'hr.payroll.bank_file.exportCsv', { runId: run.runId }, asMfa(o.viewer)),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Audit-before-decrypt: even when export fails because empAt lacks bank account, the sensitive read audit
    //    row is committed BEFORE any bank decryption attempt, and error carries count only (never names).
    await expect(
      o.query(o.owner, 'hr.payroll.bank_file.exportCsv', { runId: run.runId }, asMfa(o.owner)),
    ).rejects.toMatchObject({ code: 'HR_BANK_ACCOUNT_MISSING', status: 422 });

    const preDecryptAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ${dbIds.schema('kernel')}.audit_event
        WHERE org_id = $1 AND command = 'hr.payroll.bank_file.exportCsv'`,
      [o.orgId],
    );
    expect(preDecryptAudits.rows.length).toBeGreaterThanOrEqual(1);

    // Add missing bank details for empAt, then export CSV with hostile formula paymentNote.
    await o.exec(o.owner, 'hr.payroll.employee.edit', {
      employeeId: empAt.employeeId,
      accountNumber: 'US440000111122226666',
      bankCode: 'WFBIUS6S',
    });

    const csvRes = await o.query<HrBankFileCsvExportResult>(
      o.owner,
      'hr.payroll.bank_file.exportCsv',
      { runId: run.runId, paymentNote: '\t=HYPERLINK("https://evil.example")' },
      asMfa(o.owner),
    );
    expect(csvRes.currency).toBe('USD');
    expect(csvRes.rowCount).toBe(4);
    expect(csvRes.totalAmount).toBe('16100.50');
    expect(csvRes.csv).toContain("'=CMD|Alice Formula");
    expect(csvRes.csv).toContain("'+SUM(1,2) Bob Plus");
    expect(csvRes.csv).toContain("'-2+3 Carol Minus");
    expect(csvRes.csv).toContain("'@SUM(A1) Dave At");
    expect(csvRes.csv).toContain("'=HYPERLINK(");

    // Also verify CR-prefixed formula note neutralizes cleanly and neutralizeFormulaText covers all 6 prefixes directly.
    const csvCr = await o.query<HrBankFileCsvExportResult>(
      o.owner,
      'hr.payroll.bank_file.exportCsv',
      { runId: run.runId, paymentNote: '\r+1+1' },
      asMfa(o.owner),
    );
    expect(csvCr.csv).toContain("'+1+1");
    for (const prefix of ['=', '+', '-', '@', '\t', '\r'] as const) {
      expect(neutralizeFormulaText(`${prefix}PAYLOAD`), `prefix ${JSON.stringify(prefix)}`).toBe(`'${prefix}PAYLOAD`);
    }

    // Audit rows contain ZERO raw names, ZERO account numbers, ZERO payout amounts.
    const allCsvAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ${dbIds.schema('kernel')}.audit_event
        WHERE org_id = $1 AND command = 'hr.payroll.bank_file.exportCsv'`,
      [o.orgId],
    );
    const auditBlob = JSON.stringify(allCsvAudits.rows);
    expect(auditBlob).not.toContain('US110000111122223333');
    expect(auditBlob).not.toContain('US220000111122224444');
    expect(auditBlob).not.toContain('Alice Formula');
    expect(auditBlob).not.toContain('Bob Plus');
    expect(auditBlob).not.toContain('16100.50');
  });

  // ============================================================================
  // Pillar 6: Ly 3 Deterministic Checks, Metered Brief Guard & Content-Free Vy Watches
  // ============================================================================

  it('Pillar 6: verifies Ly 3 llmCost: 0 checks, PayrollPromptLeakError guard, deterministic AI-off brief, and content-free VyTasksRail watches', async () => {
    expect(AI_FEATURES['hr.global_payroll_brief']).toBe('hr');

    // 1. All 3 llmCost: 0 checks (exact +/-25% boundary + missing payout + VN statutory leak guard).
    const unitChecks = evaluateGlobalPayrollDeterministicChecks({
      currency: 'USD',
      priorMonth: '2026-09',
      rows: [
        { alias: 'E1', currentNet: '5000.00', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: false },
        { alias: 'E2', currentNet: '3000.00', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: true },
        { alias: 'E3', currentNet: '4999.60', priorNet: '4000.00', sameCurrency: true, missingPayoutDetails: false },
        {
          alias: 'E4',
          currentNet: '4000.00',
          priorNet: '4000.00',
          sameCurrency: true,
          missingPayoutDetails: false,
          employeeInsurance: '50.00',
          vnRulesUsedCount: 1,
        },
      ],
    });
    expect(unitChecks).toHaveLength(3);
    expect(unitChecks.every((c) => c.llmCost === 0)).toBe(true);
    expect(unitChecks.find((c) => c.code === 'global_missing_payout_details')).toMatchObject({
      severity: 'warn',
      count: 1,
      aliases: ['E2'],
      llmCost: 0,
    });
    expect(unitChecks.find((c) => c.code === 'global_net_variance_outlier')).toMatchObject({
      severity: 'warn',
      count: 2,
      aliases: ['E1', 'E2'],
      llmCost: 0,
    });
    expect(unitChecks.find((c) => c.code === 'global_vn_statutory_leak_guard')).toMatchObject({
      severity: 'warn',
      count: 1,
      aliases: ['E4'],
      llmCost: 0,
    });

    // 2. PayrollPromptLeakError guard rejects raw names, non-E aliases, emails, or extra keys BEFORE early return.
    const cleanSource: HrGlobalPayrollBriefSource = {
      month: '2026-10',
      priorMonth: '2026-09',
      currency: 'USD',
      runStatus: 'draft',
      employeeCount: 1,
      payableCount: 1,
      totalGross: '5000.00',
      totalWithholding: '500.00',
      totalNet: '4500.00',
      missingPayoutAliases: ['E1'],
      varianceOutlierAliases: [],
      vnStatutoryLeakAliases: [],
      employees: [
        {
          alias: 'E1',
          currentGross: '5000.00',
          currentNet: '4500.00',
          priorNet: '4500.00',
          netVariancePct: '0.00',
          isVarianceOutlier: false,
          missingPayoutDetails: true,
          vnStatutoryLeak: false,
        },
      ],
    };
    const { prompt } = buildGlobalPayrollBriefPrompt(
      { language: 'en', source: cleanSource },
      ['Secret Employee Name'],
    );
    expect(prompt).toContain('E1');
    expect(prompt).not.toContain('Secret Employee Name');

    expect(() =>
      buildGlobalPayrollBriefPrompt(
        {
          language: 'en',
          source: { ...cleanSource, leakedName: 'Secret Employee Name' } as unknown as HrGlobalPayrollBriefSource,
        },
        ['Secret Employee Name'],
      ),
    ).toThrow(PayrollPromptLeakError);

    await expect(
      askGlobalPayrollBrief(
        { language: 'en', source: { ...cleanSource, missingPayoutAliases: ['SecretEmployee'] } },
        { generate: null, aiDisabledReason: 'off', forbidden: ['SecretEmployee'] },
      ),
    ).rejects.toThrow(PayrollPromptLeakError);

    // 3. Live DB Global org: deterministic AI-off brief + content-free VyTasksRail watches.
    const gOrg = await setupOrg('p6-ly-vy', {
      countryCode: 'US',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const emp1 = await gOrg.exec<HrWritten>(gOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: gOrg.legalEntityId,
      displayName: 'Canary Private Name One',
      accountNumber: 'US990000111122227777',
      bankCode: 'CHASUS33',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '5000.00', region: 'I' },
    });
    await gOrg.exec<HrWritten>(gOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: gOrg.legalEntityId,
      displayName: 'Canary Missing Bank Two',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '4000.00', region: 'I' },
    });

    const sepRun = await gOrg.exec<HrRunWritten>(gOrg.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const sepSheet = await gOrg.query<HrRunSheet>(gOrg.owner, 'hr.payroll.run.sheet', { runId: sepRun.runId });
    await gOrg.exec(gOrg.owner, 'hr.payroll.run.approve', {
      runId: sepRun.runId,
      fingerprint: sepSheet.fingerprint,
      acceptFlags: true,
    });
    await gOrg.exec(gOrg.owner, 'hr.payroll.employment.add', {
      employeeId: emp1.employeeId,
      effectiveFrom: '2026-10-01',
      contractType: 'indefinite',
      baseWage: '7000.00',
      region: 'I',
    });
    const octRun = await gOrg.exec<HrRunWritten>(gOrg.owner, 'hr.payroll.run.open', { month: '2026-10' });

    const brief = await generateHrGlobalPayrollBrief(
      hrGlobalPayrollAi(null, new DraftBudget()),
      {
        read: (input) => gOrg.query<HrGlobalPayrollBriefSourceData>(gOrg.owner, 'hr.globalPayroll.brief.read', input),
        isAiStopped: async () => true,
        record: (auditInput) => gOrg.exec(gOrg.owner, 'hr.globalPayroll.brief.audit', auditInput),
      },
      rt,
      gOrg.orgId,
      asMfa(gOrg.owner),
      { runId: octRun.runId!, lang: 'en' },
    );
    expect(brief.currency).toBe('USD');
    expect(brief.localizationPack).toBe('global');
    expect(brief.tainted).toBe(true);
    expect(brief.humanApprovalRequired).toBe(true);
    expect(brief.ai).toEqual({ ok: false, reason: 'off' });
    expect(brief.checks).toHaveLength(3);
    expect(brief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(brief.checks.find((c) => c.code === 'global_missing_payout_details')?.count).toBe(1);
    expect(brief.checks.find((c) => c.code === 'global_net_variance_outlier')?.count).toBe(1);
    expect(brief.checks.find((c) => c.code === 'global_vn_statutory_leak_guard')?.count).toBe(0);

    const briefAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ${dbIds.schema('kernel')}.audit_event
        WHERE org_id = $1 AND command = 'hr.globalPayroll.brief.audit'`,
      [gOrg.orgId],
    );
    expect(briefAudits.rows.length).toBeGreaterThanOrEqual(1);
    const briefAuditStr = JSON.stringify(briefAudits.rows).replace(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
      '<uuid>',
    );
    expect(briefAuditStr).not.toContain('Canary Private Name One');
    expect(briefAuditStr).not.toContain('Canary Missing Bank Two');
    expect(briefAuditStr).not.toContain('7000');

    // Content-free VyTasksRail watches: visible to owner/admin, hidden from member/viewer, zero PII/amounts.
    const ownerFeed = await gOrg.query<HrActionFeedResult>(gOrg.owner, 'hr.action_feed', {});
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.find((i) => i.id === 'global-payroll-draft-open')).toMatchObject({
      category: 'global_payroll_draft_open',
      count: 1,
      href: '/hr/payroll',
      tabHint: 'global_close',
    });
    expect(ownerFeed.items.find((i) => i.id === 'global-payroll-missing-payout-details')).toMatchObject({
      category: 'global_payroll_missing_payout_details',
      count: 1,
      href: '/hr/employees',
    });
    expect(ownerFeed.items.some((i) => i.id === 'draft-payroll-runs')).toBe(false);
    const feedJson = JSON.stringify(ownerFeed).replace(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi,
      '<uuid>',
    );
    expect(feedJson).not.toContain('Canary Private Name One');
    expect(feedJson).not.toContain('Canary Missing Bank Two');
    expect(feedJson).not.toContain('US990000111122227777');
    expect(feedJson).not.toContain('7000');

    const memberFeed = await gOrg.query<HrActionFeedResult>(gOrg.member, 'hr.action_feed', {});
    expect(memberFeed.items.some((i) => i.id === 'global-payroll-draft-open')).toBe(false);
    expect(memberFeed.items.some((i) => i.id === 'global-payroll-missing-payout-details')).toBe(false);

    // Viewer receives fail-closed empty action feed with zero Global watches and 0 LLM cost;
    // both member and viewer are rejected 403 on hr.globalPayroll.brief.read.
    const viewerFeed = await gOrg.query<HrActionFeedResult>(gOrg.viewer, 'hr.action_feed', {});
    expect(viewerFeed.callerRole).toBe('viewer');
    expect(viewerFeed.items).toEqual([]);
    expect(viewerFeed.llmCost).toBe(0);
    await expect(
      gOrg.query(gOrg.member, 'hr.globalPayroll.brief.read', { runId: octRun.runId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      gOrg.query(gOrg.viewer, 'hr.globalPayroll.brief.read', { runId: octRun.runId }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
