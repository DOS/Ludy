// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 worker-level DB tests for sign-bulk-worker (#6322):
//   - runSignBulkDispatchJob catches a DomainError from sign.bulk.send_merged_recipient and calls
//     sign.bulk.mark_recipient_failed to void the orphaned draft envelope.
//   - Generic 404 DomainError (e.g. SIGN_DOCUMENT_NOT_FOUND) is NOT swallowed on either recipient_ready
//     or batch merging recovery paths; only FORBIDDEN and SIGN_BULK_NOT_FOUND exit silently.
//   - Transient sign.bulk.pending_recipients errors in recipient_ready recovery log a structured
//     warning and propagate for pg-boss retry instead of returning completed.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { runSignBulkDispatchJob } from '../src/sign-bulk-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('sign-bulk-worker recovery DB tests (#6322)', () => {
  const dbName = `ludy_test_sign_bulk_worker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-bulk-worker-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgA, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function createActiveDocxTemplate(tag: string) {
    const pdfFile = await ingestPdf(`docx-tpl-pdf-${tag}`);
    const docxBytes = Uint8Array.from(Buffer.from(`PK\x03\x04fake-docx-${tag}`, 'utf8'));
    const docxSha = sha256Hex(docxBytes);
    const docxKey = fileKey(orgA, docxSha);
    const docxGen = contentGeneration(docxSha);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `bulk-template-${tag}.docx`,
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: docxKey,
        generation: docxGen,
        source: 'sign_template_docx',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: `Docx Worker Template ${tag}`, routingMode: 'parallel', sourceFileId: pdfFile.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgA, tpl.templateId, docxFileId, docxKey, docxGen, docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgA, tpl.templateId, docxFileId, docxKey, docxGen, docxSha],
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          {
            roleOrder: 1,
            roleKey: 'r1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            label: null,
            required: true,
          },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: 'Khach hang',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          {
            roleKey: 'r1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    return { templateId: tpl.templateId, docxSha };
  }

  async function completeDocxMergePassed(envelopeId: string, docxSha: string, tag: string) {
    const mergedPdf = await ingestPdf(`merged-${tag}`);
    await workerRuntime.execute(
      'sign.docx_merge.complete',
      {
        envelopeId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdf.fileId,
        storageKey: mergedPdf.storageKey,
        generation: mergedPdf.generation,
        sha256: mergedPdf.sha256,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          {
            roleOrder: 1,
            roleKey: 'r1',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            label: null,
            required: true,
          },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'bulk-worker-app-pw', ludy_worker: 'bulk-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'bulk-worker-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'bulk-worker-pw'), max: 3 });

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-bulk-worker',
      subject: 'owner-a',
      email: 'ownera@sign-bulk-worker.test',
      name: 'Owner A',
    });
    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty Bulk Worker')).orgId;
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('catches real DomainError from sign.bulk.send_merged_recipient and calls mark_recipient_failed to void the orphaned draft envelope', async () => {
    const { templateId, docxSha } = await createActiveDocxTemplate('real-domain-err');

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId,
        title: 'Worker DomainError Recovery Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Corp Err', email: 'err1@worker-recovery.test', mergeValues: { company_name: 'Cty Err' } }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const dispatchRes = await runSignBulkDispatchJob(
      { runtime: workerRuntime },
      { orgId: orgA, kind: 'batch', bulkSendId: created.bulkSendId },
    );
    expect(dispatchRes).toEqual({ status: 'completed', processed: 1, failed: 0 });

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string; envelopeId: string | null; status: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    const envelopeId = pending.recipients[0]?.envelopeId;
    expect(envelopeId).toBeTruthy();

    await completeDocxMergePassed(envelopeId!, docxSha, 'real-domain-err');

    // Remove the draft envelope's signature field so sign.bulk.send_merged_recipient throws a real DomainError.
    await adminPool!.query('DELETE FROM ludy_sign.field WHERE org_id = $1 AND envelope_id = $2', [orgA, envelopeId]);

    const readyRes = await runSignBulkDispatchJob(
      { runtime: workerRuntime },
      { orgId: orgA, kind: 'recipient_ready', bulkSendId: created.bulkSendId, envelopeId: envelopeId!, outcome: 'passed' },
    );
    expect(readyRes).toEqual({ status: 'completed', processed: 0, failed: 1 });

    const envAfter = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, envelopeId],
    );
    expect(envAfter.rows[0]).toEqual({ status: 'voided', void_reason: 'bulk_send_failed' });

    const detail = await runtime.query<{
      batch: { status: string; failedCount: number; sentCount: number };
      recipients: Array<{ status: string; errorCode: string | null }>;
    }>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.batch).toMatchObject({ status: 'failed', failedCount: 1, sentCount: 0 });
    expect(detail.recipients[0]).toMatchObject({ status: 'failed', errorCode: 'SIGN_BULK_DISPATCH_FAILED' });
  });

  it('recovers non-SIGN_BULK_NOT_FOUND 404 DomainError on both recipient_ready and batch merging paths, while ignoring SIGN_BULK_NOT_FOUND', async () => {
    const { templateId, docxSha } = await createActiveDocxTemplate('404-recovery');

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId,
        title: 'Worker 404 Recovery Batch',
        deliveryMode: 'email',
        confirmedCount: 2,
        recipients: [
          { name: 'Doc 404 One', email: 'doc404-1@worker-recovery.test', mergeValues: { company_name: 'Cty 1' } },
          { name: 'Doc 404 Two', email: 'doc404-2@worker-recovery.test', mergeValues: { company_name: 'Cty 2' } },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runSignBulkDispatchJob(
      { runtime: workerRuntime },
      { orgId: orgA, kind: 'batch', bulkSendId: created.bulkSendId },
    );

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string; envelopeId: string | null }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    const env1 = pending.recipients[0]!.envelopeId!;
    const env2 = pending.recipients[1]!.envelopeId!;

    await completeDocxMergePassed(env1, docxSha, '404-1');
    await completeDocxMergePassed(env2, docxSha, '404-2');

    let nextErrorCode = 'SIGN_DOCUMENT_NOT_FOUND';
    let recoveryQueryCalls = 0;
    let markFailedCalls = 0;
    const doc404Runtime: Pick<Runtime, 'execute' | 'query' | 'appOn'> = {
      appOn: (orgId, moduleName, opts) => workerRuntime.appOn(orgId, moduleName, opts),
      query: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['query']>[2]) => {
        if (name === 'sign.bulk.pending_recipients') {
          recoveryQueryCalls += 1;
        }
        return workerRuntime.query<O>(name, rawInput, options);
      },
      execute: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['execute']>[2]) => {
        if (name === 'sign.bulk.send_merged_recipient') {
          return Promise.reject(new DomainError(nextErrorCode, 404, 'Missing document or batch'));
        }
        if (name === 'sign.bulk.mark_recipient_failed') {
          markFailedCalls += 1;
        }
        return workerRuntime.execute<O>(name, rawInput, options);
      },
    };

    // 1. recipient_ready path: SIGN_DOCUMENT_NOT_FOUND (404) triggers mark_recipient_failed & voids draft envelope.
    const r1Res = await runSignBulkDispatchJob(
      { runtime: doc404Runtime },
      { orgId: orgA, kind: 'recipient_ready', bulkSendId: created.bulkSendId, envelopeId: env1, outcome: 'passed' },
    );
    expect(r1Res).toEqual({ status: 'completed', processed: 0, failed: 1 });

    // 2. batch merging recovery path: SIGN_DOCUMENT_NOT_FOUND (404) triggers mark_recipient_failed & voids draft envelope.
    const batchRes = await runSignBulkDispatchJob(
      { runtime: doc404Runtime },
      { orgId: orgA, kind: 'batch', bulkSendId: created.bulkSendId },
    );
    expect(batchRes).toEqual({ status: 'completed', processed: 0, failed: 1 });
    expect(markFailedCalls).toBe(2);

    const envsAfter = await adminPool!.query<{ id: string; status: string; void_reason: string | null }>(
      'SELECT id, status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
      [orgA, [env1, env2]],
    );
    expect(envsAfter.rows).toHaveLength(2);
    for (const row of envsAfter.rows) {
      expect(row.status).toBe('voided');
      expect(row.void_reason).toBe('bulk_send_failed');
    }

    // 3. SIGN_BULK_NOT_FOUND (404) exits silently without querying recovery rows or calling mark_recipient_failed.
    nextErrorCode = 'SIGN_BULK_NOT_FOUND';
    recoveryQueryCalls = 0;
    markFailedCalls = 0;
    const missingBatchId = randomUUID();
    const notFoundRes = await runSignBulkDispatchJob(
      { runtime: doc404Runtime },
      { orgId: orgA, kind: 'recipient_ready', bulkSendId: missingBatchId, envelopeId: randomUUID(), outcome: 'passed' },
    );
    expect(notFoundRes).toEqual({ status: 'completed', processed: 0, failed: 0 });
    expect(recoveryQueryCalls).toBe(0);
    expect(markFailedCalls).toBe(0);
  });

  it('logs structured warning and propagates transient sign.bulk.pending_recipients errors in recipient_ready recovery', async () => {
    const warnings: unknown[][] = [];
    const transientError = new Error('connection terminated unexpectedly');
    const failingQueryRuntime: Pick<Runtime, 'execute' | 'query' | 'appOn'> = {
      appOn: (orgId, moduleName, opts) => workerRuntime.appOn(orgId, moduleName, opts),
      execute: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['execute']>[2]) => {
        if (name === 'sign.bulk.send_merged_recipient') {
          return Promise.reject(new DomainError('SIGN_INVALID_SIGNER', 422, 'Signer invalid'));
        }
        return workerRuntime.execute<O>(name, rawInput, options);
      },
      query: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['query']>[2]) => {
        if (name === 'sign.bulk.pending_recipients') {
          return Promise.reject(transientError);
        }
        return workerRuntime.query<O>(name, rawInput, options);
      },
    };

    const batchId = randomUUID();
    await expect(
      runSignBulkDispatchJob(
        {
          runtime: failingQueryRuntime,
          log: {
            warn: (...args: unknown[]) => warnings.push(args),
            error: () => {},
          },
        },
        { orgId: orgA, kind: 'recipient_ready', bulkSendId: batchId, envelopeId: randomUUID(), outcome: 'passed' },
      ),
    ).rejects.toBe(transientError);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual([
      `[sign-bulk] pending_recipients recovery lookup failed for batch ${batchId.slice(0, 8)}`,
      'Error',
    ]);

    const moduleOffRuntime: Pick<Runtime, 'execute' | 'query' | 'appOn'> = {
      ...failingQueryRuntime,
      query: () => Promise.reject(new DomainError('MODULE_OFF', 404, 'Module sign disabled')),
    };
    const offRes = await runSignBulkDispatchJob(
      { runtime: moduleOffRuntime },
      { orgId: orgA, kind: 'recipient_ready', bulkSendId: batchId, envelopeId: randomUUID(), outcome: 'passed' },
    );
    expect(offRes).toEqual({ status: 'skipped_app_off', processed: 0, failed: 0 });
  });

  it('passes expectedEnvelopeId on mark_recipient_failed and leaves a concurrently retried envelope untouched', async () => {
    const { templateId, docxSha } = await createActiveDocxTemplate('concurrent-retry-guard');

    async function setupFailingDraftBatch(tag: string) {
      const batch = await runtime.execute<{ bulkSendId: string }>(
        'sign.bulk.create',
        {
          templateId,
          title: `Worker Concurrent Retry Guard ${tag}`,
          deliveryMode: 'email',
          confirmedCount: 1,
          recipients: [{ name: `Corp ${tag}`, email: `${tag}@worker-recovery.test`, mergeValues: { company_name: `Cty ${tag}` } }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await runSignBulkDispatchJob(
        { runtime: workerRuntime },
        { orgId: orgA, kind: 'batch', bulkSendId: batch.bulkSendId },
      );
      const pending = await workerRuntime.query<{
        recipients: Array<{ recipientId: string; envelopeId: string | null }>;
      }>(
        'sign.bulk.pending_recipients',
        { bulkSendId: batch.bulkSendId },
        { actor: asSystem('sign-bulk-worker'), orgId: orgA },
      );
      const recipientId = pending.recipients[0]!.recipientId;
      const envelopeId = pending.recipients[0]!.envelopeId!;
      await completeDocxMergePassed(envelopeId, docxSha, `${tag}-env1`);
      await adminPool!.query('DELETE FROM ludy_sign.field WHERE org_id = $1 AND envelope_id = $2', [orgA, envelopeId]);
      return { bulkSendId: batch.bulkSendId, recipientId, envelopeId };
    }

    function createConcurrentRetrySpy(bulkSendId: string, recipientId: string, oldEnvelopeId: string) {
      let retriedEnvelopeId = '';
      let injected = false;
      const payloads: unknown[] = [];
      const spyRuntime: Pick<Runtime, 'execute' | 'query' | 'appOn'> = {
        appOn: (orgId, moduleName, opts) => workerRuntime.appOn(orgId, moduleName, opts),
        query: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['query']>[2]) =>
          workerRuntime.query<O>(name, rawInput, options),
        execute: async <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['execute']>[2]) => {
          if (name === 'sign.bulk.mark_recipient_failed') {
            payloads.push(rawInput);
            if (!injected) {
              injected = true;
              await workerRuntime.execute(
                'sign.bulk.mark_recipient_failed',
                {
                  bulkSendId,
                  recipientId,
                  errorCode: 'SIGN_BULK_DISPATCH_FAILED',
                  expectedEnvelopeId: oldEnvelopeId,
                },
                { actor: asSystem('sign-bulk-worker-peer'), orgId: orgA },
              );
              await runtime.execute(
                'sign.bulk.retry_failed',
                { bulkSendId },
                { actor: asUser(ownerA), orgId: orgA },
              );
              const retriedProc = await workerRuntime.execute<{ envelopeId: string }>(
                'sign.bulk.process_recipient',
                { bulkSendId, recipientId },
                { actor: asSystem('sign-bulk-worker-peer'), orgId: orgA },
              );
              retriedEnvelopeId = retriedProc.envelopeId;
            }
          }
          return workerRuntime.execute<O>(name, rawInput, options);
        },
      };
      return { spyRuntime, payloads, getRetriedEnvelopeId: () => retriedEnvelopeId };
    }

    // 1. recipient_ready path: stale failure with expectedEnvelopeId = env1 is a no-op after concurrent retry_failed -> env1Retry.
    const case1 = await setupFailingDraftBatch('race1');
    const spy1 = createConcurrentRetrySpy(case1.bulkSendId, case1.recipientId, case1.envelopeId);
    const res1 = await runSignBulkDispatchJob(
      { runtime: spy1.spyRuntime },
      { orgId: orgA, kind: 'recipient_ready', bulkSendId: case1.bulkSendId, envelopeId: case1.envelopeId, outcome: 'passed' },
    );
    expect(res1).toEqual({ status: 'completed', processed: 0, failed: 0 });
    expect(spy1.payloads).toEqual([
      {
        bulkSendId: case1.bulkSendId,
        recipientId: case1.recipientId,
        errorCode: 'SIGN_BULK_DISPATCH_FAILED',
        expectedEnvelopeId: case1.envelopeId,
      },
    ]);
    const env1Retry = spy1.getRetriedEnvelopeId();
    expect(env1Retry).toBeTruthy();
    expect(env1Retry).not.toBe(case1.envelopeId);

    const env1RetryRow = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env1Retry],
    );
    expect(env1RetryRow.rows[0]).toEqual({ status: 'draft', void_reason: null });

    const detail1 = await runtime.query<{
      batch: { status: string; failedCount: number };
      recipients: Array<{ status: string; envelopeId: string | null }>;
    }>(
      'sign.bulk.get',
      { bulkSendId: case1.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail1.batch).toMatchObject({ status: 'processing', failedCount: 0 });
    expect(detail1.recipients[0]).toMatchObject({ status: 'merging', envelopeId: env1Retry });

    // 2. batch path: merging recovery with expectedEnvelopeId = env2a is a no-op after concurrent retry_failed -> env2b.
    const case2 = await setupFailingDraftBatch('race2');
    const spy2 = createConcurrentRetrySpy(case2.bulkSendId, case2.recipientId, case2.envelopeId);
    const res2 = await runSignBulkDispatchJob(
      { runtime: spy2.spyRuntime },
      { orgId: orgA, kind: 'batch', bulkSendId: case2.bulkSendId },
    );
    expect(res2).toEqual({ status: 'completed', processed: 0, failed: 0 });
    expect(spy2.payloads).toEqual([
      {
        bulkSendId: case2.bulkSendId,
        recipientId: case2.recipientId,
        errorCode: 'SIGN_BULK_DISPATCH_FAILED',
        expectedEnvelopeId: case2.envelopeId,
      },
    ]);
    const env2b = spy2.getRetriedEnvelopeId();
    expect(env2b).toBeTruthy();
    expect(env2b).not.toBe(case2.envelopeId);

    const env2bRow = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env2b],
    );
    expect(env2bRow.rows[0]).toEqual({ status: 'draft', void_reason: null });

    // 3. batch queued path: process_recipient failure passes expectedEnvelopeId = null and is a no-op if a concurrent worker already created env3.
    const batch3 = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId,
        title: 'Worker Concurrent Retry Guard 3',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Corp Race 3', email: 'race3@worker-recovery.test', mergeValues: { company_name: 'Cty Race 3' } }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    let env3 = '';
    const payloads3: unknown[] = [];
    const spy3: Pick<Runtime, 'execute' | 'query' | 'appOn'> = {
      appOn: (orgId, moduleName, opts) => workerRuntime.appOn(orgId, moduleName, opts),
      query: <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['query']>[2]) =>
        workerRuntime.query<O>(name, rawInput, options),
      execute: async <O = unknown>(name: string, rawInput: unknown, options: Parameters<Runtime['execute']>[2]) => {
        if (name === 'sign.bulk.process_recipient') {
          const procRes = await workerRuntime.execute<{ envelopeId: string }>(name, rawInput, options);
          env3 = procRes.envelopeId;
          throw new DomainError('SIGN_DOCX_MERGE_FAILED', 500, 'Simulated worker error after concurrent commit');
        }
        if (name === 'sign.bulk.mark_recipient_failed') {
          payloads3.push(rawInput);
        }
        return workerRuntime.execute<O>(name, rawInput, options);
      },
    };
    const res3 = await runSignBulkDispatchJob(
      { runtime: spy3 },
      { orgId: orgA, kind: 'batch', bulkSendId: batch3.bulkSendId },
    );
    expect(res3).toEqual({ status: 'completed', processed: 0, failed: 0 });
    expect(payloads3).toHaveLength(1);
    expect(payloads3[0]).toMatchObject({
      bulkSendId: batch3.bulkSendId,
      errorCode: 'SIGN_DOCX_MERGE_FAILED',
      expectedEnvelopeId: null,
    });
    expect(env3).toBeTruthy();
    const env3Row = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env3],
    );
    expect(env3Row.rows[0]).toEqual({ status: 'draft', void_reason: null });
  });
});
