// SPDX-License-Identifier: AGPL-3.0-only
// Glossary hardening (#10879): defense-in-depth MCP/non-user actor rejection across all 5 handlers and SQL LIMIT
// bounding on glossaryForMeeting. Advisory lock ordering, clockNow(ctx), timestamp hydration, and Unicode hygiene
// are covered in modules/meetings/test/capture-glossary-hardening.test.ts and apps/kernel/test/meetings-glossary.db.test.ts.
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
import { GLOSSARY_TERMS_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { glossaryAdd, glossaryForMeeting, glossaryList, glossaryRemove, glossaryUpdate } from '../src/glossary.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000ab';
const USER_ID = '00000000-0000-7000-8000-0000000000cd';
const MEETING_ID = '00000000-0000-7000-8000-0000000000ef';
const TERM_ID = '00000000-0000-7000-8000-0000000001ab';
const GRANT_ID = '00000000-0000-7000-8000-0000000002ab';
const AGENT_ID = '00000000-0000-7000-8000-0000000003ab';
const RUN_ID = '00000000-0000-7000-8000-0000000004ab';

function makeKysely(conn: DatabaseConnection): Kysely<Database> {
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
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

async function catchDomainError(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('glossary actor gate (#10879)', () => {
  const rejectedActors = [
    [
      'company MCP actor',
      {
        type: 'user' as const,
        userId: USER_ID,
        aal: 'aal1' as const,
        mcp: { grantId: GRANT_ID, clientId: 'mcp-client', clientName: 'MCP Test', scopes: ['ludy.read'], kind: 'company' as const },
      },
    ],
    [
      'member MCP actor',
      {
        type: 'user' as const,
        userId: USER_ID,
        aal: 'aal1' as const,
        mcp: { grantId: GRANT_ID, clientId: 'mcp-client', clientName: 'MCP Test', scopes: ['ludy.member.read'], kind: 'member' as const },
      },
    ],
    ['agent actor', { type: 'agent' as const, agentId: AGENT_ID, runId: RUN_ID }],
    ['system actor', { type: 'system' as const, component: 'worker' }],
    ['blank userId actor', { type: 'user' as const, userId: '   ', aal: 'aal1' as const }],
  ] as const;

  const handlers = [
    ['add', glossaryAdd, { term: 'Ludy' }],
    ['update', glossaryUpdate, { termId: TERM_ID, term: 'Ludy' }],
    ['remove', glossaryRemove, { termId: TERM_ID }],
    ['list', glossaryList, {}],
    ['for_meeting', glossaryForMeeting, { meetingId: MEETING_ID }],
  ] as const;

  for (const [handlerName, def, input] of handlers) {
    for (const [actorLabel, actor] of rejectedActors) {
      it(`${handlerName} refuses ${actorLabel} with 403 FORBIDDEN before touching trx`, async () => {
        const queries: CompiledQuery[] = [];
        const db = makeKysely({
          executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
            queries.push(compiled);
            return { rows: [] as R[] };
          },
          streamQuery: (() => {
            throw new Error('streamQuery not implemented');
          }) as DatabaseConnection['streamQuery'],
        });
        const ctx = {
          orgId: ORG_ID,
          actor,
          role: 'owner' as const,
          now: new Date('2026-12-01T00:00:00.000Z'),
          trx: db as unknown as Transaction<Database>,
          audit: () => undefined,
        };
        const fn = (def as unknown as { handler: (c: CommandContext | QueryContext, i: unknown) => Promise<unknown> }).handler;
        const err = await catchDomainError(fn(ctx as unknown as CommandContext, input));
        expect(err.code).toBe('FORBIDDEN');
        expect(err.status).toBe(403);
        expect(queries).toHaveLength(0);
      });
    }
  }
});

describe('glossaryForMeeting SQL LIMIT bound (#10879)', () => {
  it('bounds ludy_meetings.glossary_for_recorder with LIMIT GLOSSARY_TERMS_MAX and keeps queries sequential', async () => {
    const queries: CompiledQuery[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const db = makeKysely({
      executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        queries.push(compiled);
        try {
          await Promise.resolve();
          const lower = compiled.sql.toLowerCase();
          if (lower.includes('from "ludy_meetings"."meeting"')) {
            return { rows: [{ id: MEETING_ID, recorder_user_id: USER_ID, text_day: '2026-12-15' }] as R[] };
          }
          if (lower.includes('ludy_meetings.glossary_for_recorder(')) {
            return { rows: [{ term: 'Ludy' }, { term: '\u200b' }, { term: 'MISA AMIS' }] as R[] };
          }
          return { rows: [] as R[] };
        } finally {
          inFlight -= 1;
        }
      },
      streamQuery: (() => {
        throw new Error('streamQuery not implemented');
      }) as DatabaseConnection['streamQuery'],
    });

    const ctx = {
      orgId: ORG_ID,
      actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
      role: 'member' as const,
      now: new Date('2026-12-01T00:00:00.000Z'),
      trx: db as unknown as Transaction<Database>,
    } as unknown as QueryContext;

    const result = await glossaryForMeeting.handler(ctx, { meetingId: MEETING_ID });
    expect(result).toEqual({ meetingId: MEETING_ID, terms: ['Ludy', 'MISA AMIS'] });
    expect(maxInFlight).toBe(1);

    const recorderQuery = queries.find((q) => q.sql.toLowerCase().includes('ludy_meetings.glossary_for_recorder('));
    expect(recorderQuery).toBeDefined();
    expect(recorderQuery?.sql.toLowerCase()).toContain('limit $2');
    expect(recorderQuery?.parameters).toEqual([MEETING_ID, GLOSSARY_TERMS_MAX]);
  });
});
