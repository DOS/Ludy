// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests of `wholeOrgEntity` and `companyGrantOnly` (#3928 F2): pins the partial-scope refusal when a grant cannot see every entity even while the org has only one legal entity.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult, type Transaction } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { SIGNAL_PARTIAL_VIEW_CODE } from '@ludy/kernel-contract';
import { DomainError, type Actor, type QueryContext, type UserActor } from '@ludy/kernel-runtime';
import { companyGrantOnly, wholeOrgEntity } from '../src/mcp-whole-org.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const GRANT_ID = '00000000-0000-4000-8000-000000000003';
const ENTITY_ID = '00000000-0000-4000-8000-000000000004';

function createWholeOrgTrx(opts: { scopeRows: Array<{ whole: boolean }>; entityCount: string }): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const text = compiled.sql;
      if (text.includes('ctx_le_scope')) {
        return { rows: opts.scopeRows as R[] };
      }
      if (text.includes('count(*)') && text.includes('legal_entity')) {
        return { rows: [{ n: opts.entityCount }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."legal_entity"')) {
        return { rows: [{ id: ENTITY_ID, is_default: true }] as R[] };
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
  return { trx: db as unknown as Transaction<Database>, queries };
}

const mcpActor = (kind?: 'company' | 'member'): UserActor => ({
  type: 'user',
  userId: USER_ID,
  aal: 'aal1',
  mcp: {
    grantId: GRANT_ID,
    clientId: 'client-1',
    clientName: 'Test client',
    scopes: ['ludy.read'],
    ...(kind ? { kind } : {}),
  },
});

const ctxOf = (trx: Transaction<Database>, actor: Actor): QueryContext =>
  ({ trx, orgId: ORG_ID, actor }) as unknown as QueryContext;

describe('wholeOrgEntity (#3928 F2)', () => {
  it('refuses a partial-scope grant with SIGNAL_PARTIAL_VIEW even when the org has only one legal entity', async () => {
    for (const scopeRows of [[{ whole: false }], []] as Array<Array<{ whole: boolean }>>) {
      const { trx, queries } = createWholeOrgTrx({ scopeRows, entityCount: '1' });
      const error = await wholeOrgEntity(ctxOf(trx, mcpActor('company'))).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
      // Stops right after the ctx_le_scope() check: never counts legal_entity or resolves the entity.
      expect(queries).toHaveLength(1);
      expect(queries[0]?.sql).toContain('ctx_le_scope');
    }
  });

  it('refuses a whole-org grant when the org has more than one legal entity', async () => {
    const { trx, queries } = createWholeOrgTrx({ scopeRows: [{ whole: true }], entityCount: '2' });
    const error = await wholeOrgEntity(ctxOf(trx, mcpActor('company'))).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql).toContain('count(*)');
  });

  it('returns the single legal entity when the grant sees the whole org and only one entity exists', async () => {
    const { trx, queries } = createWholeOrgTrx({ scopeRows: [{ whole: true }], entityCount: '1' });
    await expect(wholeOrgEntity(ctxOf(trx, mcpActor('company')))).resolves.toBe(ENTITY_ID);
    expect(queries).toHaveLength(3);
  });

  it('refuses a non-MCP session before executing any SQL', async () => {
    const actors: Actor[] = [
      { type: 'user', userId: USER_ID, aal: 'aal1' },
      { type: 'system', component: 'test' },
    ];
    for (const actor of actors) {
      const { trx, queries } = createWholeOrgTrx({ scopeRows: [{ whole: true }], entityCount: '1' });
      const error = await wholeOrgEntity(ctxOf(trx, actor)).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(queries).toHaveLength(0);
    }
  });
});

describe('companyGrantOnly', () => {
  it('refuses a non-MCP caller and a member-bound grant, and allows a company grant', () => {
    const { trx } = createWholeOrgTrx({ scopeRows: [{ whole: true }], entityCount: '1' });
    expect(() => companyGrantOnly(ctxOf(trx, { type: 'user', userId: USER_ID, aal: 'aal1' }))).toThrow(DomainError);
    let memberError: unknown = null;
    try {
      companyGrantOnly(ctxOf(trx, mcpActor('member')));
    } catch (e) {
      memberError = e;
    }
    expect(memberError).toBeInstanceOf(DomainError);
    expect(memberError).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'mcp_company_grant_only' } });
    expect(() => companyGrantOnly(ctxOf(trx, mcpActor('company')))).not.toThrow();
    expect(() => companyGrantOnly(ctxOf(trx, mcpActor()))).not.toThrow();
  });
});
