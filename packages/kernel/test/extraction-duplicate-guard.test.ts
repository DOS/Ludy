// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel.extraction.record's duplicate guard (#2137, #2427): forces withHistory: false when
// re-querying finance.extraction.lookup under the advisory lock while still flagging duplicates.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult, type Transaction } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { CommandContext, Lookup } from '@ludy/kernel-runtime';
import { DUPLICATE_LOOKUP_QUERY, recordExtraction } from '../src/extraction.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const FILE_ID = '00000000-0000-4000-8000-000000000003';
const COMMAND_ID = '00000000-0000-4000-8000-000000000004';
const EXTRACTION_ID = '00000000-0000-4000-8000-000000000005';
const NEW_PROPOSAL_ID = '00000000-0000-4000-8000-000000000006';
const DUP_PROPOSAL_ID = '00000000-0000-4000-8000-000000000007';
const EVENT_ID = '00000000-0000-4000-8000-000000000008';

function createCapturingTrx(): {
  trx: Transaction<Database>;
  queries: CompiledQuery[];
  proposalInserts: CompiledQuery[];
} {
  const queries: CompiledQuery[] = [];
  const proposalInserts: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const text = compiled.sql;
      if (text.includes('from "ludy_kernel"."file"')) {
        return {
          rows: [
            {
              id: FILE_ID,
              filename: 'hd.pdf',
              created_by: USER_ID,
              content_type: 'application/pdf',
              upload_entity_id: null,
              original_deleted_at: null,
            },
          ] as R[],
        };
      }
      if (text.includes('from ludy_kernel.tenant_member')) {
        return { rows: [{ entity: null }] as R[] };
      }
      if (text.includes('insert into "ludy_kernel"."extraction"')) {
        return { rows: [{ id: EXTRACTION_ID, version: 1, requested_by: null }] as R[] };
      }
      if (text.includes('insert into "ludy_kernel"."proposal"')) {
        proposalInserts.push(compiled);
        return { rows: [{ id: NEW_PROPOSAL_ID }] as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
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
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries, proposalInserts };
}

function createFakeCtx(lookupAnswer: Record<string, unknown>): {
  ctx: CommandContext;
  asked: Array<{ name: string; input: unknown }>;
  audits: Array<Record<string, unknown>>;
  queries: CompiledQuery[];
  proposalInserts: CompiledQuery[];
} {
  const asked: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  const { trx, queries, proposalInserts } = createCapturingTrx();
  const ctx: CommandContext = {
    trx,
    orgId: ORG_ID,
    actor: { type: 'system', component: 'finance.extract' },
    role: null,
    commandId: COMMAND_ID,
    proposalId: null,
    now: new Date('2026-11-29T00:00:00.000Z'),
    build: 'test',
    agent: null,
    memberVy: null,
    installed: () => true,
    appEnabled: async () => true,
    command: () => null,
    reviserOf: () => null,
    open: async () => {
      throw new Error('unexpected open');
    },
    openMany: async () => {
      throw new Error('unexpected openMany');
    },
    audit: (detail) => {
      audits.push(detail);
    },
    emit: async () => EVENT_ID,
    activity: async () => undefined,
    permissionEntity: () => undefined,
    seal: async () => {
      throw new Error('unexpected seal');
    },
    resealSubject: async () => {
      throw new Error('unexpected resealSubject');
    },
    subjectHash: (async () => {
      throw new Error('unexpected subjectHash');
    }) as CommandContext['subjectHash'],
    keyedHash: () => {
      throw new Error('unexpected keyedHash');
    },
    keyedHashKeyId: () => {
      throw new Error('unexpected keyedHashKeyId');
    },
    run: async () => {
      throw new Error('unexpected nested run');
    },
    tryRun: async () => {
      throw new Error('unexpected nested tryRun');
    },
    query: async <O>(name: string, input: unknown): Promise<Lookup<O>> => {
      asked.push({ name, input });
      return { status: 'ok', value: lookupAnswer as O };
    },
    numbering: {} as CommandContext['numbering'],
  };
  return { ctx, asked, audits, queries, proposalInserts };
}

describe('kernel.extraction.record duplicate guard (#2427)', () => {
  const baseLookup = {
    sellerTaxCode: '0101234564',
    sellerName: 'CÔNG TY TNHH DỊCH VỤ MẪU',
    series: 'C26TAB',
    number: '1234',
  };
  const check = { id: 'duplicate', status: 'fail' as const, code: 'duplicate.found', message: 'Hóa đơn này đã có trong Inbox hoặc đã ghi sổ' };

  it('forces withHistory: false when querying finance.extraction.lookup and still flags duplicates', async () => {
    const { ctx, asked, audits, queries, proposalInserts } = createFakeCtx({
      duplicateDocumentId: null,
      duplicateProposalId: DUP_PROPOSAL_ID,
    });
    const input = recordExtraction.input.parse({
      fileId: FILE_ID,
      method: 'pdf_text_ai',
      status: 'done',
      result: { number: '1234' },
      checks: [{ id: 'total', status: 'pass', message: 'Tổng tiền khớp' }],
      error: null,
      proposal: {
        kind: 'finance.purchase',
        command: 'finance.purchase.record',
        title: 'Hóa đơn mẫu',
        payload: { checks: [{ id: 'total', status: 'pass', message: 'Tổng tiền khớp' }] },
        duplicateOf: null,
        duplicateGuard: {
          key: 'guard-key',
          lookup: { ...baseLookup, withHistory: true },
          check,
        },
      },
    });

    const result = await recordExtraction.handler(ctx, input);

    expect(result).toEqual({ extractionId: EXTRACTION_ID, proposalId: NEW_PROPOSAL_ID, duplicate: false });
    expect(queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(asked).toEqual([
      {
        name: DUPLICATE_LOOKUP_QUERY,
        input: { ...baseLookup, fileId: FILE_ID, withHistory: false },
      },
    ]);
    expect(audits).toContainEqual({ duplicate_guard: 'found', duplicate_of: DUP_PROPOSAL_ID });
    expect(proposalInserts).toHaveLength(1);
    expect(proposalInserts[0]?.parameters).toContain(DUP_PROPOSAL_ID);
    expect(proposalInserts[0]?.parameters.some((p) => typeof p === 'string' && p.includes('duplicate.found'))).toBe(true);
  });

  it('passes withHistory: false even when guard.lookup omits it and leaves clean drafts unflagged', async () => {
    const { ctx, asked, audits, proposalInserts } = createFakeCtx({
      duplicateDocumentId: null,
      duplicateProposalId: null,
    });
    const input = recordExtraction.input.parse({
      fileId: FILE_ID,
      method: 'pdf_text_ai',
      status: 'done',
      result: { number: '1234' },
      checks: [{ id: 'total', status: 'pass', message: 'Tổng tiền khớp' }],
      error: null,
      proposal: {
        kind: 'finance.purchase',
        command: 'finance.purchase.record',
        title: 'Hóa đơn mẫu',
        payload: { checks: [{ id: 'total', status: 'pass', message: 'Tổng tiền khớp' }] },
        duplicateOf: null,
        duplicateGuard: {
          key: 'guard-key',
          lookup: baseLookup,
          check,
        },
      },
    });

    await recordExtraction.handler(ctx, input);

    expect(asked).toEqual([
      {
        name: DUPLICATE_LOOKUP_QUERY,
        input: { ...baseLookup, fileId: FILE_ID, withHistory: false },
      },
    ]);
    expect(audits).not.toContainEqual(expect.objectContaining({ duplicate_guard: 'found' }));
    expect(proposalInserts).toHaveLength(1);
    expect(proposalInserts[0]?.parameters.some((p) => typeof p === 'string' && p.includes('duplicate.found'))).toBe(false);
  });
});
