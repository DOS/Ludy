// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for sign.vy_ops.dispatch review follow-ups (#14029):
// - Every SQL query across all 3 packs uses an explicit IN allowlist matching isConfidentialEnvelopeRow
//   (no denylist NOT IN), excluding hr_contract, meeting_minutes, and unknown future source kinds.
// - installments.truncated flips true when totalsMap exceeds 8 distinct currencies before slicing to 8.
import {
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
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import {
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
  SIGN_SOURCE_KINDS,
  vietnamToday,
  type SignVyOpsDispatchResult,
} from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { addDaysIso } from '../src/obligations.ts';
import { signVyOpsDispatch } from '../src/vy-ops-dispatch.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000010';
const OWNER_ID = '01900000-0000-7000-8000-000000000011';

const EXPECTED_ALLOWED_SOURCE_KINDS = [
  ...SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  'external_archived',
] as const;

function createFakeTrx(
  onQuery: (compiled: CompiledQuery) => QueryResult<Record<string, unknown>>,
): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return onQuery(compiled) as QueryResult<R>;
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => conn,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (inst) => new PostgresIntrospector(inst),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries };
}

function makeOwnerCommandCtx(trx: Transaction<Database>): CommandContext {
  return {
    trx,
    orgId: ORG_ID,
    actor: { type: 'user', userId: OWNER_ID, aal: 'aal1', sessionId: 'sess-owner' },
    role: 'owner',
    commandId: '01900000-0000-7000-8000-000000000900',
    proposalId: null,
    now: new Date('2026-12-30T03:00:00.000Z'),
    build: 'test',
    query: async () => ({ status: 'not_installed', module: 'sign' }),
    reviserOf: () => null,
    agent: null,
    memberVy: null,
    installed: () => true,
    appEnabled: async () => true,
    command: () => null,
    open: async () => '',
    openMany: async (items: readonly unknown[]) => items.map(() => ''),
    emit: async () => '01900000-0000-7000-8000-000000000901',
    activity: async () => {},
    audit: () => {},
    permissionEntity: () => {},
    seal: async () => '',
    run: async () => ({}),
    tryRun: async () => ({ status: 'ok', result: {} }),
    defer: () => {},
  } as unknown as CommandContext;
}

function assertExplicitSourceKindAllowlist(queries: CompiledQuery[], expectedCount: number): void {
  const sourceKindQueries = queries.filter((q) => q.sql.includes('"e"."source_kind"'));
  expect(sourceKindQueries).toHaveLength(expectedCount);

  for (const q of sourceKindQueries) {
    expect(q.sql.toLowerCase()).not.toContain('not in');
    const match = /"e"\."source_kind"\s+in\s*\(([^)]+)\)/i.exec(q.sql);
    expect(match).not.toBeNull();
    const placeholderIndices = [...match![1]!.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]) - 1);
    expect(placeholderIndices).toHaveLength(EXPECTED_ALLOWED_SOURCE_KINDS.length);
    const boundKinds = placeholderIndices.map((idx) => q.parameters[idx]).sort();
    expect(boundKinds).toEqual([...EXPECTED_ALLOWED_SOURCE_KINDS].sort());
    for (const kind of SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS) {
      expect(q.parameters).not.toContain(kind);
    }
  }
}

describe('sign.vy_ops.dispatch review follow-ups (#14029)', () => {
  it('uses an explicit non-confidential IN allowlist matching SIGN_SOURCE_KINDS on all pack queries', async () => {
    const allowedSet = new Set<string>(EXPECTED_ALLOWED_SOURCE_KINDS);
    const confidentialSet = new Set<string>(SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS);
    for (const kind of SIGN_SOURCE_KINDS) {
      expect(allowedSet.has(kind) !== confidentialSet.has(kind)).toBe(true);
    }

    const expectedQueriesByPack: ReadonlyArray<
      readonly [
        'renewal_and_expiry_pack' | 'post_seal_handoff_pack' | 'stuck_signers_and_installments_pack',
        number,
      ]
    > = [
      ['renewal_and_expiry_pack', 2],
      ['post_seal_handoff_pack', 2],
      ['stuck_signers_and_installments_pack', 4],
    ];

    for (const [kind, expectedCount] of expectedQueriesByPack) {
      const { trx, queries } = createFakeTrx((compiled) => {
        if (compiled.sql.includes('ctx_le_scope')) {
          return { rows: [{ whole_org: true }] };
        }
        if (compiled.sql.includes('count(*)')) {
          return { rows: [{ cnt: '0' }] };
        }
        return { rows: [] };
      });

      await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind,
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'vi',
        taintedAiInput: false,
      });

      assertExplicitSourceKindAllowlist(queries, expectedCount);
    }
  });

  it('sets installments.truncated = true when more than 8 currencies exist and excludes unknown source kinds', async () => {
    const currencies = ['VND', 'USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'SGD', 'CHF'];
    const makeRows = (list: readonly string[]) => [
      ...list.map((currency) => ({
        amount: '100',
        currency,
        due_date: '2020-01-01',
        auto_remind_enabled: false,
        source_kind: 'standalone',
        retained_org_visible: true,
      })),
      // Defense-in-depth check: unknown future source kind must be ignored in JS too.
      {
        amount: '999999',
        currency: 'ZZZ',
        due_date: '2020-01-01',
        auto_remind_enabled: false,
        source_kind: 'unknown_future_kind',
        retained_org_visible: true,
      },
      // Defense-in-depth check: private retained row must be ignored in JS too.
      {
        amount: '888888',
        currency: 'YYY',
        due_date: '2020-01-01',
        auto_remind_enabled: false,
        source_kind: 'standalone',
        retained_org_visible: false,
      },
    ];

    const runWithCurrencies = async (list: readonly string[]): Promise<SignVyOpsDispatchResult> => {
      const { trx } = createFakeTrx((compiled) => {
        if (compiled.sql.includes('ctx_le_scope')) {
          return { rows: [{ whole_org: true }] };
        }
        if (compiled.sql.includes('envelope_installment')) {
          return { rows: makeRows(list) };
        }
        if (compiled.sql.includes('count(*)')) {
          return { rows: [{ cnt: '0' }] };
        }
        return { rows: [] };
      });
      return await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'stuck_signers_and_installments_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });
    };

    const overflow = await runWithCurrencies(currencies);
    expect(overflow.pack.kind).toBe('stuck_signers_and_installments_pack');
    if (overflow.pack.kind === 'stuck_signers_and_installments_pack') {
      expect(overflow.pack.installments.overdueCount).toBe(9);
      expect(overflow.pack.installments.truncated).toBe(true);
      expect(overflow.pack.installments.totalsByCurrency).toHaveLength(8);
      expect(overflow.pack.installments.totalsByCurrency.map((row) => row.currency)).toEqual([
        'AUD',
        'CAD',
        'CHF',
        'EUR',
        'GBP',
        'JPY',
        'SGD',
        'USD',
      ]);
      expect(
        overflow.pack.installments.totalsByCurrency.some(
          (row) => row.currency === 'ZZZ' || row.currency === 'YYY',
        ),
      ).toBe(false);
    }

    const exactEight = await runWithCurrencies(currencies.slice(0, 8));
    expect(exactEight.pack.kind).toBe('stuck_signers_and_installments_pack');
    if (exactEight.pack.kind === 'stuck_signers_and_installments_pack') {
      expect(exactEight.pack.installments.overdueCount).toBe(8);
      expect(exactEight.pack.installments.truncated).toBe(false);
      expect(exactEight.pack.installments.totalsByCurrency).toHaveLength(8);
    }
  });

  it('uses requested horizonDays and dueInHorizonCount in installment tasks and summaries (#14077)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T03:00:00.000Z'));
    try {
      const today = vietnamToday(new Date());
      const dueIn20d = addDaysIso(today, 20);
      const dueIn5d = addDaysIso(today, 5);

      const runWithDueDate = async (
        horizonDays: number,
        dueDate: string,
      ): Promise<SignVyOpsDispatchResult> => {
        const { trx } = createFakeTrx((compiled) => {
          if (compiled.sql.includes('ctx_le_scope')) {
            return { rows: [{ whole_org: true }] };
          }
          if (compiled.sql.includes('envelope_installment')) {
            return {
              rows: [
                {
                  amount: '5000000',
                  currency: 'VND',
                  due_date: dueDate,
                  auto_remind_enabled: true,
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
              ],
            };
          }
          if (compiled.sql.includes('count(*)')) {
            return { rows: [{ cnt: '0' }] };
          }
          return { rows: [] };
        });
        return await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
          kind: 'stuck_signers_and_installments_pack',
          windowDays: 30,
          horizonDays,
          stageTasks: false,
          language: 'vi',
          taintedAiInput: false,
        });
      };

      const horizon90 = await runWithDueDate(90, dueIn20d);
      expect(horizon90.pack.kind).toBe('stuck_signers_and_installments_pack');
      if (horizon90.pack.kind === 'stuck_signers_and_installments_pack') {
        expect(horizon90.pack.horizonDays).toBe(90);
        expect(horizon90.pack.installments.overdueCount).toBe(0);
        expect(horizon90.pack.installments.dueSoon7dCount).toBe(0);
        expect(horizon90.pack.installments.dueInHorizonCount).toBe(1);
      }
      const task90 = horizon90.draftTasks.find((t) => t.key === 'sign.installments_review');
      expect(task90).toMatchObject({
        key: 'sign.installments_review',
        count: 1,
        priority: 'medium',
      });
      expect(task90?.titleVi).toContain('1 trong 90 ngày');
      expect(task90?.titleEn).toContain('1 due in 90d');
      expect(horizon90.summaryVi).toContain('1 đợt sắp đến hạn (90 ngày; 0 trong 7 ngày)');
      expect(horizon90.summaryEn).toContain('1 due in 90d (0 within 7d)');

      // horizonDays = 7 omits the redundant duplicate 7-day parenthetical.
      const horizon7 = await runWithDueDate(7, dueIn5d);
      expect(horizon7.draftTasks.find((t) => t.key === 'sign.installments_review')).toMatchObject({
        count: 1,
      });
      expect(horizon7.summaryVi).toContain('1 đợt sắp đến hạn (7 ngày).');
      expect(horizon7.summaryEn).toContain('1 due in 7d.');

      // horizonDays = 3 excludes an installment due in 5 days from task drafting while still reporting 7-day count.
      const horizon3 = await runWithDueDate(3, dueIn5d);
      expect(horizon3.draftTasks.find((t) => t.key === 'sign.installments_review')).toBeUndefined();
      expect(horizon3.summaryVi).toContain('0 đợt sắp đến hạn (3 ngày; 1 trong 7 ngày)');
      expect(horizon3.summaryEn).toContain('0 due in 3d (1 within 7d)');
    } finally {
      vi.useRealTimers();
    }
  });
});
