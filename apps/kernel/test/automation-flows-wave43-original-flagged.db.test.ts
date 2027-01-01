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
import type { FlowDryRunResult, FlowView } from '@ludy/kernel-contract';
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

    await admin(async (c) => {
      const tasks = await c.query<{
        title: string;
        description: string | null;
        legal_entity_id: string;
        source_ref: { ref?: { type?: string; id?: string } };
      }>(
        `SELECT title, description, legal_entity_id, source_ref
           FROM ludy_kernel.task
          WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, first.runId],
      );
      expect(tasks.rows).toHaveLength(1);
      const task = tasks.rows[0]!;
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
      secretTaxCode: '0103334445',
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
});
