// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/transcript-extract.ts (#10850):
//   1. clockNow deterministic fallback and case-folded advisory lock key canonicalization
//   2. classifyTranscriptUpload runtime type guards and Unicode invisible/bidi/control/surrogate/NFC sanitization
//   3. personOf fail-closed checks on blank/whitespace userId, MCP, and non-user actors
//   4. transcriptExtractRequest advisory lock + duplicate jobId rejection (409 CONFLICT, no duplicate emit/audit)
//   5. transcriptExtractComplete case-folded lock, deterministic clockNow cutoff, idempotency, and orphan refusal
//   6. transcriptExtractStatus bounded separate LIMIT 1 queries, earliest request ownership, and SHA256 normalization
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { TranscriptExtractCompleteInput, TranscriptExtractRequestInput, TranscriptExtractStatusInput } from '@ludy/kernel-contract';
import { DomainError, tmpKey, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  classifyTranscriptUpload,
  clockNow,
  transcriptExtractAuthorize,
  transcriptExtractBlobKey,
  transcriptExtractComplete,
  transcriptExtractLockKey,
  transcriptExtractRequest,
  transcriptExtractStatus,
} from '../src/transcript-extract.ts';

const ORG_ID = '0195F0A0-0000-7000-8000-00000000000A';
const ORG_ID_LOWER = ORG_ID.toLowerCase();
const USER_A = '0195f0a0-0000-7000-8000-000000000101';
const USER_B = '0195f0a0-0000-7000-8000-000000000102';
const JOB_ID_UPPER = '0195F0A0-0000-7000-8000-000000000ABC';
const JOB_ID_LOWER = JOB_ID_UPPER.toLowerCase();
const INPUT_SHA = 'a'.repeat(64);
const RESULT_SHA = 'b'.repeat(64);

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6]);
const OLE2_BYTES = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n');

interface MockAuditState {
  requestRows?: Array<{ id?: string; requested_by?: string | null }>;
  completeRows?: Array<{ id?: string; complete_ok?: string | null; result_sha256?: string | null; error_code?: string | null }>;
}

function createHarness(
  state: MockAuditState = {},
  opts: {
    orgId?: string;
    actor?: CommandContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const audits: Array<Record<string, unknown>> = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();
      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [] as R[] };
      }
      if (lower.includes("command = 'meetings.transcript_extract.request'")) {
        return { rows: (state.requestRows ?? []) as R[] };
      }
      if (lower.includes("command = 'meetings.transcript_extract.complete'")) {
        return { rows: (state.completeRows ?? []) as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented in unit harness');
    }) as DatabaseConnection['streamQuery'],
  };

  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const trx = db as unknown as Transaction<Database>;
  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: USER_A, aal: 'aal1' };
  const orgId = opts.orgId ?? ORG_ID;

  const baseCtx: Record<string, unknown> = {
    trx,
    orgId,
    actor,
    commandId: '0195f0a0-0000-7000-8000-000000000999',
    proposalId: null,
    build: 'test',
    emit: async (type: string, payload: Record<string, unknown>) => {
      emitted.push({ type, payload });
      return '0195f0a0-0000-7000-8000-000000000888';
    },
    activity: async () => undefined,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    permissionEntity: () => undefined,
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-21T12:00:00.000Z');
  }

  return {
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
    queries,
    emitted,
    audits,
  };
}

function captureError(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError');
}

async function captureAsyncError(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError');
}

describe('clockNow and transcriptExtractLockKey (#10850)', () => {
  it('accepts valid finite ctx.now and falls back to wall-clock Date when missing, invalid, or out of range', () => {
    const fixed = new Date('2026-12-21T10:00:00.000Z');
    const validHarness = createHarness({}, { now: fixed });
    expect(clockNow(validHarness.cmdCtx).getTime()).toBe(fixed.getTime());

    const queryOnlyHarness = createHarness({}, { omitNow: true });
    const before = Date.now();
    const resolvedOmitted = clockNow(queryOnlyHarness.queryCtx);
    const after = Date.now();
    expect(resolvedOmitted.getTime()).toBeGreaterThanOrEqual(before - 5);
    expect(resolvedOmitted.getTime()).toBeLessThanOrEqual(after + 5);

    for (const badNow of [
      new Date(Number.NaN),
      new Date('0001-01-01T00:00:00.000Z'),
      new Date('0000-01-01T00:00:00.000Z'),
      '2026-12-21T10:00:00.000Z' as unknown as Date,
    ]) {
      const h = createHarness({}, { now: badNow });
      const resolved = clockNow(h.cmdCtx);
      expect(Number.isFinite(resolved.getTime())).toBe(true);
      expect(resolved.getUTCFullYear()).toBeGreaterThanOrEqual(2020);
    }
  });

  it('canonicalizes orgId and jobId to lowercase for the advisory lock key', () => {
    expect(transcriptExtractLockKey(ORG_ID, JOB_ID_UPPER)).toBe(`meetings.transcript_extract:${ORG_ID_LOWER}:${JOB_ID_LOWER}`);
    expect(transcriptExtractLockKey(ORG_ID_LOWER, JOB_ID_LOWER)).toBe(transcriptExtractLockKey(ORG_ID, JOB_ID_UPPER));
  });
});

describe('classifyTranscriptUpload hardening (#10850)', () => {
  it('guards non-Uint8Array bytes, non-string rawName, and non-nullish non-string rawMime', () => {
    for (const badBytes of [null, undefined, 'PK\x03\x04', [0x50, 0x4b, 0x03, 0x04], { byteLength: 10 }]) {
      const err = captureError(() => classifyTranscriptUpload(badBytes as unknown as Uint8Array, 'hop.docx', DOCX_MIME));
      expect(err).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NO_FILE', status: 400 });
    }

    for (const badName of [null, undefined, 123, { toString: () => 'hop.docx' }]) {
      const err = captureError(() => classifyTranscriptUpload(ZIP_BYTES, badName as unknown as string, DOCX_MIME));
      expect(err).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    }

    // Even with non-string rawName, OLE2 bytes and macroEnabled MIME still fail on TRANSCRIPT_EXTRACT_MACRO_OR_OLD.
    expect(captureError(() => classifyTranscriptUpload(OLE2_BYTES, null as unknown as string, ''))).toMatchObject({
      code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD',
      status: 422,
    });
    expect(
      captureError(() => classifyTranscriptUpload(ZIP_BYTES, undefined as unknown as string, 'application/vnd.ms-word.document.macroEnabled.12')),
    ).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', status: 422 });

    // Non-nullish non-string rawMime fails closed instead of collapsing to empty allowed MIME.
    for (const badMime of [123, {}, ['application/pdf'], true]) {
      const err = captureError(() => classifyTranscriptUpload(ZIP_BYTES, 'hop.docx', badMime as unknown as string));
      expect(err).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_UNSUPPORTED', status: 415 });
    }
  });

  it('strips invisible, bidi, C0/C1 control, Unicode tag, CGJ, and lone surrogate characters before macro and extension checks', () => {
    const spoofedMacroNames = [
      'evil.docm\u200B',
      'evil.docm\uFEFF',
      'evil.doc\u202Em',
      'evil.do\u2066cm',
      'evil.\u034Fdocm',
      'evil.dotm\u{E0001}\u007F\u0085',
      'evil.docm\uD800',
      'evil.dotm\uDC00',
      'C:\\Users\\lan\\evil.\u200Bdocm\u0000\u009F',
    ];
    for (const name of spoofedMacroNames) {
      const err = captureError(() => classifyTranscriptUpload(ZIP_BYTES, name, DOCX_MIME));
      expect(err, name).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', status: 422 });
    }

    const spoofedMacroMimes = [
      'application/vnd.ms-word.document.macro\u200Benabled.12',
      'application/vnd.ms-word.document.macro\u202Eenabled.12; charset=utf-8',
      'application/vnd.ms-word.document.macro\uD800enabled.12',
      'application/vnd.ms-word.document.macro\u{E0020}enabled.12',
      'application/vnd.ms-word.document.macro\u0085\u00ADenabled.12',
    ];
    for (const mime of spoofedMacroMimes) {
      const err = captureError(() => classifyTranscriptUpload(ZIP_BYTES, 'hop.docx', mime));
      expect(err, mime).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', status: 422 });
    }

    // Legitimate .docx and .pdf names with trailing invisible chars or Vietnamese NFD normalize and classify cleanly.
    expect(classifyTranscriptUpload(ZIP_BYTES, 'hop.docx\u200B', DOCX_MIME)).toEqual({ kind: 'docx', contentType: DOCX_MIME });
    expect(classifyTranscriptUpload(ZIP_BYTES, 'Bie\u0302n ba\u0309n ho\u0323p.docx\u200B', `${DOCX_MIME}\u200B; charset=binary`)).toEqual({
      kind: 'docx',
      contentType: DOCX_MIME,
    });
    expect(classifyTranscriptUpload(PDF_BYTES, 'hop.pdf\u200F\uFEFF', 'application/pdf\u200B; charset=binary')).toEqual({
      kind: 'pdf',
      contentType: PDF_MIME,
    });
  });
});

describe('personOf fail-closed actor guards (#10850)', () => {
  it('rejects empty, whitespace-only, MCP, and non-user actors across authorize, request, and status', async () => {
    const badActors: CommandContext['actor'][] = [
      { type: 'user', userId: '', aal: 'aal1' },
      { type: 'user', userId: '   \t\n  ', aal: 'aal1' },
      {
        type: 'user',
        userId: USER_A,
        aal: 'aal1',
        mcp: {
          grantId: '0195f0a0-0000-7000-8000-000000000555',
          clientId: 'test',
          clientName: 'Test MCP',
          scopes: ['meetings:read'],
        },
      },
      { type: 'system', component: 'worker' },
    ];

    for (const actor of badActors) {
      const authH = createHarness({}, { actor });
      expect(await captureAsyncError(transcriptExtractAuthorize.handler(authH.queryCtx, {}))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(authH.queries).toHaveLength(0);

      const reqH = createHarness({}, { actor });
      const reqInput: TranscriptExtractRequestInput = { jobId: JOB_ID_LOWER, kind: 'docx', sizeBytes: 128, sha256: INPUT_SHA };
      expect(await captureAsyncError(transcriptExtractRequest.handler(reqH.cmdCtx, reqInput))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(reqH.queries).toHaveLength(0);
      expect(reqH.emitted).toHaveLength(0);

      const statusH = createHarness({}, { actor });
      const statusInput: TranscriptExtractStatusInput = { jobId: JOB_ID_LOWER };
      expect(await captureAsyncError(transcriptExtractStatus.handler(statusH.queryCtx, statusInput))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(statusH.queries).toHaveLength(0);
    }
  });
});

describe('transcriptExtractRequest hardening (#10850)', () => {
  it('acquires the canonical advisory lock, checks prior request case-insensitively, and emits/audits lowercase jobId', async () => {
    const h = createHarness({ requestRows: [] }, { actor: { type: 'user', userId: `  ${USER_A}  `, aal: 'aal1' } });
    const out = await transcriptExtractRequest.handler(h.cmdCtx, {
      jobId: JOB_ID_UPPER,
      kind: 'pdf',
      sizeBytes: 512,
      sha256: INPUT_SHA,
    });

    expect(out).toEqual({
      jobId: JOB_ID_LOWER,
      storageKey: transcriptExtractBlobKey(ORG_ID, INPUT_SHA),
    });
    expect(out.storageKey).toBe(tmpKey(ORG_ID, INPUT_SHA));

    expect(h.queries).toHaveLength(2);
    expect(h.queries[0]?.sql).toContain('pg_catalog.pg_advisory_xact_lock');
    expect(h.queries[0]?.parameters).toEqual([`meetings.transcript_extract:${ORG_ID_LOWER}:${JOB_ID_LOWER}`]);

    expect(h.queries[1]?.sql).toContain("(detail ->> 'jobId') = ANY(");
    expect(h.queries[1]?.sql).toContain('LIMIT 1');
    expect(h.queries[1]?.parameters).toEqual([ORG_ID, [JOB_ID_LOWER, JOB_ID_UPPER]]);

    expect(h.emitted).toEqual([
      {
        type: 'meetings.transcript_extract.queued',
        payload: {
          jobId: JOB_ID_LOWER,
          storageKey: tmpKey(ORG_ID, INPUT_SHA),
          kind: 'pdf',
          sizeBytes: 512,
          sha256: INPUT_SHA,
        },
      },
    ]);
    expect(h.audits).toEqual([
      {
        jobId: JOB_ID_LOWER,
        requestedBy: USER_A,
        kind: 'pdf',
        sizeBytes: 512,
        inputSha256: INPUT_SHA,
      },
    ]);
  });

  it('rejects duplicate jobId with 409 CONFLICT without emitting an outbox event or auditing', async () => {
    const h = createHarness({ requestRows: [{ id: '0195f0a0-0000-7000-8000-000000000777' }] });
    const err = await captureAsyncError(
      transcriptExtractRequest.handler(h.cmdCtx, {
        jobId: JOB_ID_UPPER,
        kind: 'docx',
        sizeBytes: 256,
        sha256: INPUT_SHA,
      }),
    );

    expect(err).toMatchObject({ code: 'CONFLICT', status: 409 });
    expect(h.emitted).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.queries).toHaveLength(2);
  });
});

describe('transcriptExtractComplete hardening (#10850)', () => {
  const systemActor: CommandContext['actor'] = { type: 'system', component: 'meetings.transcript_extract' };
  const fixedNow = new Date('2026-12-21T15:00:00.000Z');
  const expectedCutoff = new Date(fixedNow.getTime() - 24 * 60 * 60 * 1000).toISOString();

  it('uses the same case-folded lock key, deterministic clockNow cutoff, and refuses orphan completions with 404', async () => {
    const h = createHarness({ completeRows: [], requestRows: [] }, { actor: systemActor, now: fixedNow });
    const input: TranscriptExtractCompleteInput = {
      jobId: JOB_ID_UPPER,
      ok: true,
      resultSha256: RESULT_SHA,
      chars: 42,
      lineCount: 2,
    };

    const err = await captureAsyncError(transcriptExtractComplete.handler(h.cmdCtx, input));
    expect(err).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
    expect(h.audits).toHaveLength(0);

    expect(h.queries).toHaveLength(3);
    expect(h.queries[0]?.parameters).toEqual([`meetings.transcript_extract:${ORG_ID_LOWER}:${JOB_ID_LOWER}`]);
    expect(h.queries[1]?.sql).not.toContain('pg_catalog.now()');
    expect(h.queries[1]?.parameters).toEqual([ORG_ID, [JOB_ID_LOWER, JOB_ID_UPPER], expectedCutoff]);
    expect(h.queries[2]?.sql).not.toContain('pg_catalog.now()');
    expect(h.queries[2]?.sql).toContain('ORDER BY id ASC');
    expect(h.queries[2]?.parameters).toEqual([ORG_ID, [JOB_ID_LOWER, JOB_ID_UPPER], expectedCutoff]);
  });

  it('returns idempotent ok without auditing when already completed, and records lowercase jobId when request exists', async () => {
    const alreadyDone = createHarness(
      { completeRows: [{ id: '0195f0a0-0000-7000-8000-000000000801' }], requestRows: [] },
      { actor: systemActor, now: fixedNow },
    );
    expect(
      await transcriptExtractComplete.handler(alreadyDone.cmdCtx, {
        jobId: JOB_ID_UPPER,
        ok: false,
        resultSha256: null,
        errorCode: 'TRANSCRIPT_EXTRACT_FAILED',
      }),
    ).toEqual({ ok: true });
    expect(alreadyDone.audits).toHaveLength(0);
    expect(alreadyDone.queries).toHaveLength(2);

    const valid = createHarness(
      { completeRows: [], requestRows: [{ id: '0195f0a0-0000-7000-8000-000000000802' }] },
      { actor: systemActor, now: fixedNow },
    );
    expect(
      await transcriptExtractComplete.handler(valid.cmdCtx, {
        jobId: JOB_ID_UPPER,
        ok: true,
        resultSha256: RESULT_SHA,
        chars: 120,
        lineCount: 4,
        pages: 2,
      }),
    ).toEqual({ ok: true });
    expect(valid.audits).toEqual([
      {
        jobId: JOB_ID_LOWER,
        ok: true,
        resultSha256: RESULT_SHA,
        chars: 120,
        lineCount: 4,
        pages: 2,
      },
    ]);
  });
});

describe('transcriptExtractStatus hardening (#10850)', () => {
  const fixedNow = new Date('2026-12-21T16:30:00.000Z');
  const expectedCutoff = new Date(fixedNow.getTime() - 24 * 60 * 60 * 1000).toISOString();

  it('runs sequential earliest-request and latest-complete LIMIT 1 queries with clockNow and normalizes result_sha256', async () => {
    const h = createHarness(
      {
        requestRows: [{ requested_by: `  ${USER_A.toUpperCase()}  ` }],
        completeRows: [{ complete_ok: 'true', result_sha256: `  ${RESULT_SHA.toUpperCase()}\n`, error_code: null }],
      },
      { actor: { type: 'user', userId: USER_A, aal: 'aal1' }, now: fixedNow },
    );

    const status = await transcriptExtractStatus.handler(h.queryCtx, { jobId: JOB_ID_UPPER });
    expect(status).toEqual({
      jobId: JOB_ID_LOWER,
      status: 'ready',
      resultSha256: RESULT_SHA,
      resultKey: tmpKey(ORG_ID, RESULT_SHA),
      errorCode: null,
    });
    expect(status.resultKey).toBe(transcriptExtractBlobKey(ORG_ID, RESULT_SHA));

    expect(h.queries).toHaveLength(2);
    expect(h.queries[0]?.sql).toContain('ORDER BY id ASC');
    expect(h.queries[0]?.sql).toContain('LIMIT 1');
    expect(h.queries[0]?.sql).not.toContain('LIMIT 10');
    expect(h.queries[0]?.sql).not.toContain('pg_catalog.now()');
    expect(h.queries[0]?.parameters).toEqual([ORG_ID, [JOB_ID_LOWER, JOB_ID_UPPER], expectedCutoff]);

    expect(h.queries[1]?.sql).toContain('ORDER BY id DESC');
    expect(h.queries[1]?.sql).toContain('LIMIT 1');
    expect(h.queries[1]?.sql).not.toContain('pg_catalog.now()');
    expect(h.queries[1]?.parameters).toEqual([ORG_ID, [JOB_ID_LOWER, JOB_ID_UPPER], expectedCutoff]);
  });

  it('short-circuits with 404 before querying complete when request is missing, blank, or owned by another member', async () => {
    for (const rows of [[], [{ requested_by: null }], [{ requested_by: '   ' }], [{ requested_by: USER_B }]]) {
      const h = createHarness(
        {
          requestRows: rows,
          completeRows: [{ complete_ok: 'true', result_sha256: RESULT_SHA, error_code: null }],
        },
        { actor: { type: 'user', userId: USER_A, aal: 'aal1' }, now: fixedNow },
      );
      const err = await captureAsyncError(transcriptExtractStatus.handler(h.queryCtx, { jobId: JOB_ID_LOWER }));
      expect(err).toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
      expect(h.queries).toHaveLength(1);
    }
  });

  it('fails closed when result_sha256 is malformed and clamps unknown error codes to TRANSCRIPT_EXTRACT_FAILED', async () => {
    const badSha = createHarness(
      {
        requestRows: [{ requested_by: USER_A }],
        completeRows: [{ complete_ok: 'true', result_sha256: 'not-a-valid-sha256', error_code: null }],
      },
      { now: fixedNow },
    );
    expect(await transcriptExtractStatus.handler(badSha.queryCtx, { jobId: JOB_ID_LOWER })).toEqual({
      jobId: JOB_ID_LOWER,
      status: 'failed',
      resultSha256: null,
      resultKey: null,
      errorCode: 'TRANSCRIPT_EXTRACT_FAILED',
    });

    const unknownErr = createHarness(
      {
        requestRows: [{ requested_by: USER_A }],
        completeRows: [{ complete_ok: 'false', result_sha256: null, error_code: 'UNREGISTERED_CODE' }],
      },
      { now: fixedNow },
    );
    expect(await transcriptExtractStatus.handler(unknownErr.queryCtx, { jobId: JOB_ID_LOWER })).toEqual({
      jobId: JOB_ID_LOWER,
      status: 'failed',
      resultSha256: null,
      resultKey: null,
      errorCode: 'TRANSCRIPT_EXTRACT_FAILED',
    });

    const knownErr = createHarness(
      {
        requestRows: [{ requested_by: USER_A }],
        completeRows: [{ complete_ok: 'false', result_sha256: null, error_code: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD' }],
      },
      { now: fixedNow },
    );
    expect(await transcriptExtractStatus.handler(knownErr.queryCtx, { jobId: JOB_ID_LOWER })).toEqual({
      jobId: JOB_ID_LOWER,
      status: 'failed',
      resultSha256: null,
      resultKey: null,
      errorCode: 'TRANSCRIPT_EXTRACT_PDF_PASSWORD',
    });
  });
});
