// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 44-1 (#14164):
//   - Scheduled trigger finance.advance.overdue and starter template advance_overdue_review
//   - Reuses staffAdvances (modules/finance/src/advance-list.ts, excluding reversals) and buildStaffAdvances (>30 days)
//   - Strictly returns aggregate buckets (31_60, 61_90, over_90), unnamed balance, and overSettled count/total
//   - Zero employee names, party UUIDs, or individual advance dates exposed in candidates, tasks, notices, or LLM preflight
//   - Excludes runKeys before limit, deduplicates once per bucket per month, supports minOverdueDays filtering
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO payroll deductions or ledger writes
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
  addCalendarDays,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactAdvanceOverdueRunKey,
  financeCommands,
  financeQueries,
  type FlowOverdueAdvanceCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 44-1 finance.advance.overdue (#14164)', () => {
  const dbName = `ludy_test_flows_w44_ao_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedPerson(orgId: string, name: string, duplicateOf: string | null = null): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, duplicate_of)
         VALUES ($1, $2, 'person', $3, $4)`,
        [orgId, id, name, duplicateOf],
      ),
    );
    return id;
  }

  async function postAdvanceEntry(opts: {
    orgId: string;
    legalEntityId: string;
    entryDate: string;
    lines: Array<{ account: string; debit?: string; credit?: string; partyId?: string | null }>;
    reversesEntryId?: string | null;
  }): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id
         ) VALUES ($1, $2::date, 'advance flow test', 'finance.journal_voucher', $3, $4, $5)
         RETURNING id`,
        [opts.orgId, opts.entryDate, randomUUID(), opts.legalEntityId, opts.reversesEntryId ?? null],
      );
      const entryId = rows[0]!.id;
      let lineNo = 1;
      for (const l of opts.lines) {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
          [
            opts.orgId,
            entryId,
            lineNo++,
            l.account,
            l.debit ?? '0',
            l.credit ?? '0',
            l.partyId ?? null,
            opts.legalEntityId,
          ],
        );
      }
      await c.query('COMMIT');
      return entryId;
    });
  }

  async function seedAdvance(orgId: string, legalEntityId: string, partyId: string | null, date: string, amount: string): Promise<string> {
    return postAdvanceEntry({
      orgId,
      legalEntityId,
      entryDate: date,
      lines: [
        { account: '141', debit: amount, partyId },
        { account: '111', credit: amount },
      ],
    });
  }

  async function seedSettle(orgId: string, legalEntityId: string, partyId: string | null, date: string, amount: string): Promise<string> {
    return postAdvanceEntry({
      orgId,
      legalEntityId,
      entryDate: date,
      lines: [
        { account: '6422', debit: amount },
        { account: '141', credit: amount, partyId },
      ],
    });
  }

  async function seedReversal(orgId: string, legalEntityId: string, originalEntryId: string, date: string): Promise<string> {
    const origLines = await admin(async (c) =>
      (
        await c.query<{ account_code: string; debit: string; credit: string; party_id: string | null }>(
          `SELECT account_code, debit::text AS debit, credit::text AS credit, party_id
           FROM ludy_finance.journal_line
           WHERE org_id = $1 AND entry_id = $2
           ORDER BY line_no`,
          [orgId, originalEntryId],
        )
      ).rows,
    );
    return postAdvanceEntry({
      orgId,
      legalEntityId,
      entryDate: date,
      reversesEntryId: originalEntryId,
      lines: origLines.map((l) => ({
        account: l.account_code,
        debit: l.credit,
        credit: l.debit,
        partyId: l.party_id,
      })),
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
      issuer: 'flows-w44-ao-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w44.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w44-ao-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w44.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Advance Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Advance Flow Org B')).orgId;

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
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('buckets overdue 141 advances without PII, excludes reversals, enforces entity/org isolation, runs AI-off fallback, and scrubs LLM facts', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.advance.overdue');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'advance_overdue_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.advance.overdue');
    expect(flow.triggerConfig).toEqual({ minOverdueDays: 31 });

    // 1. Empty entity returns no candidates.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    // 2. Seed diverse TK 141 activity in entityA1:
    //    - empFresh: 20 days open (<=30d, NOT overdue)
    //    - emp31: 45 days open -> bucket 31_60 (5,000,000)
    //    - empReversed: 100 days open, reversed -> excluded!
    //    - emp90: 110 days open -> bucket over_90 (12,000,000)
    //    - empOverSettled: settled more than advanced -> overSettled count=1, total=500,000
    //    - unnamed line: 1,500,000 debit on 141 with NULL party_id
    //    - entityA2 advance: 95 days open -> must NOT leak into entityA1 flow
    const empFresh = await seedPerson(orgA, 'Secret Employee Fresh');
    const emp31 = await seedPerson(orgA, 'Secret Employee Alpha');
    const empReversed = await seedPerson(orgA, 'Secret Employee Reversed');
    const emp90 = await seedPerson(orgA, 'Secret Employee Beta');
    const empOver = await seedPerson(orgA, 'Secret Employee Credit');
    const empA2 = await seedPerson(orgA, 'Secret Employee OtherEntity');

    await seedAdvance(orgA, entityA1, empFresh, addCalendarDays(todayIso, -20), '2000000');
    await seedAdvance(orgA, entityA1, emp31, addCalendarDays(todayIso, -45), '5000000');
    const revOrig = await seedAdvance(orgA, entityA1, empReversed, addCalendarDays(todayIso, -100), '7000000');
    await seedReversal(orgA, entityA1, revOrig, addCalendarDays(todayIso, -95));
    await seedAdvance(orgA, entityA1, emp90, addCalendarDays(todayIso, -110), '12000000');
    await seedAdvance(orgA, entityA1, empOver, addCalendarDays(todayIso, -50), '1000000');
    await seedSettle(orgA, entityA1, empOver, addCalendarDays(todayIso, -40), '1500000');
    await seedAdvance(orgA, entityA1, null, addCalendarDays(todayIso, -60), '1500000');
    await seedAdvance(orgA, entityA2, empA2, addCalendarDays(todayIso, -95), '9000000');

    const journalCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );

    // 3. Direct system-actor read returns strictly aggregate buckets in priority order (over_90, 31_60), zero PII.
    const candidates = await worker.execute<FlowOverdueAdvanceCandidate[]>(
      'finance.flow.overdue_advance_candidates',
      { legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(candidates).toHaveLength(2);
    expect(candidates.map((r) => r.bucket)).toEqual(['over_90', '31_60']);
    expect(candidates[0]).toMatchObject({
      legalEntityId: entityA1,
      hasData: true,
      status: 'active',
      accountCode: '141',
      bucket: 'over_90',
      bucketBalance: '12000000',
      bucketPersonCount: 1,
      maxDaysOpen: 110,
      totalOverdueBalance: '17000000',
      totalOverduePersonCount: 2,
      unnamedBalance: '1500000',
      overSettledCount: 1,
      overSettledTotal: '500000',
      truncated: false,
    });
    expect(candidates[1]).toMatchObject({
      bucket: '31_60',
      bucketBalance: '5000000',
      bucketPersonCount: 1,
      maxDaysOpen: 45,
      unnamedBalance: '1500000',
      overSettledCount: 1,
      overSettledTotal: '500000',
    });

    const candSerialized = JSON.stringify(candidates);
    for (const secret of [
      'Secret Employee',
      empFresh,
      emp31,
      empReversed,
      emp90,
      empOver,
      empA2,
    ]) {
      expect(candSerialized).not.toContain(secret);
    }

    // 4. minOverdueDays=61 excludes 31_60.
    const filtered = await worker.execute<FlowOverdueAdvanceCandidate[]>(
      'finance.flow.overdue_advance_candidates',
      { legalEntityId: entityA1, minOverdueDays: 61, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(filtered.map((r) => r.bucket)).toEqual(['over_90']);

    // 5. excludeRunKeys applies before limit.
    const excluded = await worker.execute<FlowOverdueAdvanceCandidate[]>(
      'finance.flow.overdue_advance_candidates',
      {
        legalEntityId: entityA1,
        limit: 1,
        excludeRunKeys: [compactAdvanceOverdueRunKey(entityA1, 'over_90', todayIso.slice(0, 7))],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(excluded.map((r) => r.bucket)).toEqual(['31_60']);

    // 6. Cross-org lookup rejected with LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.execute<FlowOverdueAdvanceCandidate[]>(
        'finance.flow.overdue_advance_candidates',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // 7. Cross-entity dispatch against entityA1 flow is blocked.
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.advance.overdue',
        rawPayload: { legalEntityId: entityA2, bucket: 'over_90' },
        idempotencyKey: `sched:${flow.id}:ao:cross-entity-test`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');

    // 8. Scheduled sweep + AI-off deterministic fallback dispatch creates R1 review tasks + link-only notices
    //    with zero employee names/UUIDs and zero journal entries created.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(2);
    expect(sweep1.candidates.map((c) => c.rawPayload.bucket)).toEqual(['over_90', '31_60']);

    for (const cand of sweep1.candidates) {
      expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
      const run = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'finance.advance.overdue',
          rawPayload: {
            ...cand.rawPayload,
            employeeName: 'SPOOFED_EMPLOYEE',
            partyId: emp90,
            bucketBalance: '1',
          },
          idempotencyKey: cand.idempotencyKey,
        },
        { orgId: orgA, actor: asSystem },
      );
      expect(run.status).toBe('succeeded');
    }

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(2);
      const joined = tasks.rows.map((t) => `${t.title}\n${t.description ?? ''}`).join('\n---\n');
      expect(joined).toContain('TK 141');
      expect(joined).toContain('đã mở trên 90 ngày');
      expect(joined).toContain('đã mở 31-60 ngày');
      expect(joined).toContain('không tự động khấu trừ lương');
      for (const secret of ['Secret Employee', 'SPOOFED_EMPLOYEE', emp31, emp90, empOver]) {
        expect(joined).not.toContain(secret);
      }

      const journalCountAfter = (
        await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])
      ).rows[0]!.cnt;
      expect(journalCountAfter).toBe(journalCountBefore);
    });

    // 9. Deduplication: repeat sweep yields 0 candidates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toEqual([]);

    // 10. Seed a fresh 61_90 advance and inspect flowAiPreflight: zero employee PII and zero amounts in LLM facts/sourceText.
    const emp61 = await seedPerson(orgA, 'Secret Employee Gamma');
    await seedAdvance(orgA, entityA1, emp61, addCalendarDays(todayIso, -75), '8800000');

    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep3.candidates).toHaveLength(1);
    const gammaCand = sweep3.candidates[0]!;
    expect(gammaCand.rawPayload.bucket).toBe('61_90');

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: gammaCand.triggerEventId,
        triggerEventType: 'finance.advance.overdue',
        rawPayload: gammaCand.rawPayload,
        idempotencyKey: gammaCand.idempotencyKey,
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
          ...gammaCand.rawPayload,
          employeeName: 'PREFLIGHT_SPOOF',
          partyId: emp61,
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) return;
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind === 'ai.summarize') {
      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
      });
      expect(reqSerialized).not.toContain('Secret Employee');
      expect(reqSerialized).not.toContain('PREFLIGHT_SPOOF');
      expect(reqSerialized).not.toContain(emp61);
      expect(reqSerialized).not.toContain(entityA1);
      expect(reqSerialized).not.toContain('8800000');
      expect(reqSerialized).not.toContain('1500000');
      expect(reqSerialized).not.toContain('500000');
      expect(reqSerialized).not.toContain('legalEntityId');
      expect(reqSerialized).not.toContain('bucketBalance');
      expect(reqSerialized).not.toContain('totalOverdueBalance');
      expect(reqSerialized).not.toContain('unnamedBalance');
      expect(reqSerialized).not.toContain('overSettledTotal');
      expect(preflight.request.facts?.['advanceOverdue.legalEntityId']).toBeUndefined();
      expect(preflight.request.facts?.['advanceOverdue.bucket']).toBe('61_90');
      expect(preflight.request.facts?.['advanceOverdue.overSettledCount']).toBe(1);
      expect(preflight.request.fallbackText).toContain('Không nêu tên hay mã nhân viên');
      expect(preflight.request.fallbackText).toContain('không tự động khấu trừ lương');
    }
  });
});
