// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 49-1 (#14334):
//   - Scheduled trigger finance.document_request.overdue and starter template document_request_overdue_review
//   - Reuses ludy_finance.document_request, ludy_finance.document_request_item, and existing partial indexes
//     via read-only finance.flow.document_request_overdue_eval query
//   - Zero nested R0 audit_event writes from finance.flow.document_request_overdue_eval (#14104)
//   - Strictly returns non-PII aggregate counts and day-overdue bucket metadata
//     (zero recipient names/emails, bank line notes, link tokens, or UUIDs in outbound LLM context)
//   - Excludes future/today due dates, cancelled/completed requests, and matched/waived-only items
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates overdue_d1_3 -> overdue_d4_7 -> overdue_d8_plus
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-send
//     (zero mail_message rows, zero journal_entry rows, last_reminded_at untouched) and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and cross-org dispatch (blocked) isolation
import { createHash, randomUUID } from 'node:crypto';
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
  compactDocumentRequestOverdueRunKey,
  financeCommands,
  financeQueries,
  type FlowDocumentRequestOverdueCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addIsoDays(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

suite('Ludy Flows Wave 49-1 finance.document_request.overdue (#14334)', () => {
  const dbName = `ludy_test_flows_w49_docreq_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';
  let periodYm = '';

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
    valueDate: string;
    amount?: string;
    description?: string;
    position?: number;
  }): Promise<string> {
    return admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description
         ) VALUES ($1, $2, '1121', $3, $4, $5::date, $6::numeric, $7)
         RETURNING id`,
        [
          opts.orgId,
          opts.legalEntityId,
          randomUUID(),
          opts.position ?? 1,
          opts.valueDate,
          opts.amount ?? '-1500000',
          opts.description ?? 'SECRET BANK TRANSFER NOTE 999',
        ],
      );
      return res.rows[0]!.id;
    });
  }

  async function seedDocumentRequest(opts: {
    orgId: string;
    legalEntityId: string;
    recipientName?: string;
    recipientEmail?: string | null;
    channel?: 'email' | 'zalo_copy' | 'link';
    status?: 'draft' | 'sent' | 'partially_received' | 'completed' | 'cancelled';
    dueDate: string;
    nextRemindAtSql?: string | null;
    note?: string | null;
    hasActiveLink?: boolean;
    generalFileIds?: string[];
    createdBy: string;
    items: Array<{
      bankLineId: string;
      status?: 'pending' | 'received' | 'matched' | 'waived';
      receivedFileIds?: string[];
    }>;
  }): Promise<{ requestId: string; itemIds: string[]; linkTokenHash: string | null }> {
    const requestId = randomUUID();
    const itemIds: string[] = [];
    const linkTokenHash = opts.hasActiveLink
      ? createHash('sha256').update(`tok-${requestId}`).digest('hex')
      : null;

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.document_request (
             org_id, id, legal_entity_id, recipient_name, recipient_email, channel, status,
             due_date, remind_every_days, next_remind_at, note,
             link_token_hash, link_expires_at, link_revoked_at, general_file_ids, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::date, 3, ${opts.nextRemindAtSql ?? 'NULL'}, $9,
             $10, $11::timestamptz, NULL, $12::uuid[], $13
           )`,
          [
            opts.orgId,
            requestId,
            opts.legalEntityId,
            opts.recipientName ?? 'Nguyen Van Secret',
            opts.recipientEmail === undefined ? 'secret-recipient@example.com' : opts.recipientEmail,
            opts.channel ?? 'email',
            opts.status ?? 'sent',
            opts.dueDate,
            opts.note === undefined ? 'Confidential accountant request note' : opts.note,
            linkTokenHash,
            opts.hasActiveLink ? new Date(Date.now() + 7 * 86_400_000).toISOString() : null,
            opts.generalFileIds ?? [],
            opts.createdBy,
          ],
        );
        for (const item of opts.items) {
          const itemId = randomUUID();
          itemIds.push(itemId);
          await c.query(
            `INSERT INTO ludy_finance.document_request_item (
               org_id, id, legal_entity_id, request_id, bank_line_id, status, received_file_ids
             ) VALUES ($1, $2, $3, $4, $5, $6, $7::uuid[])`,
            [
              opts.orgId,
              itemId,
              opts.legalEntityId,
              requestId,
              item.bankLineId,
              item.status ?? 'pending',
              item.receivedFileIds ?? [],
            ],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    return { requestId, itemIds, linkTokenHash };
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
      issuer: 'flows-w49-docreq-test',
      subject: randomUUID(),
      email: 'docreq-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w49-docreq-test',
      subject: randomUUID(),
      email: 'docreq-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w49-docreq-test',
      subject: randomUUID(),
      email: 'docreq-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'DocReq Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'DocReq Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'DocReq Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'DocReq Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.document_request.overdue, isolates org/entity, enforces zero nested R0 audit writes, zero PII, AI-off fallback, zero auto-send, escalation, per-bucket condition eval, and keyset pagination past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.document_request.overdue');

    // Non-system access forbidden; cross-org entity rejected.
    await expect(
      worker.query(
        'finance.flow.document_request_overdue_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      worker.query(
        'finance.flow.document_request_overdue_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Non-triggering rows on entityA2: due today, cancelled, completed, and waived-only.
    const a2Line1 = await seedBankLine({ orgId: orgA, legalEntityId: entityA2, valueDate: addIsoDays(todayIso, -10), position: 1 });
    const a2Line2 = await seedBankLine({ orgId: orgA, legalEntityId: entityA2, valueDate: addIsoDays(todayIso, -10), position: 2 });
    const a2Line3 = await seedBankLine({ orgId: orgA, legalEntityId: entityA2, valueDate: addIsoDays(todayIso, -10), position: 3 });
    const a2Line4 = await seedBankLine({ orgId: orgA, legalEntityId: entityA2, valueDate: addIsoDays(todayIso, -10), position: 4 });
    await seedDocumentRequest({ orgId: orgA, legalEntityId: entityA2, dueDate: todayIso, createdBy: ownerA, items: [{ bankLineId: a2Line1, status: 'pending' }] });
    await seedDocumentRequest({ orgId: orgA, legalEntityId: entityA2, status: 'cancelled', dueDate: addIsoDays(todayIso, -5), createdBy: ownerA, items: [{ bankLineId: a2Line2, status: 'waived' }] });
    await seedDocumentRequest({ orgId: orgA, legalEntityId: entityA2, status: 'completed', dueDate: addIsoDays(todayIso, -5), createdBy: ownerA, items: [{ bankLineId: a2Line3, status: 'matched' }] });
    await seedDocumentRequest({ orgId: orgA, legalEntityId: entityA2, status: 'sent', dueDate: addIsoDays(todayIso, -5), createdBy: ownerA, items: [{ bankLineId: a2Line4, status: 'waived' }] });

    const a2Rows = await worker.query<FlowDocumentRequestOverdueCandidate[]>(
      'finance.flow.document_request_overdue_eval',
      { legalEntityId: entityA2, asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    expect(a2Rows).toHaveLength(0);

    // Seed 3 overdue requests on entityA1 covering all 3 day-overdue buckets.
    const l1 = await seedBankLine({ orgId: orgA, legalEntityId: entityA1, valueDate: addIsoDays(todayIso, -15), position: 1, description: 'CONFIDENTIAL NOTE ALPHA' });
    const l2 = await seedBankLine({ orgId: orgA, legalEntityId: entityA1, valueDate: addIsoDays(todayIso, -14), position: 2, description: 'CONFIDENTIAL NOTE BETA' });
    const l3 = await seedBankLine({ orgId: orgA, legalEntityId: entityA1, valueDate: addIsoDays(todayIso, -10), position: 3, description: 'CONFIDENTIAL NOTE GAMMA' });
    const l4 = await seedBankLine({ orgId: orgA, legalEntityId: entityA1, valueDate: addIsoDays(todayIso, -6), position: 4, description: 'CONFIDENTIAL NOTE DELTA' });

    const reqD8 = await seedDocumentRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      recipientName: 'Secret Vendor D8',
      recipientEmail: 'd8-secret@example.com',
      channel: 'email',
      status: 'sent',
      dueDate: addIsoDays(todayIso, -10),
      nextRemindAtSql: "pg_catalog.now() - interval '1 hour'",
      note: 'Secret D8 request note',
      hasActiveLink: true,
      createdBy: ownerA,
      items: [
        { bankLineId: l1, status: 'pending' },
        { bankLineId: l2, status: 'received', receivedFileIds: [randomUUID()] },
      ],
    });
    const reqD4 = await seedDocumentRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      recipientName: 'Secret Vendor D4',
      recipientEmail: 'd4-secret@example.com',
      channel: 'link',
      status: 'partially_received',
      dueDate: addIsoDays(todayIso, -5),
      nextRemindAtSql: "pg_catalog.now() + interval '2 days'",
      note: 'Secret D4 request note',
      hasActiveLink: true,
      createdBy: ownerA,
      items: [{ bankLineId: l3, status: 'pending' }],
    });
    const reqD1 = await seedDocumentRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      recipientName: 'Secret Vendor D1',
      recipientEmail: null,
      channel: 'zalo_copy',
      status: 'draft',
      dueDate: addIsoDays(todayIso, -2),
      nextRemindAtSql: null,
      note: 'Secret D1 request note',
      hasActiveLink: false,
      createdBy: ownerA,
      items: [{ bankLineId: l4, status: 'pending' }],
    });

    // 1. Zero nested R0 audit_event writes from read-only *_eval query (#14104).
    const evalAuditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.document_request_overdue%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowDocumentRequestOverdueCandidate[]>(
      'finance.flow.document_request_overdue_eval',
      { legalEntityId: entityA1, asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    const evalAuditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.document_request_overdue%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(evalAuditAfter).toBe(evalAuditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.period).toBe(periodYm);
    expect(c0.bucket).toBe('overdue_d8_plus');
    expect(c0.matchingBuckets).toEqual(['overdue_d8_plus', 'overdue_d4_7', 'overdue_d1_3']);
    expect(c0.bucketRequestCount).toBe(1);
    expect(c0.overdueRequestCount).toBe(3);
    expect(c0.bucketD8PlusCount).toBe(1);
    expect(c0.bucketD4to7Count).toBe(1);
    expect(c0.bucketD1to3Count).toBe(1);
    expect(c0.openItemCount).toBe(4);
    expect(c0.pendingItemCount).toBe(3);
    expect(c0.receivedItemCount).toBe(1);
    expect(c0.receivedPendingReviewCount).toBe(1);
    expect(c0.reminderDueCount).toBe(1);
    expect(c0.hasActiveLinkCount).toBe(2);
    expect(c0.channelEmailCount).toBe(1);
    expect(c0.channelLinkCount).toBe(1);
    expect(c0.channelZaloCopyCount).toBe(1);
    expect(c0.maxDaysOverdue).toBe(10);
    expect(c0.oldestDueDate).toBe(addIsoDays(todayIso, -10));
    expect(c0.runKey).toBe(compactDocumentRequestOverdueRunKey(entityA1, 'overdue_d8_plus', periodYm));
    expect(c0.runKey.length).toBeLessThanOrEqual(56);

    const evalJson = JSON.stringify(evalRows);
    for (const secret of [
      'Secret Vendor D8',
      'Secret Vendor D4',
      'Secret Vendor D1',
      'd8-secret@example.com',
      'd4-secret@example.com',
      'Secret D8 request note',
      'Secret D4 request note',
      'Secret D1 request note',
      'CONFIDENTIAL NOTE ALPHA',
      'CONFIDENTIAL NOTE BETA',
      'CONFIDENTIAL NOTE GAMMA',
      'CONFIDENTIAL NOTE DELTA',
      reqD8.requestId,
      reqD4.requestId,
      reqD1.requestId,
      reqD8.linkTokenHash!,
      reqD4.linkTokenHash!,
      l1,
      l2,
      l3,
      l4,
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install zero-setup document_request_overdue_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'document_request_overdue_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const mailCountBefore = await admin(async (c) =>
      Number((await c.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`, [orgA])).rows[0]!.cnt),
    );
    const jeCountBefore = await admin(async (c) =>
      Number((await c.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [orgA])).rows[0]!.cnt),
    );

    // 3. Schedule sweep emits highest-urgency bucket (overdue_d8_plus).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(`:docreq:`);
    expect(cand.idempotencyKey).toContain(`:overdue_d8_plus:${periodYm}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'overdue_d8_plus',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.document_request.overdue',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          recipientName: 'SPOOFED_RECIPIENT',
          bankLineDescription: 'SPOOFED_BANK_NOTE',
          overdueRequestCount: 999,
        },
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
          ...cand.rawPayload,
          recipientEmail: 'spoof@example.com',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('documentRequest.legalEntityId');
    expect(Object.keys(facts)).not.toContain('documentRequest.runKey');
    expect(facts['documentRequest.bucket']).toBe('overdue_d8_plus');
    expect(facts['documentRequest.overdueRequestCount']).toBe(3);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      c0.runKey,
      'Secret Vendor D8',
      'd8-secret@example.com',
      'CONFIDENTIAL NOTE ALPHA',
      'SPOOFED_RECIPIENT',
      'SPOOFED_BANK_NOTE',
      'spoof@example.com',
      '999',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Quá hạn 8+ ngày');
    expect(preflight.request.fallbackText).toContain('3 tổng quá hạn');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task, zero mail, zero JE, last_reminded_at NULL.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.document_request.overdue',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:docreq:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (await c.query<{ title: string; description: string }>(`SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`, [orgA])).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('Quá hạn 8+ ngày');
    expect(tasks[0]!.description).toContain('không tự động gửi email');

    const mailCountAfter = await admin(async (c) =>
      Number((await c.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`, [orgA])).rows[0]!.cnt),
    );
    const jeCountAfter = await admin(async (c) =>
      Number((await c.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`, [orgA])).rows[0]!.cnt),
    );
    const remindedCount = await admin(async (c) =>
      Number((await c.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM ludy_finance.document_request WHERE org_id = $1 AND last_reminded_at IS NOT NULL`, [orgA])).rows[0]!.cnt),
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);
    expect(remindedCount).toBe(0);

    // 6. Escalation: after overdue_d8_plus has run, next sweep returns overdue_d4_7 (not dedup-blocked).
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:overdue_d4_7:${periodYm}`);

    // 7. Per-bucket condition evaluation matches overdue_d4_7 behind overdue_d8_plus without burning dedup keys.
    const condOrg = (await createOrg(app, asUser(ownerA), 'DocReq Bucket Cond Org')).orgId;
    const condEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [condOrg])).rows[0]!.id,
    );
    const cl1 = await seedBankLine({ orgId: condOrg, legalEntityId: condEntity, valueDate: addIsoDays(todayIso, -12), position: 1 });
    const cl2 = await seedBankLine({ orgId: condOrg, legalEntityId: condEntity, valueDate: addIsoDays(todayIso, -8), position: 2 });
    await seedDocumentRequest({ orgId: condOrg, legalEntityId: condEntity, dueDate: addIsoDays(todayIso, -10), createdBy: ownerA, items: [{ bankLineId: cl1, status: 'pending' }] });
    await seedDocumentRequest({ orgId: condOrg, legalEntityId: condEntity, dueDate: addIsoDays(todayIso, -5), createdBy: ownerA, items: [{ bankLineId: cl2, status: 'pending' }] });
    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'document_request_overdue_review', enable: false, legalEntityId: condEntity },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: condInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'documentRequest.bucket', op: 'eq', value: 'overdue_d4_7' }],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condInstalled.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.idempotencyKey).toContain(`:overdue_d4_7:${periodYm}`);

    // 8. Stale preferredBucket rejected on dispatch (never runs under mismatched bucket key).
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.document_request.overdue',
        idempotencyKey: `sched:${condFlow.id}:docreq:stale-bucket-test`,
        rawPayload: {
          legalEntityId: condEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'overdue_d1_3',
        },
      },
      { orgId: condOrg, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // 9. Cross-org dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.document_request.overdue',
        idempotencyKey: `sched:${flow.id}:docreq:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'overdue_d8_plus',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty DocReq Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active DocReq Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const ml = await seedBankLine({ orgId: orgMany, legalEntityId: activeEntity, valueDate: addIsoDays(todayIso, -10), position: 1 });
    await seedDocumentRequest({ orgId: orgMany, legalEntityId: activeEntity, dueDate: addIsoDays(todayIso, -2), createdBy: ownerMany, items: [{ bankLineId: ml, status: 'pending' }] });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'document_request_overdue_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'overdue_d1_3',
    });
  });
});
