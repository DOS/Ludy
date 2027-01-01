// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 43-4 (#14063):
//   - Scheduled trigger finance.bank.balance_mismatch and starter template bank_balance_mismatch_review
//   - Reuses bankBalanceChecks (modules/finance/src/bank-balance-check.ts) via finance.flow.bank_balance_mismatch_candidates
//   - Skips accounts without running_balance (matching bank-balance-check.ts) and matched accounts
//   - Deduplicates by (legalEntityId, accountCode, statementDate, driftBucket) with excludeRunKeys applied before limit
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO ledger edits/postings
//   - Strictly excludes account codes (which may contain digits) and raw balances/amounts from runKey and LLM preflight
//   - Enforces tenant & legal-entity isolation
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
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactBankBalanceMismatchRunKey,
  financeCommands,
  financeQueries,
  type FlowBankBalanceMismatchCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 43-4 finance.bank.balance_mismatch (#14063)', () => {
  const dbName = `ludy_test_flows_w43_bm_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedBankLine(opts: {
    orgId: string;
    legalEntityId: string;
    bankAccount: string;
    valueDate: string;
    amount: string;
    runningBalance: string | null;
    bankRef?: string | null;
    description?: string;
    createdBy: string;
  }): Promise<void> {
    const importId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date,
           description, amount, running_balance, bank_ref, created_by
         ) VALUES (
           $1, $2, $3, $4, 1, $5::date,
           $6, $7::numeric, $8::numeric, $9, $10
         )`,
        [
          opts.orgId,
          opts.legalEntityId,
          opts.bankAccount,
          importId,
          opts.valueDate,
          opts.description ?? 'Imported bank statement line',
          opts.amount,
          opts.runningBalance,
          opts.bankRef ?? null,
          opts.createdBy,
        ],
      );
    });
  }

  async function seedBankJournal(opts: {
    orgId: string;
    legalEntityId: string;
    bankAccount: string;
    entryDate: string;
    debit: string;
    sourceType?: string;
    createdBy: string;
  }): Promise<void> {
    const entryId = randomUUID();
    const sourceId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, entry_date, description, source_type, source_id, legal_entity_id, created_by
         ) VALUES ($1, $2, $3::date, 'Manual bank receipt', $4, $5, $6, $7)`,
        [
          opts.orgId,
          entryId,
          opts.entryDate,
          opts.sourceType ?? 'finance.bank_manual_test',
          sourceId,
          opts.legalEntityId,
          opts.createdBy,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id
         ) VALUES
           ($1, $2, 1, $3, $4::numeric, 0, $5),
           ($1, $2, 2, '4111', 0, $4::numeric, $5)`,
        [opts.orgId, entryId, opts.bankAccount, opts.debit, opts.legalEntityId],
      );
      await c.query('COMMIT');
    });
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

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w43-bm-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w43.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w43-bm-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w43.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Bank Mismatch Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Bank Mismatch Flow Org B')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;

      // Custom 112 sub-account with embedded digits to prove accountCode never leaks into runKey or LLM preflight.
      await c.query(
        `INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code, created_by)
         VALUES ($1, '1121.999888777', 'VCB Operational Sub-account', '1121', '1121', $2)`,
        [orgA, ownerA],
      );
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('skips null running_balance and matched accounts, dedupes per bucket, runs AI-off fallback, scrubs LLM facts, and writes zero journal entries', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.bank.balance_mismatch');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'bank_balance_mismatch_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.bank.balance_mismatch');

    // 1. Empty entity yields zero candidates.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    // 2. Seed bank accounts in entityA1:
    //    - 112: NO running_balance (MUST be skipped)
    //    - 1122: matched (ledger 5,000,000 == running_balance 5,000,000 -> MUST be skipped)
    //    - 1121: drifting by +15,000,000 (major), manual_voucher cause
    //    - 1121.999888777: drifting by -2,500,000 (moderate)
    //    Plus entityA2 and orgB drifting accounts (MUST NOT leak into entityA1 flow).
    await seedBankLine({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '112',
      valueDate: todayIso,
      amount: '1000000',
      runningBalance: null,
      createdBy: ownerA,
    });
    await seedBankLine({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1122',
      valueDate: todayIso,
      amount: '5000000',
      runningBalance: '5000000',
      createdBy: ownerA,
    });
    await seedBankJournal({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1122',
      entryDate: todayIso,
      debit: '5000000',
      createdBy: ownerA,
    });
    await seedBankLine({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1121',
      valueDate: todayIso,
      amount: '10000000',
      runningBalance: '10000000',
      createdBy: ownerA,
    });
    await seedBankJournal({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1121',
      entryDate: todayIso,
      debit: '25000000',
      sourceType: 'finance.bank_manual_test',
      createdBy: ownerA,
    });
    await seedBankLine({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1121.999888777',
      valueDate: todayIso,
      amount: '5000000',
      runningBalance: '5000000',
      createdBy: ownerA,
    });
    await seedBankJournal({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: '1121.999888777',
      entryDate: todayIso,
      debit: '2500000',
      createdBy: ownerA,
    });
    // Cross-entity and cross-org drifting accounts (must stay isolated).
    await seedBankLine({
      orgId: orgA,
      legalEntityId: entityA2,
      bankAccount: '1121',
      valueDate: todayIso,
      amount: '50000000',
      runningBalance: '50000000',
      createdBy: ownerA,
    });
    await seedBankLine({
      orgId: orgB,
      legalEntityId: entityB1,
      bankAccount: '1121',
      valueDate: todayIso,
      amount: '80000000',
      runningBalance: '80000000',
      createdBy: ownerB,
    });

    const journalCountBefore = await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgA],
      );
      return rows[0]!.cnt;
    });

    // excludeRunKeys must be applied BEFORE limit so excluding 1121 surfaces 1121.999888777.
    const excluded1121 = compactBankBalanceMismatchRunKey(
      entityA1,
      '1121',
      todayIso,
      'major',
    );
    const onlySub = await worker.execute<FlowBankBalanceMismatchCandidate[]>(
      'finance.flow.bank_balance_mismatch_candidates',
      {
        legalEntityId: entityA1,
        limit: 1,
        excludeRunKeys: [excluded1121],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(onlySub).toHaveLength(1);
    expect(onlySub[0]?.accountCode).toBe('1121.999888777');
    expect(onlySub[0]?.driftBucket).toBe('moderate');
    expect(onlySub[0]?.difference).toBe('-2500000');
    expect(onlySub[0]?.absDifference).toBe('2500000');
    expect(onlySub[0]?.runKey).not.toContain('999888777');

    // 3. Scheduler emits exactly 2 candidates (highest drift bucket first), skipping null running_balance & matched.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(2);
    expect(sweep1.candidates.map((c) => c.rawPayload.accountCode)).toEqual([
      '1121',
      '1121.999888777',
    ]);
    for (const cand of sweep1.candidates) {
      expect(cand.triggerEventType).toBe('finance.bank.balance_mismatch');
      expect(cand.idempotencyKey).not.toContain('999888777');
      expect(Object.keys(cand.rawPayload).sort()).toEqual([
        'accountCode',
        'driftBucket',
        'legalEntityId',
        'statementDate',
      ]);
    }

    // 4. Dispatch 1121 with AI off (spoofed balances/bank numbers must be ignored) -> R1 task, zero ledger edits.
    const cand1121 = sweep1.candidates[0]!;
    const res1121 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand1121.triggerEventId,
        triggerEventType: 'finance.bank.balance_mismatch',
        rawPayload: {
          ...cand1121.rawPayload,
          difference: '999999999999',
          bankAccountNumber: '123456789012345',
        },
        idempotencyKey: cand1121.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(res1121.status).toBe('succeeded');
    expect(res1121.deduplicated).toBe(false);

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(1);
      const text = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(text).toContain('1121');
      expect(text).toContain('lớn (10-100 triệu VND)');
      expect(text).toContain('Không tự động điều chỉnh sổ');
      expect(text).not.toContain('999999999999');
      expect(text).not.toContain('123456789012345');

      const journalCountAfter = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgA],
      );
      expect(journalCountAfter.rows[0]!.cnt).toBe(journalCountBefore);
    });

    // 5. Deduplication: duplicate dispatch of 1121 deduplicates; next sweep emits only 1121.999888777.
    const dup1121 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand1121.triggerEventId,
        triggerEventType: 'finance.bank.balance_mismatch',
        rawPayload: cand1121.rawPayload,
        idempotencyKey: cand1121.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dup1121.deduplicated).toBe(true);

    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    const subCand = sweep2.candidates[0]!;
    expect(subCand.rawPayload.accountCode).toBe('1121.999888777');

    // 6. Inspect flowAiPreflight payload: zero account codes, digits, or raw balances sent to LLM.
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: subCand.triggerEventId,
        triggerEventType: 'finance.bank.balance_mismatch',
        rawPayload: subCand.rawPayload,
        idempotencyKey: subCand.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...subCand.rawPayload,
          bankAccountNumber: '555666777888999',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
        fallbackText: preflight.request.fallbackText,
      });
      expect(reqSerialized).not.toContain('999888777');
      expect(reqSerialized).not.toContain('555666777888999');
      expect(reqSerialized).not.toContain('2500000');
      expect(reqSerialized).not.toContain('5000000');
      expect(reqSerialized).not.toContain('statementBalance');
      expect(reqSerialized).not.toContain('ledgerBalance');
      expect(reqSerialized).not.toContain('accountCode');
      expect(preflight.request.facts?.['bankMismatch.driftBucket']).toBe('moderate');
      expect(preflight.request.fallbackText).toContain('Không tự động điều chỉnh sổ');
    }

    // 7. Cross-org and cross-entity isolation: explicit negative checks.
    await expect(
      worker.execute<FlowBankBalanceMismatchCandidate[]>(
        'finance.flow.bank_balance_mismatch_candidates',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.balance_mismatch',
        rawPayload: {
          legalEntityId: entityA2,
          accountCode: '1121',
          statementDate: todayIso,
          driftBucket: 'major',
        },
        idempotencyKey: `cross-entity:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');
  });

  it('evaluates custom bankMismatch.absDifference conditions before recording dedup run keys (#14178)', async () => {
    const thresholdEntityId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh Ngưỡng 5M', 'branch', $3)`,
        [orgA, thresholdEntityId, ownerA],
      );
    });

    const thresholdFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Bank Mismatch >= 5M',
        triggerType: 'schedule',
        triggerEvent: 'finance.bank.balance_mismatch',
        legalEntityId: thresholdEntityId,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'bankMismatch.absDifference', op: 'gte', value: '5000000' }],
        },
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: thresholdFlow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // Seed drift of 2,500,000 (moderate bucket, below 5,000,000 threshold).
    await seedBankLine({
      orgId: orgA,
      legalEntityId: thresholdEntityId,
      bankAccount: '1121',
      valueDate: todayIso,
      amount: '2500000',
      runningBalance: '2500000',
      createdBy: ownerA,
    });
    const belowSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(belowSweep.candidates).toEqual([]);

    // No CONDITIONS_NOT_MET run row was recorded.
    await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run
          WHERE org_id = $1 AND flow_id = $2`,
        [orgA, thresholdFlow.id],
      );
      expect(rows[0]!.cnt).toBe(0);

      // Append a newer statement line (bank_line is append-only) growing drift to 6,000,000
      // (still in the same 'moderate' bucket: 1M-10M VND).
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date,
           description, amount, running_balance, created_by
         ) VALUES (
           $1, $2, '1121', 'ffffffff-ffff-7fff-bfff-ffffffffffff'::uuid, 2, $3::date,
           'Grown drift statement line', 3500000, 6000000, $4
         )`,
        [orgA, thresholdEntityId, todayIso, ownerA],
      );
    });

    const aboveSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(aboveSweep.candidates).toHaveLength(1);
    const cand = aboveSweep.candidates[0]!;
    expect(cand.rawPayload.driftBucket).toBe('moderate');

    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: thresholdFlow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.bank.balance_mismatch',
        rawPayload: cand.rawPayload,
        idempotencyKey: cand.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatched.status).toBe('succeeded');
  });

  it('paginates legal entities past index 50 in bank-balance-mismatch-flow (#14178)', async () => {
    const pagedOrg = (await createOrg(app, asUser(ownerA), 'Bank Mismatch Paged Org')).orgId;
    const extraEntityIds: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      extraEntityIds.push(randomUUID());
    }
    extraEntityIds.sort();
    const lastEntityId = extraEntityIds[extraEntityIds.length - 1]!;

    await admin(async (c) => {
      for (let i = 0; i < extraEntityIds.length; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, $3, 'branch', $4)`,
          [pagedOrg, extraEntityIds[i]!, `Branch ${String(i + 1).padStart(2, '0')}`, ownerA],
        );
      }
    });

    // Seed mismatch ONLY on the 52nd entity (ordered last by is_default DESC, id ASC).
    await seedBankLine({
      orgId: pagedOrg,
      legalEntityId: lastEntityId,
      bankAccount: '1121',
      valueDate: todayIso,
      amount: '5000000',
      runningBalance: '5000000',
      createdBy: ownerA,
    });

    const found = await worker.execute<FlowBankBalanceMismatchCandidate[]>(
      'finance.flow.bank_balance_mismatch_candidates',
      { limit: 5 },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.legalEntityId).toBe(lastEntityId);
  });

  it('paginates bank balance mismatch candidates past 50 non-matching rows in schedule_candidates (#14178)', async () => {
    const pagedCondOrg = (await createOrg(app, asUser(ownerA), 'Bank Mismatch 50+ Non-Matching Org')).orgId;
    const extraEntityIds: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      extraEntityIds.push(randomUUID());
    }
    extraEntityIds.sort();
    const lastEntityId = extraEntityIds[extraEntityIds.length - 1]!;
    const subThresholdEntities = extraEntityIds.slice(0, 50);

    await admin(async (c) => {
      for (let i = 0; i < extraEntityIds.length; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, $3, 'branch', $4)`,
          [pagedCondOrg, extraEntityIds[i]!, `Branch ${String(i + 1).padStart(2, '0')}`, ownerA],
        );
      }
      // Seed 51 non-matching 2.5M drifts (default entity + 50 branches) ahead of the 52nd entity.
      const defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [pagedCondOrg],
        )
      ).rows[0]!.id;
      const importIds = [defaultEntityId, ...subThresholdEntities];
      for (const eid of importIds) {
        await c.query(
          `INSERT INTO ludy_finance.bank_line (
             org_id, legal_entity_id, bank_account, import_id, position, value_date,
             description, amount, running_balance, created_by
           ) VALUES ($1, $2, '1121', $3, 1, $4::date, 'Sub-threshold drift', 2500000, 2500000, $5)`,
          [pagedCondOrg, eid, randomUUID(), todayIso, ownerA],
        );
      }
      // Seed 1 qualifying 6M drift on the 52nd entity.
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date,
           description, amount, running_balance, created_by
         ) VALUES ($1, $2, '1121', $3, 1, $4::date, 'Qualifying 6M drift', 6000000, 6000000, $5)`,
        [pagedCondOrg, lastEntityId, randomUUID(), todayIso, ownerA],
      );
    });

    const thresholdFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Bank Mismatch >= 5M All Entities',
        triggerType: 'schedule',
        triggerEvent: 'finance.bank.balance_mismatch',
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'bankMismatch.absDifference', op: 'gte', value: '5000000' }],
        },
        steps: [
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId: pagedCondOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: thresholdFlow.id },
      { orgId: pagedCondOrg, actor: asUser(ownerA) },
    );

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: thresholdFlow.id, limit: 5 },
      { orgId: pagedCondOrg, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(1);
    expect(sweep.candidates[0]?.rawPayload.legalEntityId).toBe(lastEntityId);
    expect(sweep.candidates[0]?.rawPayload.driftBucket).toBe('moderate');

    await admin(async (c) => {
      const { rows } = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run
          WHERE org_id = $1 AND flow_id = $2`,
        [pagedCondOrg, thresholdFlow.id],
      );
      expect(rows[0]!.cnt).toBe(0);
    });
  });
});
