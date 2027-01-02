// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Wave 43-1 kernel.proposal.original_flagged trigger and
// original_invoice_mismatch_recovery starter template (#14060):
//   - Zero-setup template install, AI-off deterministic fallback creating R1 review task
//     and link-only kernel.flow_notice pointing to the Inbox proposal (subject_type = 'kernel.proposal')
//   - Zero raw XML prose, filenames, amounts, tax codes, or vendor names in tasks, notices,
//     dry-run previews, or AI preflight context
//   - Idempotent once-per-event dispatch, forged unflagged event refusal, zero ledger edits/reversals
//   - Strict proposal.legal_entity_id scoping (matching notifications.ts:449) and cross-org isolation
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
} from '@ludy/kernel';
import {
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  type FlowDryRunResult,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 43-1 kernel.proposal.original_flagged (#14060)', () => {
  const dbName = `ludy_test_flows_w43_orig_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let appDb: ReturnType<typeof createDb>;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';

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

  async function seedFlaggedOriginal(opts: {
    orgId: string;
    proposalEntityId: string;
    extractionEntityId?: string;
    createdBy: string;
    filename: string;
    differs: boolean;
    signature: 'verified' | 'unverified' | 'none';
    secretTotal: string;
    secretVendor: string;
    secretTaxCode: string;
  }): Promise<{ proposalId: string; fileId: string }> {
    const proposalId = randomUUID();
    const fileId = randomUUID();
    const sha256 = createHash('sha256').update(`${fileId}:${opts.filename}`).digest('hex');
    const resultPayload: Record<string, unknown> = {
      total: opts.secretTotal,
      subtotal: opts.secretTotal,
      vatTotal: '0',
      sellerName: opts.secretVendor,
      sellerTaxCode: opts.secretTaxCode,
      rawXml: `<HDon><Ten>${opts.secretVendor}</Ten><TgTTTBSo>${opts.secretTotal}</TgTTTBSo></HDon>`,
      ...(opts.signature !== 'none' ? { signature: { status: opts.signature } } : {}),
    };
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors, decided_by, decided_at
         ) VALUES ($1, $2, $3, 'finance.invoice.record', 'finance.invoice.record', 'executed', 'Posted invoice', $4::jsonb, ARRAY[$5::uuid], '[]'::jsonb, $5, pg_catalog.now())`,
        [opts.orgId, proposalId, opts.proposalEntityId, JSON.stringify({ total: opts.secretTotal }), opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'application/xml', 512, 'upload', $6)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.filename, opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.extraction (
           org_id, file_id, legal_entity_id, method, status, result, original_of_proposal_id, original_differs, recorded_by_system, completed_at
         ) VALUES ($1, $2, $3, 'einvoice_xml', 'done', $4::jsonb, $5, $6, true, pg_catalog.now())`,
        [
          opts.orgId,
          fileId,
          opts.extractionEntityId ?? opts.proposalEntityId,
          JSON.stringify(resultPayload),
          proposalId,
          opts.differs,
        ],
      );
      await c.query('COMMIT');
    });
    return { proposalId, fileId };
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
    appDb = appBuilt.db;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: 'owner-a@w43-orig.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: 'owner-b@w43-orig.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Cong ty A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Cong ty B')).orgId;

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh A2', 'branch', $3)`,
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

  it('installs original_invoice_mismatch_recovery, runs AI-off fallback once per event, scopes by proposal.legal_entity_id, leaks zero XML/amounts, and leaves the ledger untouched', async () => {
    const flowA1 = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'original_invoice_mismatch_recovery', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flowA1.status).toBe('enabled');
    expect(flowA1.triggerEvent).toBe('kernel.proposal.original_flagged');
    expect(flowA1.maxRisk).toBe('R1');

    const secretFilename = 'secret-original-8899.xml';
    const secretTotal = '987654321';
    const secretVendor = 'SECRET_VENDOR_CO';
    const secretTaxCode = '0109876543';

    // Extraction intentionally carries entityA2 while proposal belongs to entityA1:
    // scoping MUST follow proposal.legal_entity_id (matching notifications.ts:449).
    const flagged = await seedFlaggedOriginal({
      orgId: orgA,
      proposalEntityId: entityA1,
      extractionEntityId: entityA2,
      createdBy: ownerA,
      filename: secretFilename,
      differs: true,
      signature: 'unverified',
      secretTotal,
      secretVendor,
      secretTaxCode,
    });

    const clean = await seedFlaggedOriginal({
      orgId: orgA,
      proposalEntityId: entityA1,
      createdBy: ownerA,
      filename: 'clean-verified.xml',
      differs: false,
      signature: 'verified',
      secretTotal: '123000',
      secretVendor: 'CLEAN_VENDOR',
      secretTaxCode: '0101112223',
    });

    // Dry-run sees the flagged original only and leaks zero XML/amounts/filenames.
    const dryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flowA1.id, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(dryRun.samples.some((s) => s.recordId === flagged.proposalId)).toBe(true);
    expect(dryRun.samples.some((s) => s.recordId === clean.proposalId)).toBe(false);
    const dryRunJson = JSON.stringify(dryRun);
    expect(dryRunJson).not.toContain(secretFilename);
    expect(dryRunJson).not.toContain(secretTotal);
    expect(dryRunJson).not.toContain(secretVendor);
    expect(dryRunJson).not.toContain(secretTaxCode);

    // AI-off dispatch executes deterministically and creates R1 task + link-only proposal notice.
    const eventId = randomUUID();
    const rawPayload = {
      proposalId: flagged.proposalId,
      fileId: flagged.fileId,
      differs: true,
      signature: 'unverified',
      filename: secretFilename,
      total: secretTotal,
      vendorName: secretVendor,
    };
    const first = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: eventId,
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(first.status).toBe('succeeded');
    expect(first.proposalsEnqueued).toHaveLength(0);

    // Replay of the exact same event ID is idempotent.
    const replay = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: eventId,
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(replay.deduplicated).toBe(true);

    let createdTaskId = '';
    await admin(async (c) => {
      const tasks = await c.query<{
        id: string;
        title: string;
        description: string | null;
        legal_entity_id: string;
        source_ref: { ref?: { type?: string; id?: string } };
      }>(
        `SELECT id, title, description, legal_entity_id, source_ref
           FROM ludy_kernel.task
          WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, first.runId],
      );
      expect(tasks.rows).toHaveLength(1);
      const task = tasks.rows[0]!;
      createdTaskId = task.id;
      expect(task.legal_entity_id).toBe(entityA1);
      expect(task.source_ref.ref).toEqual({ type: 'kernel.proposal', id: flagged.proposalId });
      const taskText = `${task.title}\n${task.description ?? ''}`;
      expect(taskText).toContain('số liệu khác chứng từ đã ghi sổ');
      expect(taskText).toContain('chưa xác minh được');
      expect(taskText).toContain(flagged.proposalId);
      expect(taskText).not.toContain(secretFilename);
      expect(taskText).not.toContain(secretTotal);
      expect(taskText).not.toContain(secretVendor);
      expect(taskText).not.toContain(secretTaxCode);
      expect(taskText).not.toContain('<HDon>');

      const notices = await c.query<{
        kind: string;
        subject_type: string | null;
        subject_id: string | null;
        legal_entity_id: string | null;
        detail: Record<string, string>;
      }>(
        `SELECT kind, subject_type, subject_id, legal_entity_id, detail
           FROM ludy_kernel.notification
          WHERE org_id = $1 AND detail ->> 'runId' = $2`,
        [orgA, first.runId],
      );
      expect(notices.rows).toHaveLength(1);
      const notice = notices.rows[0]!;
      expect(notice.kind).toBe('kernel.flow_notice');
      expect(notice.subject_type).toBe('kernel.proposal');
      expect(notice.subject_id).toBe(flagged.proposalId);
      expect(notice.legal_entity_id).toBe(entityA1);
      expect(notice.detail.trigger).toBe('kernel.proposal.original_flagged');
      expect(notice.detail.differs).toBe('true');
      expect(notice.detail.signature).toBe('unverified');
      const noticeJson = JSON.stringify(notice.detail);
      expect(noticeJson).not.toContain(secretFilename);
      expect(noticeJson).not.toContain(secretTotal);
      expect(noticeJson).not.toContain(secretVendor);
      expect(noticeJson).not.toContain(secretTaxCode);

      // Zero ledger entries or reversals created.
      const journals = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgA],
      );
      expect(journals.rows[0]!.cnt).toBe(0);
    });

    // kernel.task.get resolves nested source_ref.ref while preserving flow provenance (#14146).
    const taskDetail = await app.query<{
      task: { sourceRef: Record<string, unknown> };
      proposal: { id: string; title: string; status: string; checks: unknown } | null;
    }>('kernel.task.get', { id: createdTaskId }, { orgId: orgA, actor: asUser(ownerA) });
    expect(taskDetail.proposal).toEqual({
      id: flagged.proposalId,
      title: 'Posted invoice',
      status: 'executed',
      checks: null,
    });
    expect(taskDetail.task.sourceRef).toMatchObject({
      type: 'kernel.automation_flow',
      flowId: flowA1.id,
      flowRunId: first.runId,
      ref: { type: 'kernel.proposal', id: flagged.proposalId },
    });
    expect(taskDetail.task.sourceRef).not.toHaveProperty('triggerActorUserId');

    // Forged event claiming differs=true on a verified, matching original is blocked.
    const forged = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload: {
          proposalId: clean.proposalId,
          fileId: clean.fileId,
          differs: true,
          signature: 'none',
        },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(forged.reasonCode).toBe('RECORD_UNREADABLE');

    // AI-on preflight receives closed flags only (no XML text, filenames, amounts, tax codes, or UUIDs).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId,
        stepIndex: 0,
        rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqJson = JSON.stringify(preflight.request);
      expect(preflight.request.facts).toEqual({
        'original.differs': true,
        'original.signature': 'unverified',
        'original.needsReview': true,
      });
      expect(reqJson).not.toContain(secretFilename);
      expect(reqJson).not.toContain(secretTotal);
      expect(reqJson).not.toContain(secretVendor);
      expect(reqJson).not.toContain(secretTaxCode);
      expect(reqJson).not.toContain(flagged.proposalId);
      expect(reqJson).not.toContain(flagged.fileId);
      expect(reqJson).not.toContain(entityA1);
    }

    // Entity A2-scoped flow does NOT fire for proposal in entity A1 (even though extraction.legal_entity_id is A2).
    const flowA2 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Original flagged A2 only',
        triggerType: 'event',
        triggerEvent: 'kernel.proposal.original_flagged',
        legalEntityId: entityA2,
        steps: [
          {
            id: 'task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Review A2' },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute('kernel.flow.enable', { flowId: flowA2.id }, { orgId: orgA, actor: asUser(ownerA) });
    const crossEntity = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA2.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntity.reasonCode).toBe('RECORD_UNREADABLE');

    // Dry-run on entity A2 excludes the entity A1 proposal whose extraction carries entity A2.
    const dryRunA2 = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flowA2.id, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(dryRunA2.samples.some((s) => s.recordId === flagged.proposalId)).toBe(false);

    // Verified signature with differing amounts reports 'verified' / 'hợp lệ' (never falsely 'missing').
    const verifiedDiff = await seedFlaggedOriginal({
      orgId: orgA,
      proposalEntityId: entityA1,
      createdBy: ownerA,
      filename: 'verified-diff.xml',
      differs: true,
      signature: 'verified',
      secretTotal: '555000',
      secretVendor: 'DIFF_VERIFIED_VENDOR',
      secretTaxCode: '0102223334',
    });
    const verifiedDiffRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload: {
          proposalId: verifiedDiff.proposalId,
          fileId: verifiedDiff.fileId,
          differs: true,
          signature: 'none',
        },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(verifiedDiffRes.status).toBe('succeeded');
    await admin(async (c) => {
      const t = await c.query<{ description: string | null }>(
        `SELECT description FROM ludy_kernel.task WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, verifiedDiffRes.runId],
      );
      expect(t.rows[0]?.description ?? '').toContain('hợp lệ');
      expect(t.rows[0]?.description ?? '').not.toContain('không có');
      const n = await c.query<{ detail: Record<string, string> }>(
        `SELECT detail FROM ludy_kernel.notification WHERE org_id = $1 AND detail ->> 'runId' = $2`,
        [orgA, verifiedDiffRes.runId],
      );
      expect(n.rows[0]?.detail.signature).toBe('verified');
    });

    // Matching amounts with missing signature still triggers and reports 'khớp' + 'không có'.
    const missingSig = await seedFlaggedOriginal({
      orgId: orgA,
      proposalEntityId: entityA1,
      createdBy: ownerA,
      filename: 'missing-sig.xml',
      differs: false,
      signature: 'none',
      secretTotal: '333000',
      secretVendor: 'NO_SIG_VENDOR',
      secretTaxCode: '0104445556',
    });
    const missingSigRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA1.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload: {
          proposalId: missingSig.proposalId,
          fileId: missingSig.fileId,
          differs: false,
          signature: 'none',
        },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(missingSigRes.status).toBe('succeeded');
    await admin(async (c) => {
      const t = await c.query<{ description: string | null }>(
        `SELECT description FROM ludy_kernel.task WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, missingSigRes.runId],
      );
      expect(t.rows[0]?.description ?? '').toContain('số liệu khớp chứng từ đã ghi sổ');
      expect(t.rows[0]?.description ?? '').toContain('không có');
    });

    // Cross-org isolation.
    const flowB = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'original_invoice_mismatch_recovery', enable: true, legalEntityId: entityB1 },
      { orgId: orgB, actor: asUser(ownerB) },
    );
    const crossOrg = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: false,
      },
      { orgId: orgB, actor: asSystem },
    );
    expect(crossOrg.reasonCode).toBe('RECORD_UNREADABLE');
  });

  it('filters configSourceText interpolation for kernel.proposal.original_flagged so fileId and proposalId cannot leak (#14178)', async () => {
    const flagged = await seedFlaggedOriginal({
      orgId: orgA,
      proposalEntityId: entityA1,
      createdBy: ownerA,
      filename: 'config-source-leak.xml',
      differs: true,
      signature: 'unverified',
      secretTotal: '456789',
      secretVendor: 'LEAK_TEST_VENDOR',
      secretTaxCode: '0103334449',
    });

    const customFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Original Flagged Custom SourceText',
        triggerType: 'event',
        triggerEvent: 'kernel.proposal.original_flagged',
        legalEntityId: entityA1,
        steps: [
          {
            id: 'sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: {
              language: 'vi',
              sourceText:
                'differs={{trigger.original.differs}} file={{trigger.original.fileId}} prop={{trigger.original.proposalId}} le={{trigger.original.legalEntityId}}',
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: customFlow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const rawPayload = {
      proposalId: flagged.proposalId,
      fileId: flagged.fileId,
      differs: true,
      signature: 'unverified',
    };
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: customFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'kernel.proposal.original_flagged',
        rawPayload,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId,
        stepIndex: 0,
        rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) return;
    expect(preflight.request.kind).toBe('ai.summarize');
    expect(preflight.request.sourceText).toContain('differs=true');
    expect(preflight.request.sourceText).not.toContain(flagged.fileId);
    expect(preflight.request.sourceText).not.toContain(flagged.proposalId);
    expect(preflight.request.sourceText).not.toContain(entityA1);
  });

  it('resolves top-level and nested flow proposal refs in kernel.task.get with redaction, entity scope, and cross-org safety (#14146)', async () => {
    const adminA = await upsertIdentity(appDb, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: `admin-14146-${randomUUID()}@w43-orig.test`,
      name: 'Admin A',
    });
    const memberA = await upsertIdentity(appDb, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: `member-14146-${randomUUID()}@w43-orig.test`,
      name: 'Member A',
    });
    const viewerA = await upsertIdentity(appDb, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: `viewer-14146-${randomUUID()}@w43-orig.test`,
      name: 'Viewer A',
    });
    const accountantA1 = await upsertIdentity(appDb, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: `acct-a1-14146-${randomUUID()}@w43-orig.test`,
      name: 'Accountant A1',
    });
    const accountantA2 = await upsertIdentity(appDb, {
      issuer: 'flows-w43-orig',
      subject: randomUUID(),
      email: `acct-a2-14146-${randomUUID()}@w43-orig.test`,
      name: 'Accountant A2',
    });

    const draftProposalId = randomUUID();
    const entityA2ProposalId = randomUUID();
    const orgBProposalId = randomUUID();
    const secretDraftTitle = 'Vy -> Ly: Confidential nested flow draft 9911';
    const entityA2Title = 'Entity A2 proposal';
    const orgBTitle = 'Org B proposal';
    const nonFlowTaskId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member'), ($1, $6, 'member')`,
        [orgA, adminA, memberA, viewerA, accountantA1, accountantA2],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4), ($1, $5, 'external_accountant', $6, $4)`,
        [orgA, accountantA1, entityA1, ownerA, accountantA2, entityA2],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors
         ) VALUES
           ($1, $2, $3, $4, $5, 'pending', $6, '{}'::jsonb, ARRAY[$7::uuid], '[]'::jsonb),
           ($1, $8, $9, 'finance.invoice.record', 'finance.invoice.record', 'pending', $10, '{}'::jsonb, ARRAY[$7::uuid], '[]'::jsonb),
           ($11, $12, $13, 'finance.invoice.record', 'finance.invoice.record', 'pending', $14, '{}'::jsonb, ARRAY[$15::uuid], '[]'::jsonb)`,
        [
          orgA,
          draftProposalId,
          entityA1,
          VY_LY_DRAFT_PROPOSAL_KIND,
          VY_LY_DRAFT_ACK_COMMAND,
          secretDraftTitle,
          ownerA,
          entityA2ProposalId,
          entityA2,
          entityA2Title,
          orgB,
          orgBProposalId,
          entityB1,
          orgBTitle,
          ownerB,
        ],
      );
      // Non-flow wrapper with nested ref MUST NOT resolve.
      await c.query(
        `INSERT INTO ludy_kernel.task (
           org_id, id, title, source, source_ref, created_by_type, legal_entity_id
         ) VALUES ($1, $2, 'Non-flow wrapper', 'human', $3::jsonb, 'system', $4)`,
        [
          orgA,
          nonFlowTaskId,
          JSON.stringify({ type: 'other.wrapper', ref: { type: 'kernel.proposal', id: draftProposalId } }),
          entityA1,
        ],
      );
    });

    type TaskDetail = {
      task: { sourceRef: Record<string, unknown> };
      proposal: { id: string; title: string; status: string; checks: unknown } | null;
    };

    // 1. Top-level kernel.proposal ref still resolves and redacts Vy -> Ly title by role.
    const directTask = await app.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Direct draft link', assigneePositionId: null, proposalId: draftProposalId },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const directOwner = await app.query<TaskDetail>('kernel.task.get', { id: directTask.taskId }, { orgId: orgA, actor: asUser(ownerA) });
    expect(directOwner.proposal).toMatchObject({ id: draftProposalId, title: secretDraftTitle, status: 'pending' });
    const directMember = await app.query<TaskDetail>('kernel.task.get', { id: directTask.taskId }, { orgId: orgA, actor: asUser(memberA) });
    expect(directMember.proposal).toMatchObject({ id: draftProposalId, title: VY_LY_DRAFT_REDACTED_TITLE, status: 'pending' });

    // 2. Flow-created nested source_ref.ref resolves, redacts by role, and strips triggerActorUserId.
    const nestedFlowId = randomUUID();
    const nestedRunId = randomUUID();
    const nestedDraftTask = await worker.execute<{ taskId: string }>(
      'kernel.flow.create_task',
      {
        actingUserId: ownerA,
        triggerActorUserId: ownerA,
        flowId: nestedFlowId,
        flowRunId: nestedRunId,
        title: 'Nested draft review',
        legalEntityId: entityA1,
        sourceRef: { type: 'kernel.proposal', id: draftProposalId },
        tainted: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    for (const privilegedId of [ownerA, adminA]) {
      const view = await app.query<TaskDetail>('kernel.task.get', { id: nestedDraftTask.taskId }, { orgId: orgA, actor: asUser(privilegedId) });
      expect(view.proposal).toMatchObject({ id: draftProposalId, title: secretDraftTitle, status: 'pending' });
      expect(view.task.sourceRef).toMatchObject({
        type: 'kernel.automation_flow',
        flowId: nestedFlowId,
        flowRunId: nestedRunId,
        ref: { type: 'kernel.proposal', id: draftProposalId },
      });
      expect(view.task.sourceRef).not.toHaveProperty('triggerActorUserId');
    }
    for (const nonAdminId of [memberA, viewerA]) {
      const view = await app.query<TaskDetail>('kernel.task.get', { id: nestedDraftTask.taskId }, { orgId: orgA, actor: asUser(nonAdminId) });
      expect(view.proposal).toMatchObject({ id: draftProposalId, title: VY_LY_DRAFT_REDACTED_TITLE, status: 'pending' });
    }

    // 3. Non-flow wrapper stays null.
    const nonFlowView = await app.query<TaskDetail>('kernel.task.get', { id: nonFlowTaskId }, { orgId: orgA, actor: asUser(ownerA) });
    expect(nonFlowView.proposal).toBeNull();

    // 4. Entity-scope safety: entity A1 flow task pointing to entity A2 proposal returns null even for owner.
    const crossEntityTask = await worker.execute<{ taskId: string }>(
      'kernel.flow.create_task',
      {
        actingUserId: ownerA,
        flowId: randomUUID(),
        flowRunId: randomUUID(),
        title: 'Cross entity nested ref',
        legalEntityId: entityA1,
        sourceRef: { type: 'kernel.proposal', id: entityA2ProposalId },
        tainted: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    const crossEntityView = await app.query<TaskDetail>('kernel.task.get', { id: crossEntityTask.taskId }, { orgId: orgA, actor: asUser(ownerA) });
    expect(crossEntityView.proposal).toBeNull();

    // Org-level flow task (legalEntityId = null) pointing to entity A1 proposal honors caller RLS le_scope.
    const orgLevelTask = await worker.execute<{ taskId: string }>(
      'kernel.flow.create_task',
      {
        actingUserId: ownerA,
        flowId: randomUUID(),
        flowRunId: randomUUID(),
        title: 'Org level nested ref',
        legalEntityId: null,
        sourceRef: { type: 'kernel.proposal', id: draftProposalId },
        tainted: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    const acctA1View = await app.query<TaskDetail>('kernel.task.get', { id: orgLevelTask.taskId }, { orgId: orgA, actor: asUser(accountantA1) });
    expect(acctA1View.proposal).toMatchObject({ id: draftProposalId, title: VY_LY_DRAFT_REDACTED_TITLE });
    const acctA2View = await app.query<TaskDetail>('kernel.task.get', { id: orgLevelTask.taskId }, { orgId: orgA, actor: asUser(accountantA2) });
    expect(acctA2View.proposal).toBeNull();

    // 5. Cross-org safety: org A flow task pointing to org B proposal returns null; org B user cannot read org A task.
    const crossOrgTask = await worker.execute<{ taskId: string }>(
      'kernel.flow.create_task',
      {
        actingUserId: ownerA,
        flowId: randomUUID(),
        flowRunId: randomUUID(),
        title: 'Cross org nested ref',
        legalEntityId: entityA1,
        sourceRef: { type: 'kernel.proposal', id: orgBProposalId },
        tainted: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    const crossOrgView = await app.query<TaskDetail>('kernel.task.get', { id: crossOrgTask.taskId }, { orgId: orgA, actor: asUser(ownerA) });
    expect(crossOrgView.proposal).toBeNull();
    await expect(
      app.query('kernel.task.get', { id: nestedDraftTask.taskId }, { orgId: orgB, actor: asUser(ownerB) }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  });

  it('hides tainted proposals and tainted extractions from untainted agent runs on nested flow tasks (#14146)', async () => {
    const { agentId, positionId } = await app.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', displayName: 'Agent Taint 14146', leScope: [entityA1] },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const cleanProposalId = randomUUID();
    const taintedProposalId = randomUUID();
    const taintedExtractionProposalId = randomUUID();
    const fileId = randomUUID();
    const extractionId = randomUUID();
    const sha256 = createHash('sha256').update(`taint-14146-${fileId}`).digest('hex');

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'tainted-invoice.pdf', 'application/pdf', 256, 'upload', $5)`,
        [orgA, fileId, sha256, `org/${orgA}/${sha256}`, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.extraction (
           org_id, id, file_id, legal_entity_id, method, status, tainted, result, completed_at
         ) VALUES ($1, $2, $3, $4, 'einvoice_xml', 'done', true, '{}'::jsonb, pg_catalog.now())`,
        [orgA, extractionId, fileId, entityA1],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors, tainted, extraction_id
         ) VALUES
           ($1, $2, $3, 'finance.invoice.record', 'finance.invoice.record', 'pending', 'Clean proposal', '{}'::jsonb, ARRAY[$4::uuid], '[]'::jsonb, false, NULL),
           ($1, $5, $3, 'finance.invoice.record', 'finance.invoice.record', 'pending', 'Tainted proposal', '{}'::jsonb, ARRAY[$4::uuid], '[]'::jsonb, true, NULL),
           ($1, $6, $3, 'finance.invoice.record', 'finance.invoice.record', 'pending', 'Tainted extraction proposal', '{}'::jsonb, ARRAY[$4::uuid], '[]'::jsonb, false, $7)`,
        [orgA, cleanProposalId, entityA1, ownerA, taintedProposalId, taintedExtractionProposalId, extractionId],
      );
    });

    const createFlowTaskForAgent = (title: string, proposalId: string) =>
      worker.execute<{ taskId: string }>(
        'kernel.flow.create_task',
        {
          actingUserId: ownerA,
          flowId: randomUUID(),
          flowRunId: randomUUID(),
          title,
          assigneePositionId: positionId,
          legalEntityId: entityA1,
          sourceRef: { type: 'kernel.proposal', id: proposalId },
          tainted: false,
        },
        { orgId: orgA, actor: asSystem },
      );

    const cleanTask = await createFlowTaskForAgent('Clean flow task', cleanProposalId);
    const taintedTask = await createFlowTaskForAgent('Tainted proposal flow task', taintedProposalId);
    const taintedExtTask = await createFlowTaskForAgent('Tainted extraction flow task', taintedExtractionProposalId);

    const started = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId },
      { orgId: orgA, actor: asSystem },
    );
    expect(started.runId).not.toBeNull();
    const runId = started.runId!;
    const agentActor = { type: 'agent' as const, agentId, runId };

    // Confirm the run starts untainted.
    await admin(async (c) => {
      const r = await c.query<{ tainted: boolean }>('SELECT tainted FROM ludy_kernel.ai_run WHERE id = $1', [runId]);
      expect(r.rows[0]?.tainted).toBe(false);
    });

    type AgentTaskView = { proposal: { id: string; title: string } | null };

    // Untainted agent run sees the clean proposal, but receives proposal: null for both tainted cases.
    const cleanView = await worker.query<AgentTaskView>('kernel.task.get', { id: cleanTask.taskId }, { orgId: orgA, actor: agentActor });
    expect(cleanView.proposal).toMatchObject({ id: cleanProposalId, title: 'Clean proposal' });
    const taintedView = await worker.query<AgentTaskView>('kernel.task.get', { id: taintedTask.taskId }, { orgId: orgA, actor: agentActor });
    expect(taintedView.proposal).toBeNull();
    const taintedExtView = await worker.query<AgentTaskView>('kernel.task.get', { id: taintedExtTask.taskId }, { orgId: orgA, actor: agentActor });
    expect(taintedExtView.proposal).toBeNull();

    // Tainted agent run receives both tainted proposals as expected.
    await admin((c) => c.query('UPDATE ludy_kernel.ai_run SET tainted = true WHERE id = $1', [runId]));
    const taintedRunProp = await worker.query<AgentTaskView>('kernel.task.get', { id: taintedTask.taskId }, { orgId: orgA, actor: agentActor });
    expect(taintedRunProp.proposal).toMatchObject({ id: taintedProposalId, title: 'Tainted proposal' });
    const taintedRunExt = await worker.query<AgentTaskView>('kernel.task.get', { id: taintedExtTask.taskId }, { orgId: orgA, actor: agentActor });
    expect(taintedRunExt.proposal).toMatchObject({ id: taintedExtractionProposalId, title: 'Tainted extraction proposal' });

    await worker.execute('kernel.agent.run.finish', { runId, outcome: 'succeeded' }, { orgId: orgA, actor: asSystem });
  });
});
