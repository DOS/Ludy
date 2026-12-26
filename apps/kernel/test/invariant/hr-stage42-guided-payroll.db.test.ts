// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-5 Wave 2 (#12354, docs/plan/payroll.md section 44):
// Self-contained PostgreSQL 17 security invariant suite for the 3-Step Guided Payroll Run.
// 1. RBAC: member and viewer are refused (403) on hr.payroll.guided.{state,brief,sync_all,publish_payslips}.
// 2. Approval gate: hr.payroll.run.approve is R3 with no agent approver, refuses a missing or stale second
//    factor (403 STEP_UP_REQUIRED) and a stale fingerprint (409 HR_RUN_CHANGED).
// 3. Tenancy and legal entity isolation: another org gets 404 on a run id; a narrow le_scope is refused.
// 4. Global mode: VN-only sync sources are skipped and no VN statutory wording appears.
// 5. AI off: four deterministic llmCost 0 checks; Vy watches carry no names, amounts or ids of people.
// 6. Freeze and idempotency: sync_all refuses an approved run, publish refuses a draft, and a repeated
//    publish creates no second receipt, email, mail message or chat delivery.
// 7. audit_event holds no salary amount or employee PII.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PayrollPromptLeakError, askGuidedPayrollBrief } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrPayrollGuidedBriefAuditInput,
  HrPayrollGuidedBriefAsk,
  HrPayrollGuidedStateResult,
  HrPayrollGuidedSyncAllResult,
  HrRunSheet,
  HrRunWritten,
  HrWritten,
  TodayItem,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type UserActor,
} from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  payrollGuidedPublishPayslips,
  payrollGuidedState,
  payrollGuidedSyncAll,
  type HrGuidedPayrollBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { generateHrGuidedPayrollBrief, hrGuidedPayrollAi } from '../../src/hr-guided-payroll-ai.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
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

const RAW_CCCD = '079095000044';
const RAW_TAX = '8012344242';
const RAW_BHXH = '7920124242';
const RAW_BANK = '19038888424242';
const NAME_FULL = 'Tran Thi Invariant S425';
const NAME_MISSING = 'Le Van Invariant S425';
const WAGE_FULL = '18437000';
const WAGE_MISSING = '15219000';

suite('Stage 42 S42-5 Guided Payroll Security Invariants (#12354)', () => {
  const dbName = `ludy_inv_hr42w2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const session = (userId: string, mfaAgeSeconds: number | null): UserActor =>
    mfaAgeSeconds === null
      ? { type: 'user', userId, aal: 'aal1', sessionId: randomUUID() }
      : {
          type: 'user',
          userId,
          aal: 'aal2',
          mfaAt: Math.floor(Date.now() / 1000) - mfaAgeSeconds,
          sessionId: randomUUID(),
        };

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    appPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) await dropTestDatabase(ADMIN, dbName);
  });

  async function setupOrg(
    prefix: string,
    locale?: { countryCode: string; localizationPack: 'vn' | 'global'; baseCurrency: string },
  ) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr42w2-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr42w2-inv.test`,
        name: `${role} S425`,
      });
    const owner = await person('owner');
    const admin = await person('admin');
    const staff = await person('staff');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, session(owner, 0), `Org S425 ${tag}`, undefined, undefined, locale);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, staff, viewer],
    );
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const exec = <O>(userId: string, name: string, input: unknown = {}, actor = session(userId, 0)) =>
      rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}, actor = session(userId, 0)) =>
      rt.query<O>(name, input, { actor, orgId });
    return { orgId, legalEntityId, owner, admin, staff, viewer, exec, query };
  }

  type Org = Awaited<ReturnType<typeof setupOrg>>;

  /** One complete and one incomplete VN employee, plus a synced draft run for 2026-09. */
  async function setupVnDraft(o: Org) {
    const employment = (baseWage: string) => ({
      effectiveFrom: '2026-01-01',
      contractType: 'indefinite',
      baseWage,
      region: 'I',
    });
    const full = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: NAME_FULL,
      userId: o.staff,
      identityNumber: RAW_CCCD,
      taxCode: RAW_TAX,
      insuranceNumber: RAW_BHXH,
      bankCode: 'VCB',
      accountNumber: RAW_BANK,
      employment: employment(WAGE_FULL),
    });
    const missing = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: NAME_MISSING,
      employment: employment(WAGE_MISSING),
    });
    const sync = await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', {
      month: '2026-09',
      legalEntityId: o.legalEntityId,
      openIfMissing: true,
    });
    return { full, missing, sync };
  }

  const sheetOf = (o: Org, runId: string) => o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId });

  function expectNoPayrollData(value: unknown, extra: readonly string[] = []) {
    const blob = JSON.stringify(value);
    for (const secret of [
      NAME_FULL,
      NAME_MISSING,
      RAW_CCCD,
      RAW_TAX,
      RAW_BHXH,
      RAW_BANK,
      WAGE_FULL,
      WAGE_MISSING,
      '@hr42w2-inv.test',
      ...extra,
    ]) {
      expect(blob).not.toContain(secret);
    }
  }

  it('refuses members and viewers, and keeps approval behind a fresh second factor and the fingerprint', async () => {
    const o = await setupOrg('gate');
    const { sync } = await setupVnDraft(o);
    const runId = sync.runId;

    for (const userId of [o.staff, o.viewer]) {
      const forbidden = { code: 'FORBIDDEN', status: 403 };
      await expect(o.query(userId, 'hr.payroll.guided.state', { runId })).rejects.toMatchObject(forbidden);
      await expect(o.query(userId, 'hr.payroll.guided.brief', { runId })).rejects.toMatchObject(forbidden);
      await expect(o.exec(userId, 'hr.payroll.guided.sync_all', { runId })).rejects.toMatchObject(forbidden);
      await expect(o.exec(userId, 'hr.payroll.guided.publish_payslips', { runId })).rejects.toMatchObject(
        forbidden,
      );
    }

    // R3 by a role list: no agent template, agent approver or member-mode Vy is declared for it.
    const approveDef = hrCommands.find((c) => c.name === 'hr.payroll.run.approve');
    expect(approveDef?.risk).toBe('R3');
    expect(approveDef?.agent).toBeUndefined();
    expect(approveDef?.agentApprovers).toBeUndefined();
    expect(approveDef?.memberVy).toBeUndefined();

    const before = await sheetOf(o, runId);
    const approve = { runId, fingerprint: before.fingerprint, acceptFlags: true };
    for (const age of [null, 301]) {
      await expect(
        o.exec(o.owner, 'hr.payroll.run.approve', approve, session(o.owner, age)),
      ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    }

    // A draft edited after the person looked at it: the old fingerprint no longer approves.
    const state = await o.query<HrPayrollGuidedStateResult>(o.admin, 'hr.payroll.guided.state', { runId });
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: state.variance.rows[0]!.lineId,
      inputs: { overtime: [{ dayKind: 'normal_day', night: false, hours: '5' }] },
    });
    await expect(o.exec(o.owner, 'hr.payroll.run.approve', approve)).rejects.toMatchObject({
      code: 'HR_RUN_CHANGED',
      status: 409,
    });
    const edited = await sheetOf(o, runId);
    expect(edited.fingerprint).not.toBe(before.fingerprint);

    // A later batch sync keeps the person's manual figures, even with approved overtime that differs.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, legal_entity_id, employee_id, month, work_date, day_type, is_night, hours, status, created_by)
       VALUES ($1, $2, $3, '2026-09', '2026-09-10', 'weekday', false, 4, 'approved', $4)`,
      [o.orgId, o.legalEntityId, state.variance.rows[0]!.employeeId, o.owner],
    );
    const resync = await o.exec<HrPayrollGuidedSyncAllResult>(o.owner, 'hr.payroll.guided.sync_all', { runId });
    expect(resync.sources.find((s) => s.source === 'overtime')).toMatchObject({
      status: 'skipped',
      skippedManualOverrides: 1,
      messageCode: 'MANUAL_OVERRIDE_PRESERVED',
    });
    expect(resync.fingerprint).toBe(edited.fingerprint);
  }, 120_000);

  it('isolates runs across organizations and legal entity scope', async () => {
    const o = await setupOrg('tenant-a');
    const other = await setupOrg('tenant-b');
    const { sync } = await setupVnDraft(o);
    const runId = sync.runId;

    const notFound = { status: 404 };
    await expect(other.query(other.owner, 'hr.payroll.guided.state', { runId })).rejects.toMatchObject(notFound);
    await expect(other.query(other.owner, 'hr.payroll.guided.brief', { runId })).rejects.toMatchObject(notFound);
    await expect(other.exec(other.owner, 'hr.payroll.guided.sync_all', { runId })).rejects.toMatchObject(notFound);
    await expect(
      other.exec(other.owner, 'hr.payroll.guided.publish_payslips', { runId }),
    ).rejects.toMatchObject(notFound);
    // Another org naming this org's legal entity neither reads nor opens a run in it.
    const ask = { month: '2026-09', legalEntityId: o.legalEntityId };
    const noEntity = { code: 'HR_LEGAL_ENTITY_NOT_FOUND', status: 404 };
    await expect(other.query(other.owner, 'hr.payroll.guided.state', ask)).rejects.toMatchObject(noEntity);
    await expect(
      other.exec(other.owner, 'hr.payroll.guided.sync_all', { ...ask, openIfMissing: true }),
    ).rejects.toMatchObject(noEntity);

    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'S425 Scoped Branch',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    await createDb(adminPool)
      .transaction()
      .execute(async (trx) => {
        await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', ${o.orgId}::uuid, 'actor', 'user', 'user', ${o.admin}::uuid,
          'role', 'admin', 'le_scope', jsonb_build_array(${branch.id}::text), 'flags', '[]'::jsonb
        ))`.execute(trx);
        await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);
        const ctx = {
          trx,
          orgId: o.orgId,
          actor: session(o.admin, 0),
          role: 'admin' as const,
          query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
          reviserOf: () => null,
          agent: null,
          memberVy: null,
          installed: () => false,
          command: () => null,
          audit: () => undefined,
          emit: async () => randomUUID(),
          activity: async () => undefined,
          permissionEntity: () => undefined,
          now: new Date(),
        };
        const forbidden = { code: 'FORBIDDEN', status: 403 };
        await expect(
          payrollGuidedState.handler(ctx as unknown as Parameters<typeof payrollGuidedState.handler>[0], ask),
        ).rejects.toMatchObject(forbidden);
        await expect(
          payrollGuidedSyncAll.handler(ctx as unknown as Parameters<typeof payrollGuidedSyncAll.handler>[0], ask),
        ).rejects.toMatchObject(forbidden);
        await expect(
          payrollGuidedPublishPayslips.handler(
            ctx as unknown as Parameters<typeof payrollGuidedPublishPayslips.handler>[0],
            { runId, publishReceipts: true, sendEmails: false, notifyChat: false },
          ),
        ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });
      });
  }, 120_000);

  it('freezes approved runs, publishes once, works with AI off and keeps audit and watches free of payroll data', async () => {
    const o = await setupOrg('freeze');
    const { full, missing, sync } = await setupVnDraft(o);
    const runId = sync.runId;
    const personIds = [full.employeeId, missing.employeeId].filter(
      (id): id is string => typeof id === 'string',
    );
    expect(personIds).toHaveLength(2);

    const brief = await generateHrGuidedPayrollBrief(
      hrGuidedPayrollAi(null, new DraftBudget()),
      {
        read: (ask: HrPayrollGuidedBriefAsk) =>
          o.query<HrGuidedPayrollBriefSourceData>(o.owner, 'hr.payroll.guided.brief_read', ask),
        isAiStopped: async () => false,
        record: (input: HrPayrollGuidedBriefAuditInput) =>
          o.exec(o.owner, 'hr.payroll.guided.brief_audit', input),
      },
      rt,
      o.orgId,
      session(o.owner, 0),
      { runId, lang: 'vi' },
    );
    expect(brief.ai).toEqual({ ok: false, reason: 'off' });
    expect(brief.checks).toHaveLength(4);
    expect(brief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(brief.humanApprovalRequired).toBe(true);

    // The prompt builder refuses unknown source keys, and a forbidden value in an allowed field, AI on or off.
    const { source } = await o.query<HrGuidedPayrollBriefSourceData>(o.owner, 'hr.payroll.guided.brief_read', {
      runId,
      lang: 'vi',
    });
    for (const leak of [
      { employeeName: NAME_FULL },
      { identityNumber: RAW_CCCD },
      { accountNumber: RAW_BANK },
      { email: 'leak@hr42w2-inv.test' },
      { employeeId: personIds[0]! },
    ]) {
      const employees = source.employees.map((e) => ({ ...e, ...leak }));
      for (const poisoned of [{ ...source, ...leak }, { ...source, employees }]) {
        await expect(askGuidedPayrollBrief({ source: poisoned, language: 'vi' })).rejects.toThrow(
          PayrollPromptLeakError,
        );
      }
    }
    const named = { ...source, employees: source.employees.map((e) => ({ ...e, reasons: ['zzleakedname'] })) };
    await expect(askGuidedPayrollBrief({ source: named, language: 'vi' })).resolves.toMatchObject({
      usedAi: false,
    });
    await expect(
      askGuidedPayrollBrief({ source: named, language: 'vi' }, { forbidden: ['zzleakedname'] }),
    ).rejects.toThrow(PayrollPromptLeakError);

    const draftWatch = (await o.query<TodayItem[]>(o.owner, 'hr.today', {})).find(
      (i) => i.id === 'hr-guided-payroll-ready-to-review',
    );
    expect(draftWatch).toBeDefined();
    expect(draftWatch!.amount).toBeUndefined();
    expectNoPayrollData(draftWatch, personIds);

    await expect(o.exec(o.owner, 'hr.payroll.guided.publish_payslips', { runId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_APPROVED',
      status: 409,
    });
    const sheet = await sheetOf(o, runId);
    const figures = [
      sheet.totals.gross,
      sheet.totals.net,
      ...sheet.lines.flatMap((l) => [l.figures?.gross, l.figures?.net]),
    ]
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.split('.')[0] ?? '')
      .filter((v) => v.length >= 6);
    expect(figures.length).toBeGreaterThan(0);
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId,
      fingerprint: sheet.fingerprint,
      acceptFlags: true,
    });
    await expect(o.exec(o.owner, 'hr.payroll.guided.sync_all', { runId })).rejects.toMatchObject({
      code: 'HR_RUN_NOT_DRAFT',
      status: 409,
    });

    const unpublishedWatch = (await o.query<TodayItem[]>(o.owner, 'hr.today', {})).find(
      (i) => i.id === 'hr-guided-payroll-payslips-unpublished',
    );
    expect(unpublishedWatch).toBeDefined();
    expect(unpublishedWatch!.amount).toBeUndefined();
    expectNoPayrollData(unpublishedWatch, personIds);

    const channel = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
       VALUES ($1, 'telegram', 'S425 bot', true, $2) RETURNING id`,
      [o.orgId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.member_chat_link
         (org_id, user_id, channel_id, kind, external_chat_id, consent_given_at)
       VALUES ($1, $2, $3, 'telegram', '999425001', now())`,
      [o.orgId, o.staff, channel.rows[0]!.id],
    );

    const counts = async () =>
      (
        await adminPool.query<{ receipts: number; emails: number; mail: number; chat: number }>(
          `SELECT
             (SELECT count(*)::int FROM ludy_hr.payslip_receipt WHERE org_id = $1) AS receipts,
             (SELECT count(*)::int FROM ludy_hr.payslip_email_delivery WHERE org_id = $1) AS emails,
             (SELECT count(*)::int FROM ludy_kernel.mail_message WHERE org_id = $1) AS mail,
             (SELECT count(*)::int FROM ludy_hr.chat_delivery WHERE org_id = $1) AS chat`,
          [o.orgId],
        )
      ).rows[0]!;

    const publish = { runId, publishReceipts: true, sendEmails: true, notifyChat: true };
    await o.exec(o.owner, 'hr.payroll.guided.publish_payslips', publish);
    const first = await counts();
    // One queued and one skipped_no_email delivery, one message: nothing below passes as zero equals zero.
    expect(first).toEqual({ receipts: 2, emails: 2, mail: 1, chat: 1 });
    await o.exec(o.owner, 'hr.payroll.guided.publish_payslips', publish);
    expect(await counts()).toEqual(first);

    const audit = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN ('hr.payroll.guided.sync_all', 'hr.payroll.guided.publish_payslips',
                          'hr.payroll.guided.brief_audit', 'hr.payroll.run.approve')`,
      [o.orgId],
    );
    expect(new Set(audit.rows.map((r) => r.command)).size).toBe(4);
    expectNoPayrollData(audit.rows, [...figures, sheet.fingerprint, sync.fingerprint]);
  }, 120_000);

  it('skips VN-only sources on a global payroll and shows no VN statutory wording', async () => {
    const g = await setupOrg('global', { countryCode: 'US', localizationPack: 'global', baseCurrency: 'USD' });
    await g.exec<HrWritten>(g.owner, 'hr.payroll.employee.add', {
      legalEntityId: g.legalEntityId,
      displayName: 'Global Invariant S425',
      identityNumber: 'US9900425001',
      taxCode: '8099425001',
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', baseWage: '5000.00', region: 'I' },
    });
    const sync = await g.exec<HrPayrollGuidedSyncAllResult>(g.owner, 'hr.payroll.guided.sync_all', {
      month: '2026-09',
      legalEntityId: g.legalEntityId,
      openIfMissing: true,
    });
    for (const source of ['attendance_pay', 'commission']) {
      expect(sync.sources.find((s) => s.source === source)).toMatchObject({
        status: 'skipped',
        updatedLines: 0,
        messageCode: 'GLOBAL_MODE_VN_ONLY',
      });
    }
    const state = await g.query<HrPayrollGuidedStateResult>(g.admin, 'hr.payroll.guided.state', {
      runId: sync.runId,
    });
    expect(state.inputs.onboardingBlockers[0]?.payrollBlockingMissing).toEqual(['bankPayout']);
    expect(state.finalize.payout.showVietQr).toBe(false);
    expect(JSON.stringify(state.variance.checks)).not.toMatch(/BHXH|BHYT|BHTN|CCCD|Mau 08|Mẫu 08/iu);
  }, 120_000);
});
