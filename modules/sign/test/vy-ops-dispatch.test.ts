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
  const sourceKindQueries = queries.filter((q) => /(?:"e"\.)?"source_kind"/.test(q.sql));
  expect(sourceKindQueries).toHaveLength(expectedCount);

  for (const q of sourceKindQueries) {
    expect(q.sql.toLowerCase()).not.toContain('not in');
    const match = /(?:"e"\.)?"source_kind"\s+in\s*\(([^)]+)\)/i.exec(q.sql);
    expect(match).not.toBeNull();
    const placeholderIndices = [...match![1]!.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]) - 1);
    expect(placeholderIndices).toHaveLength(EXPECTED_ALLOWED_SOURCE_KINDS.length);
    const boundKinds = placeholderIndices.map((idx) => q.parameters[idx]).sort();
    expect(boundKinds).toEqual([...EXPECTED_ALLOWED_SOURCE_KINDS].sort());
    for (const kind of SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS) {
      expect(q.parameters).not.toContain(kind);
    }
    expect(q.sql.toLowerCase()).toContain('retained_org_visible is distinct from false');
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
        | 'renewal_and_expiry_pack'
        | 'post_seal_handoff_pack'
        | 'stuck_signers_and_installments_pack'
        | 'obligations_and_milestones_pack'
        | 'bulk_velocity_and_deposit_health_pack'
        | 'dossier_readiness_and_playbook_pack'
        | 'approvals_redlines_and_kyc_pack'
        | 'ca_webhooks_and_turnaround_health_pack'
        | 'vault_seal_and_scheduled_send_health_pack',
        number,
      ]
    > = [
      ['renewal_and_expiry_pack', 2],
      ['post_seal_handoff_pack', 2],
      ['stuck_signers_and_installments_pack', 4],
      ['obligations_and_milestones_pack', 2],
      ['bulk_velocity_and_deposit_health_pack', 3],
      ['dossier_readiness_and_playbook_pack', 1],
      ['approvals_redlines_and_kyc_pack', 5],
      ['ca_webhooks_and_turnaround_health_pack', 4],
      ['vault_seal_and_scheduled_send_health_pack', 7],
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

  it('aggregates obligations_and_milestones_pack accurately, flags >8 currencies, avoids double-counting, and excludes confidential rows in JS (#14167)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T03:00:00.000Z'));
    try {
      const today = vietnamToday(new Date());
      const currencies = ['VND', 'USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'SGD', 'CHF'];
      const makeProposedRows = (list: readonly string[]) => [
        ...list.map((currency) => ({
          proposal_json: {
            counterpartyName: 'SECRET-COUNTERPARTY',
            contractValue: '100.50',
            currency,
            citations: [{ field: 'contractValue', pageNumber: 1, quoteExcerpt: 'SECRET-CLAUSE-TEXT' }],
            obligations: [
              { id: 'p1', title: 'SECRET-PROPOSED-ITEM', dueDate: addDaysIso(today, 5), pageNumber: 1, quoteExcerpt: 'SECRET-QUOTE' },
            ],
          },
          contract_value: null,
          currency: 'VND',
          obligations_json: [],
          source_kind: 'standalone',
          retained_org_visible: true,
        })),
        // Defense-in-depth: confidential/unknown/private rows must be excluded in JS too.
        {
          proposal_json: {
            counterpartyName: 'HR-SECRET-PARTY',
            contractValue: '999999',
            currency: 'ZZZ',
            obligations: [{ id: 'h1', title: 'HR-SECRET', pageNumber: 1, quoteExcerpt: 'HR-QUOTE' }],
          },
          contract_value: '999999',
          currency: 'ZZZ',
          obligations_json: [],
          source_kind: 'hr_contract',
          retained_org_visible: true,
        },
        {
          proposal_json: {
            counterpartyName: 'MIN-SECRET-PARTY',
            contractValue: '888888',
            currency: 'YYY',
            obligations: [{ id: 'm1', title: 'MIN-SECRET', pageNumber: 1, quoteExcerpt: 'MIN-QUOTE' }],
          },
          contract_value: '888888',
          currency: 'YYY',
          obligations_json: [],
          source_kind: 'meeting_minutes',
          retained_org_visible: false,
        },
        {
          proposal_json: {
            counterpartyName: 'UNK-PARTY',
            contractValue: '777777',
            currency: 'XXX',
            obligations: [],
          },
          contract_value: '777777',
          currency: 'XXX',
          obligations_json: [],
          source_kind: 'unknown_future_kind',
          retained_org_visible: true,
        },
      ];

      const milestoneRows = [
        // One envelope with 2 due/overdue milestones + 1 completed + 1 undated + 1 far-future:
        // contract_value MUST be added only once!
        {
          obligations_json: [
            { id: 'o1', title: 'SECRET-OVERDUE', dueDate: addDaysIso(today, -3), status: 'pending' },
            { id: 'o2', title: 'SECRET-D5', dueDate: addDaysIso(today, 5), status: 'pending' },
            { id: 'o3', title: 'SECRET-D12', dueDate: addDaysIso(today, 12), status: 'pending' },
            { id: 'o4', title: 'SECRET-D25', dueDate: addDaysIso(today, 25), status: 'pending' },
            { id: 'o5', title: 'SECRET-D60', dueDate: addDaysIso(today, 60), status: 'pending' },
            { id: 'o6', title: 'SECRET-D120', dueDate: addDaysIso(today, 120), status: 'pending' },
            { id: 'o7', title: 'SECRET-UNDATED', dueDate: null, status: 'pending' },
            { id: 'o8', title: 'SECRET-DONE', dueDate: addDaysIso(today, -1), status: 'completed' },
          ],
          contract_value: '250.25',
          currency: 'USD',
          source_kind: 'crm_quote',
          retained_org_visible: true,
        },
        // Private retained row must be ignored in JS too.
        {
          obligations_json: [
            { id: 'p-priv', title: 'PRIV-MILESTONE', dueDate: addDaysIso(today, -2), status: 'pending' },
          ],
          contract_value: '555555',
          currency: 'QQQ',
          source_kind: 'standalone',
          retained_org_visible: false,
        },
      ];

      const runPack = async (list: readonly string[]): Promise<SignVyOpsDispatchResult> => {
        const { trx } = createFakeTrx((compiled) => {
          if (compiled.sql.includes('ctx_le_scope')) {
            return { rows: [{ whole_org: true }] };
          }
          if (compiled.sql.includes('envelope_obligation') && compiled.parameters.includes('proposed')) {
            return { rows: makeProposedRows(list) };
          }
          if (compiled.sql.includes('envelope_obligation') && compiled.parameters.includes('confirmed')) {
            return { rows: milestoneRows };
          }
          return { rows: [] };
        });
        return await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
          kind: 'obligations_and_milestones_pack',
          windowDays: 30,
          horizonDays: 30,
          stageTasks: false,
          language: 'vi',
          taintedAiInput: false,
        });
      };

      const overflow = await runPack(currencies);
      expect(overflow.pack.kind).toBe('obligations_and_milestones_pack');
      if (overflow.pack.kind === 'obligations_and_milestones_pack') {
        expect(overflow.pack.counts).toEqual({
          pendingProposalsCount: 9,
          proposedMilestonesCount: 9,
          envelopesWithDueMilestonesCount: 1,
          overdueMilestonesCount: 1,
          dueSoon7dMilestonesCount: 1,
          dueInHorizonMilestonesCount: 3,
          undatedPendingMilestonesCount: 1,
        });
        expect(overflow.pack.dayBuckets).toEqual({
          overdue: 1,
          d0_7: 1,
          d8_14: 1,
          d15_30: 1,
          d31_90: 1,
          d91_plus: 1,
        });
        expect(overflow.pack.truncated).toBe(true);
        expect(overflow.pack.totalsByCurrency).toHaveLength(8);
        const usd = overflow.pack.totalsByCurrency.find((c) => c.currency === 'USD');
        expect(usd).toEqual({
          currency: 'USD',
          proposedTotal: '100.5',
          dueMilestoneContractTotal: '250.25',
        });
      }
      const serialized = JSON.stringify(overflow);
      for (const secret of [
        'SECRET-COUNTERPARTY',
        'SECRET-CLAUSE-TEXT',
        'SECRET-PROPOSED-ITEM',
        'SECRET-OVERDUE',
        'HR-SECRET-PARTY',
        'MIN-SECRET-PARTY',
        'PRIV-MILESTONE',
        '999999',
        '888888',
        '777777',
        '555555',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      const exactEight = await runPack(currencies.slice(0, 8));
      expect(exactEight.pack.kind).toBe('obligations_and_milestones_pack');
      if (exactEight.pack.kind === 'obligations_and_milestones_pack') {
        expect(exactEight.pack.truncated).toBe(false);
        expect(exactEight.pack.totalsByCurrency).toHaveLength(8);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts deterministic proposed rows with proposal_json = null using row contract_value (#14167)', async () => {
    const { trx } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('ctx_le_scope')) {
        return { rows: [{ whole_org: true }] };
      }
      if (compiled.sql.includes('envelope_obligation') && compiled.parameters.includes('proposed')) {
        return {
          rows: [
            {
              proposal_json: null,
              contract_value: '45000000.0000',
              currency: 'VND',
              obligations_json: [],
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
      kind: 'obligations_and_milestones_pack',
      windowDays: 30,
      horizonDays: 30,
      stageTasks: false,
      language: 'en',
      taintedAiInput: false,
    });
    expect(res.pack.kind).toBe('obligations_and_milestones_pack');
    if (res.pack.kind === 'obligations_and_milestones_pack') {
      expect(res.pack.counts.pendingProposalsCount).toBe(1);
      expect(res.pack.counts.proposedMilestonesCount).toBe(0);
      expect(res.pack.totalsByCurrency).toEqual([
        { currency: 'VND', proposedTotal: '45000000', dueMilestoneContractTotal: '0' },
      ]);
    }
    expect(res.summaryEn).not.toContain('AI proposals');
    expect(res.summaryVi).not.toContain('đề xuất AI');
    expect(res.draftTasks[0]?.titleEn).toBe('Review 1 pending obligation proposal(s)');
  });

  it('includes pending re-proposals on confirmed records without double-counting confirmed items (#14215)', async () => {
    const { trx, queries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('ctx_le_scope')) {
        return { rows: [{ whole_org: true }] };
      }
      if (compiled.sql.includes('envelope_obligation') && compiled.parameters.includes('proposed')) {
        return {
          rows: [
            // Confirmed record with a pending re-proposal (1 proposed milestone).
            {
              status: 'confirmed',
              proposal_json: {
                counterpartyName: 'SECRET-REPROPOSAL-PARTY',
                contractValue: '12000000.00',
                currency: 'VND',
                obligations: [
                  { id: 'rp1', title: 'SECRET-REPROPOSED-ITEM', pageNumber: 1, quoteExcerpt: 'SECRET-Q' },
                ],
              },
              contract_value: '10000000.00',
              currency: 'VND',
              obligations_json: [
                { id: 'c1', title: 'CONFIRMED-OLD-1', status: 'pending' },
                { id: 'c2', title: 'CONFIRMED-OLD-2', status: 'pending' },
              ],
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            // Confirmed record with empty re-proposal obligations and null contractValue must NOT fall
            // back to confirmed obligations_json or confirmed contract_value.
            {
              status: 'confirmed',
              proposal_json: {
                counterpartyName: 'SECRET-EMPTY-REPROP',
                contractValue: null,
                currency: 'VND',
                obligations: [],
              },
              contract_value: '7777777.00',
              currency: 'VND',
              obligations_json: [
                { id: 'c3', title: 'CONFIRMED-OLD-3', status: 'pending' },
              ],
              source_kind: 'standalone',
              retained_org_visible: true,
            },
            // Defense-in-depth: confirmed record with unparseable non-null proposal_json must be ignored.
            {
              status: 'confirmed',
              proposal_json: 'not-valid-json',
              contract_value: '66666666.00',
              currency: 'VND',
              obligations_json: [{ id: 'c5', title: 'CONFIRMED-BAD-REPROP', status: 'pending' }],
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            // Defense-in-depth: confirmed record with proposal_json = null must be ignored.
            {
              status: 'confirmed',
              proposal_json: null,
              contract_value: '99999999.00',
              currency: 'VND',
              obligations_json: [{ id: 'c4', title: 'CONFIRMED-NO-REPROP', status: 'pending' }],
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            // Confidential confirmed re-proposal must remain excluded.
            {
              status: 'confirmed',
              proposal_json: {
                counterpartyName: 'SECRET-HR-REPROP',
                contractValue: '88888888.00',
                currency: 'VND',
                obligations: [{ id: 'hr1', title: 'SECRET-HR-ITEM', pageNumber: 1, quoteExcerpt: 'HR-Q' }],
              },
              contract_value: '88888888.00',
              currency: 'VND',
              obligations_json: [],
              source_kind: 'hr_contract',
              retained_org_visible: true,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
      kind: 'obligations_and_milestones_pack',
      windowDays: 30,
      horizonDays: 30,
      stageTasks: false,
      language: 'en',
      taintedAiInput: false,
    });

    const proposalQuery = queries.find(
      (q) => q.sql.includes('envelope_obligation') && q.parameters.includes('proposed'),
    );
    expect(proposalQuery).toBeDefined();
    expect(proposalQuery!.parameters).toContain('confirmed');
    expect(proposalQuery!.sql.toLowerCase()).toContain('proposal_json" is not null');
    assertExplicitSourceKindAllowlist(queries, 2);

    expect(res.pack.kind).toBe('obligations_and_milestones_pack');
    if (res.pack.kind === 'obligations_and_milestones_pack') {
      expect(res.pack.counts.pendingProposalsCount).toBe(2);
      expect(res.pack.counts.proposedMilestonesCount).toBe(1);
      expect(res.pack.totalsByCurrency).toEqual([
        { currency: 'VND', proposedTotal: '12000000', dueMilestoneContractTotal: '0' },
      ]);
    }
    expect(res.draftTasks[0]?.titleEn).toBe('Review 2 pending obligation proposal(s)');
    const serialized = JSON.stringify(res);
    for (const secret of [
      'SECRET-REPROPOSAL-PARTY',
      'SECRET-REPROPOSED-ITEM',
      'SECRET-HR-REPROP',
      'SECRET-HR-ITEM',
      '7777777',
      '66666666',
      '99999999',
      '88888888',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('fails closed with branch_scope_sealed_closed when ctx_le_scope does not include *', async () => {
    const { trx } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('ctx_le_scope')) {
        return { rows: [{ whole_org: false }] };
      }
      return { rows: [] };
    });

    await expect(
      signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'obligations_and_milestones_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      details: { rule: 'branch_scope_sealed_closed' },
    });
  });

  it('aggregates bulk_velocity_and_deposit_health_pack with decimal totals, truncation, settled exclusion, and zero leaks (#14192)', async () => {
    vi.useFakeTimers();
    try {
      const fixedNow = new Date('2026-12-30T03:00:00.000Z');
      vi.setSystemTime(fixedNow);
      const today = vietnamToday(fixedNow);
      const currencies = ['VND', 'USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'SGD', 'ZAR'];

      const runPack = async (currencyList: readonly string[]): Promise<SignVyOpsDispatchResult> => {
        const { trx, queries } = createFakeTrx((compiled) => {
          if (compiled.sql.includes('ctx_le_scope')) {
            return { rows: [{ whole_org: true }] };
          }
          if (compiled.sql.includes('envelope_deposit')) {
            return {
              rows: [
                ...currencyList.map((currency, idx) => ({
                  amount: idx === 1 ? '100.5000' : '2000000.0000',
                  currency,
                  due_days: idx === 0 ? 1 : idx === 1 ? 5 : 20,
                  snapshot_frozen_at: addDaysIso(today, idx === 0 ? -3 : -1) + 'T03:00:00.000Z',
                  completed_at: addDaysIso(today, idx === 0 ? -3 : -1) + 'T03:00:00.000Z',
                  signer_notice_at: idx === 0 ? fixedNow.toISOString() : null,
                  signer_proof_file_id: idx === 0 ? 'file-proof-1' : null,
                  source_kind: 'crm_quote',
                  retained_org_visible: true,
                })),
                // Undated frozen unmatched deposit (due_days = null).
                {
                  amount: '500000.0000',
                  currency: 'VND',
                  due_days: null,
                  snapshot_frozen_at: addDaysIso(today, -2) + 'T03:00:00.000Z',
                  completed_at: addDaysIso(today, -2) + 'T03:00:00.000Z',
                  signer_notice_at: null,
                  signer_proof_file_id: null,
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
                // Defense-in-depth JS exclusions: hr_contract, meeting_minutes, retained_org_visible = false.
                {
                  amount: '999999.0000',
                  currency: 'VND',
                  due_days: 1,
                  snapshot_frozen_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  completed_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  signer_notice_at: null,
                  signer_proof_file_id: null,
                  source_kind: 'hr_contract',
                  retained_org_visible: true,
                },
                {
                  amount: '888888.0000',
                  currency: 'VND',
                  due_days: 1,
                  snapshot_frozen_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  completed_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  signer_notice_at: null,
                  signer_proof_file_id: null,
                  source_kind: 'meeting_minutes',
                  retained_org_visible: true,
                },
                {
                  amount: '666666.0000',
                  currency: 'VND',
                  due_days: 1,
                  snapshot_frozen_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  completed_at: addDaysIso(today, -5) + 'T03:00:00.000Z',
                  signer_notice_at: null,
                  signer_proof_file_id: null,
                  source_kind: 'standalone',
                  retained_org_visible: false,
                },
              ],
            };
          }
          if (compiled.sql.includes('"bulk_send_id" is not null')) {
            return {
              rows: [
                {
                  status: 'completed',
                  sent_at: new Date(fixedNow.getTime() - 10 * 3_600_000).toISOString(),
                  completed_at: new Date(fixedNow.getTime() - 4 * 3_600_000).toISOString(),
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
                {
                  status: 'sent',
                  sent_at: new Date(fixedNow.getTime() - 5 * 3_600_000).toISOString(),
                  completed_at: null,
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
                {
                  status: 'completed',
                  sent_at: new Date(fixedNow.getTime() - 5 * 3_600_000).toISOString(),
                  completed_at: new Date(fixedNow.getTime() - 4 * 3_600_000).toISOString(),
                  source_kind: 'hr_contract',
                  retained_org_visible: true,
                },
              ],
            };
          }
          if (compiled.sql.includes('"created_by"')) {
            return {
              rows: [
                {
                  id: 'SECRET-ANALYTICS-ENV',
                  status: 'completed',
                  created_by: 'SECRET-USER-ID',
                  sent_at: new Date(fixedNow.getTime() - 10 * 3_600_000).toISOString(),
                  completed_at: new Date(fixedNow.getTime() - 4 * 3_600_000).toISOString(),
                  bulk_send_id: 'bs-1',
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
                {
                  id: 'env-dec-1',
                  status: 'declined',
                  created_by: 'SECRET-USER-ID',
                  sent_at: new Date(fixedNow.getTime() - 6 * 3_600_000).toISOString(),
                  completed_at: null,
                  bulk_send_id: null,
                  source_kind: 'crm_quote',
                  retained_org_visible: true,
                },
                {
                  id: 'SECRET-HR-ANALYTICS',
                  status: 'completed',
                  created_by: 'SECRET-USER-ID',
                  sent_at: new Date(fixedNow.getTime() - 3 * 3_600_000).toISOString(),
                  completed_at: new Date(fixedNow.getTime() - 2 * 3_600_000).toISOString(),
                  bulk_send_id: null,
                  source_kind: 'hr_contract',
                  retained_org_visible: true,
                },
                {
                  id: 'SECRET-PRIV-ANALYTICS',
                  status: 'completed',
                  created_by: 'SECRET-USER-ID',
                  sent_at: new Date(fixedNow.getTime() - 3 * 3_600_000).toISOString(),
                  completed_at: new Date(fixedNow.getTime() - 2 * 3_600_000).toISOString(),
                  bulk_send_id: null,
                  source_kind: 'standalone',
                  retained_org_visible: false,
                },
              ],
            };
          }
          return { rows: [] };
        });

        const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
          kind: 'bulk_velocity_and_deposit_health_pack',
          windowDays: 30,
          horizonDays: 30,
          stageTasks: false,
          language: 'en',
          taintedAiInput: false,
        });
        assertExplicitSourceKindAllowlist(queries, 3);
        const depositQuery = queries.find((q) => q.sql.includes('envelope_deposit'));
        expect(depositQuery).toBeDefined();
        expect(depositQuery!.sql.toLowerCase()).toContain('not exists');
        expect(depositQuery!.sql.toLowerCase()).toContain('envelope_installment');
        expect(depositQuery!.sql.toLowerCase()).not.toContain('memo_token" as');
        expect(depositQuery!.sql.toLowerCase()).not.toContain('envelope_id" as');
        return res;
      };

      const overflow = await runPack(currencies);
      expect(overflow.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
      if (overflow.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
        expect(overflow.pack.velocity).toMatchObject({
          sentCount: 2,
          completedCount: 1,
          inProgressCount: 0,
          declinedCount: 1,
          expiredCount: 0,
          completionRatePct: '50.0',
          avgTurnaroundHours: '6.0',
          medianTurnaroundHours: '6.0',
          bulkSentCount: 2,
          bulkCompletedCount: 1,
          bulkInProgressCount: 1,
          bulkConversionRatePct: '50.0',
          bulkAvgTurnaroundHours: '6.0',
          bulkMedianTurnaroundHours: '6.0',
          truncated: false,
        });
        expect(overflow.pack.deposits.frozenUnmatchedCount).toBe(10);
        expect(overflow.pack.deposits.overdueCount).toBe(1);
        expect(overflow.pack.deposits.dueSoon7dCount).toBe(1);
        expect(overflow.pack.deposits.dueInHorizonCount).toBe(8);
        expect(overflow.pack.deposits.undatedCount).toBe(1);
        expect(overflow.pack.deposits.signerNoticedCount).toBe(1);
        expect(overflow.pack.deposits.withProofCount).toBe(1);
        expect(overflow.pack.deposits.truncated).toBe(true);
        expect(overflow.pack.truncated).toBe(true);
        expect(overflow.pack.deposits.totalsByCurrency).toHaveLength(8);
        expect(overflow.pack.deposits.totalsByCurrency.find((c) => c.currency === 'VND')).toEqual({
          currency: 'VND',
          frozenUnmatchedTotal: '2500000',
          overdueTotal: '2000000',
          dueSoon7dTotal: '0',
        });
        expect(overflow.pack.deposits.totalsByCurrency.find((c) => c.currency === 'USD')).toEqual({
          currency: 'USD',
          frozenUnmatchedTotal: '100.5',
          overdueTotal: '0',
          dueSoon7dTotal: '100.5',
        });
      }

      const serialized = JSON.stringify(overflow);
      for (const secret of [
        'env-dep-0',
        'env-settled-1',
        'CK-SECRET0',
        'CK-SETTLED1',
        'CK-UNDAT01',
        'SECRET-HR-ENV',
        'SECRET-MIN-ENV',
        'SECRET-PRIV-ENV',
        'SECRET-USER-ID',
        'SECRET-ANALYTICS-ENV',
        '999999',
        '888888',
        '777777',
        '666666',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      const exactEight = await runPack(currencies.slice(0, 8));
      expect(exactEight.pack.kind).toBe('bulk_velocity_and_deposit_health_pack');
      if (exactEight.pack.kind === 'bulk_velocity_and_deposit_health_pack') {
        expect(exactEight.pack.deposits.truncated).toBe(false);
        expect(exactEight.pack.truncated).toBe(false);
        expect(exactEight.pack.deposits.totalsByCurrency).toHaveLength(8);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('aggregates dossier_readiness_and_playbook_pack with explicit allowlists, fresh Playbook findings, and zero leaks (#14247)', async () => {
    const ruleId = '01900000-0000-7000-8000-000000000555';
    const envOkId = '01900000-0000-7000-8000-000000000601';
    const envStaleId = '01900000-0000-7000-8000-000000000604';
    const envHrId = '01900000-0000-7000-8000-000000000602';
    const envPrivId = '01900000-0000-7000-8000-000000000603';
    const docFileId = '01900000-0000-7000-8000-000000000701';
    const sealedFileId = '01900000-0000-7000-8000-000000000702';
    const shaOk = 'a'.repeat(64);
    const shaStale = 'b'.repeat(64);
    const ruleTitle = 'SECRET-PLAYBOOK-RULE-TITLE';
    const ruleGuidance = 'SECRET-PLAYBOOK-GUIDANCE';

    const { trx, queries } = createFakeTrx((compiled) => {
      const s = compiled.sql.toLowerCase();
      if (s.includes('ctx_le_scope')) {
        return { rows: [{ whole_org: true }] };
      }
      if (s.includes('can_read_sign_file')) {
        return {
          rows: [
            { id: docFileId, allowed: true },
            { id: sealedFileId, allowed: true },
          ],
        };
      }
      if (s.includes('from "ludy_kernel"."file"')) {
        return { rows: [{ id: docFileId }, { id: sealedFileId }] };
      }
      if (s.includes('from "ludy_sign"."playbook_rule"')) {
        return {
          rows: [
            {
              id: ruleId,
              title: ruleTitle,
              guidance: ruleGuidance,
              severity: 'critical',
              match_keywords: ['liability'],
              active: true,
              created_by: OWNER_ID,
              created_at: new Date('2026-12-01T00:00:00.000Z'),
              updated_at: new Date('2026-12-01T00:00:00.000Z'),
            },
          ],
        };
      }
      if (s.includes('from "ludy_sign"."playbook_check"')) {
        return {
          rows: [
            {
              envelope_id: envOkId,
              source_sha256: shaOk,
              findings_json: [
                {
                  ruleId,
                  ruleTitle,
                  severity: 'critical',
                  verdict: 'fail',
                  rationale: 'SECRET-RATIONALE',
                  pageNumber: 2,
                  quoteExcerpt: 'SECRET-QUOTE',
                  suggestedRedline: 'SECRET-REDLINE',
                  proposedByAi: false,
                  manualNote: null,
                  overriddenBy: null,
                  overriddenAt: null,
                },
              ],
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            // Stale check (source_sha256 !== current doc SHA) must be ignored.
            {
              envelope_id: envStaleId,
              source_sha256: shaStale,
              findings_json: [
                {
                  ruleId,
                  ruleTitle,
                  severity: 'critical',
                  verdict: 'fail',
                  rationale: 'STALE-RATIONALE',
                  pageNumber: 1,
                  quoteExcerpt: 'STALE-QUOTE',
                  suggestedRedline: null,
                  proposedByAi: false,
                  manualNote: null,
                  overriddenBy: null,
                  overriddenAt: null,
                },
              ],
              source_kind: 'standalone',
              retained_org_visible: true,
            },
            // Confidential row injected defensively to verify JS exclusion.
            {
              envelope_id: envHrId,
              source_sha256: shaStale,
              findings_json: [],
              source_kind: 'hr_contract',
              retained_org_visible: true,
            },
          ],
        };
      }
      if (s.includes('from "ludy_sign"."envelope_document"')) {
        return {
          rows: [
            {
              envelope_id: envOkId,
              doc_index: 1,
              file_id: docFileId,
              source_sha256: shaOk,
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            {
              envelope_id: envStaleId,
              doc_index: 1,
              file_id: docFileId,
              source_sha256: shaOk,
              source_kind: 'standalone',
              retained_org_visible: true,
            },
          ],
        };
      }
      if (s.includes('from "ludy_sign"."envelope_obligation"')) {
        return {
          rows: [
            {
              envelope_id: envOkId,
              status: 'confirmed',
              counterparty_tax_code: '0101234567',
              contract_value: '25000000.00',
              currency: 'VND',
              effective_date: '2026-12-01',
              expiry_date: '2027-12-01',
              source_kind: 'crm_quote',
              retained_org_visible: true,
            },
            {
              envelope_id: envStaleId,
              status: 'confirmed',
              counterparty_tax_code: '0109998887',
              contract_value: '5000000.00',
              currency: 'VND',
              effective_date: '2026-12-01',
              expiry_date: '2027-12-01',
              source_kind: 'standalone',
              retained_org_visible: true,
            },
          ],
        };
      }
      if (s.includes('from "ludy_sign"."envelope" as "e"') && s.includes('parent_envelope_id" in')) {
        // Defense-in-depth: standalone child acceptance with retained_org_visible = false must be excluded in JS.
        return {
          rows: [
            {
              id: '01900000-0000-7000-8000-000000000699',
              parent_envelope_id: envOkId,
              relationship_kind: 'addendum',
              status: 'completed',
              seal_status: 'sealed',
              title: 'Bien ban nghiem thu - SECRET-CHILD-PRIV',
              source_kind: 'standalone',
              retained_org_visible: false,
              source_file_id: docFileId,
              sealed_file_id: sealedFileId,
              certificate_file_id: null,
            },
          ],
        };
      }
      if (s.includes('from "ludy_sign"."envelope" as "e"') && !s.includes('parent_envelope_id" in')) {
        return {
          rows: [
            {
              id: envOkId,
              title: 'SECRET-TITLE-COMMERCIAL',
              status: 'completed',
              seal_status: 'sealed',
              source_kind: 'crm_quote',
              source_file_id: docFileId,
              sealed_file_id: sealedFileId,
              certificate_file_id: null,
              source_sha256: shaOk,
              parent_envelope_id: null,
              relationship_kind: null,
              sent_at: new Date('2026-12-10T02:00:00.000Z'),
              completed_at: new Date('2026-12-11T02:00:00.000Z'),
              retained_org_visible: true,
            },
            {
              id: envStaleId,
              title: 'SECRET-TITLE-STALE',
              status: 'completed',
              seal_status: 'sealed',
              source_kind: 'standalone',
              source_file_id: docFileId,
              sealed_file_id: sealedFileId,
              certificate_file_id: null,
              source_sha256: shaOk,
              parent_envelope_id: null,
              relationship_kind: null,
              sent_at: new Date('2026-12-10T02:00:00.000Z'),
              completed_at: new Date('2026-12-11T02:00:00.000Z'),
              retained_org_visible: true,
            },
            {
              id: envHrId,
              title: 'SECRET-TITLE-HR',
              status: 'completed',
              seal_status: 'sealed',
              source_kind: 'hr_contract',
              source_file_id: docFileId,
              sealed_file_id: sealedFileId,
              certificate_file_id: null,
              source_sha256: shaStale,
              parent_envelope_id: null,
              relationship_kind: null,
              sent_at: new Date('2026-12-10T02:00:00.000Z'),
              completed_at: new Date('2026-12-11T02:00:00.000Z'),
              retained_org_visible: true,
            },
            {
              id: envPrivId,
              title: 'SECRET-TITLE-PRIVATE',
              status: 'completed',
              seal_status: 'sealed',
              source_kind: 'standalone',
              source_file_id: docFileId,
              sealed_file_id: sealedFileId,
              certificate_file_id: null,
              source_sha256: shaStale,
              parent_envelope_id: null,
              relationship_kind: null,
              sent_at: new Date('2026-12-10T02:00:00.000Z'),
              completed_at: new Date('2026-12-11T02:00:00.000Z'),
              retained_org_visible: false,
            },
          ],
        };
      }
      return { rows: [] };
    });

    const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
      horizonDays: 30,
      stageTasks: false,
      language: 'en',
      taintedAiInput: false,
    });

    // Base + obligation + field + kyc + childFollowup + deposit + postSeal + paidInstallment + docs + playbookCheck = 10 queries with source_kind.
    assertExplicitSourceKindAllowlist(queries, 10);

    expect(res.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (res.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(res.pack.windowDays).toBe(90);
      expect(res.pack.dossier.scannedCount).toBe(2);
      expect(res.pack.dossier.taxMatrixApplicableCount).toBe(2);
      expect(res.pack.dossier.taxMatrixCompleteCount).toBe(0);
      expect(res.pack.dossier.missingPieceCounts).toEqual({
        contract: 0,
        acceptance: 2,
        invoice: 2,
        bankProof: 2,
      });
      expect(res.pack.dossier.attentionAliases).toEqual([
        {
          alias: 'S1',
          readinessStatus: 'incomplete',
          missingPieces: ['acceptance', 'invoice', 'bank_proof'],
          highestPlaybookSeverity: 'critical',
        },
        {
          alias: 'S2',
          readinessStatus: 'incomplete',
          missingPieces: ['acceptance', 'invoice', 'bank_proof'],
          highestPlaybookSeverity: 'none',
        },
      ]);
      expect(res.pack.playbook).toEqual({
        checkedFreshEnvelopesCount: 1,
        envelopesWithRiskFindingsCount: 1,
        riskFindingCounts: { critical: 1, warn: 0, info: 0 },
        failFindingCount: 1,
        warnFindingCount: 0,
        unknownFindingCount: 0,
        truncated: false,
      });
      expect(res.pack.truncated).toBe(false);
    }

    const serialized = JSON.stringify(res);
    for (const secret of [
      envOkId,
      envStaleId,
      envHrId,
      envPrivId,
      docFileId,
      sealedFileId,
      ruleId,
      ruleTitle,
      ruleGuidance,
      'SECRET-TITLE-COMMERCIAL',
      'SECRET-TITLE-STALE',
      'SECRET-TITLE-HR',
      'SECRET-TITLE-PRIVATE',
      'SECRET-RATIONALE',
      'STALE-RATIONALE',
      'SECRET-QUOTE',
      'STALE-QUOTE',
      'SECRET-REDLINE',
      '0101234567',
      '0109998887',
      '25000000',
      '5000000',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('aggregates approvals_redlines_and_kyc_pack with explicit allowlists, JS defense-in-depth exclusions, priority ordering, and zero leaks (#14275)', async () => {
    vi.useFakeTimers();
    try {
      const fixedNow = new Date('2026-12-30T03:00:00.000Z');
      vi.setSystemTime(fixedNow);
      const envStalledId = '01900000-0000-7000-8000-000000000801';
      const envChangesId = '01900000-0000-7000-8000-000000000802';
      const envFreshId = '01900000-0000-7000-8000-000000000803';
      const envHrId = '01900000-0000-7000-8000-000000000804';
      const envPrivId = '01900000-0000-7000-8000-000000000805';
      const envKycId = '01900000-0000-7000-8000-000000000806';

      const { trx, queries } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) {
          return { rows: [{ whole_org: true }] };
        }
        if (s.includes('from "ludy_sign"."envelope_approval_step"')) {
          return {
            rows: [
              {
                envelope_id: envStalledId,
                round: 1,
                status: 'pending',
                // Round started 80h ago; active step activated 76h ago -> measures active wait (76h).
                updated_at: new Date(fixedNow.getTime() - 76 * 3_600_000),
                approval_round: 1,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                envelope_id: envStalledId,
                round: 1,
                status: 'waiting',
                updated_at: new Date(fixedNow.getTime() - 80 * 3_600_000),
                approval_round: 1,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              // Defense-in-depth: wrong round or private/confidential step ignored in JS.
              {
                envelope_id: envStalledId,
                round: 0,
                status: 'pending',
                updated_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                approval_round: 1,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                envelope_id: envFreshId,
                round: 1,
                status: 'pending',
                updated_at: new Date(fixedNow.getTime() - 10 * 3_600_000),
                approval_round: 1,
                source_kind: 'hr_contract',
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope_change_request"') && s.includes('count(*)')) {
          return {
            rows: [
              { status: 'addressed', source_kind: 'crm_quote', retained_org_visible: true, cnt: '3' },
              { status: 'dismissed', source_kind: 'standalone', retained_org_visible: true, cnt: '1' },
              { status: 'addressed', source_kind: 'hr_contract', retained_org_visible: true, cnt: '99' },
              { status: 'dismissed', source_kind: 'standalone', retained_org_visible: false, cnt: '88' },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope_change_request"')) {
          return {
            rows: [
              {
                envelope_id: envStalledId,
                status: 'open',
                created_at: new Date(fixedNow.getTime() - 30 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                envelope_id: envHrId,
                status: 'open',
                created_at: new Date(fixedNow.getTime() - 10 * 3_600_000),
                source_kind: 'hr_contract',
                retained_org_visible: true,
              },
              {
                envelope_id: envPrivId,
                status: 'open',
                created_at: new Date(fixedNow.getTime() - 10 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: false,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."kyc_check"') && s.includes('count(*)')) {
          return {
            rows: [
              { source_kind: 'crm_quote', retained_org_visible: true, cnt: '4' },
              { source_kind: 'meeting_minutes', retained_org_visible: false, cnt: '77' },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."kyc_check"')) {
          return {
            rows: [
              {
                envelope_id: envKycId,
                status: 'mismatch',
                checked_at: new Date(fixedNow.getTime() - 12 * 3_600_000),
                updated_at: new Date(fixedNow.getTime() - 12 * 3_600_000),
                created_at: new Date(fixedNow.getTime() - 12 * 3_600_000),
                source_kind: 'crm_quote',
                retained_org_visible: true,
              },
              {
                envelope_id: envFreshId,
                status: 'needs_review',
                checked_at: new Date(fixedNow.getTime() - 25 * 3_600_000),
                updated_at: new Date(fixedNow.getTime() - 25 * 3_600_000),
                created_at: new Date(fixedNow.getTime() - 25 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                envelope_id: envFreshId,
                status: 'pending',
                checked_at: null,
                updated_at: new Date(fixedNow.getTime() - 5 * 3_600_000),
                created_at: new Date(fixedNow.getTime() - 5 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                envelope_id: envPrivId,
                status: 'mismatch',
                checked_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                updated_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                created_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: false,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope" as "e"')) {
          return {
            rows: [
              {
                id: envStalledId,
                approval_status: 'pending',
                approval_round: 1,
                approval_requested_at: new Date(fixedNow.getTime() - 80 * 3_600_000),
                approval_decided_at: null,
                created_at: new Date(fixedNow.getTime() - 90 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                id: envChangesId,
                approval_status: 'changes_requested',
                approval_round: 1,
                // Requested 190h ago (7.9d) but bounced 10h ago -> age bucket must reflect approval_decided_at (<24h).
                approval_requested_at: new Date(fixedNow.getTime() - 190 * 3_600_000),
                approval_decided_at: new Date(fixedNow.getTime() - 10 * 3_600_000),
                created_at: new Date(fixedNow.getTime() - 195 * 3_600_000),
                source_kind: 'crm_quote',
                retained_org_visible: true,
              },
              {
                id: envFreshId,
                approval_status: 'pending',
                approval_round: 1,
                approval_requested_at: new Date(fixedNow.getTime() - 10 * 3_600_000),
                approval_decided_at: null,
                created_at: new Date(fixedNow.getTime() - 12 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                id: envHrId,
                approval_status: 'pending',
                approval_round: 1,
                approval_requested_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                approval_decided_at: null,
                created_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                source_kind: 'hr_contract',
                retained_org_visible: true,
              },
              {
                id: envPrivId,
                approval_status: 'pending',
                approval_round: 1,
                approval_requested_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                approval_decided_at: null,
                created_at: new Date(fixedNow.getTime() - 100 * 3_600_000),
                source_kind: 'standalone',
                retained_org_visible: false,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });

      // approvalEnvs + approvalSteps + redlinesOpen + redlinesResolved + kycOpen + kycMatched = 6 queries.
      assertExplicitSourceKindAllowlist(queries, 6);

      expect(res.pack.kind).toBe('approvals_redlines_and_kyc_pack');
      if (res.pack.kind === 'approvals_redlines_and_kyc_pack') {
        expect(res.pack.approvals).toEqual({
          pendingEnvelopesCount: 2,
          changesRequestedEnvelopesCount: 1,
          pendingStepsCount: 1,
          waitingStepsCount: 1,
          stalledOver48hEnvelopesCount: 1,
          stalledOver72hEnvelopesCount: 1,
          maxPendingHours: 76,
          truncated: false,
        });
        expect(res.pack.redlines).toEqual({
          envelopesWithOpenRedlinesCount: 1,
          openRequestsCount: 1,
          addressedRequestsCount: 3,
          dismissedRequestsCount: 1,
          oldestOpenHours: 30,
          truncated: false,
        });
        expect(res.pack.kyc).toEqual({
          envelopesWithOpenKycCount: 2,
          pendingChecksCount: 1,
          matchedChecksCount: 4,
          mismatchChecksCount: 1,
          needsReviewChecksCount: 1,
          truncated: false,
        });
        expect(res.pack.attentionAliases).toEqual([
          { alias: 'S1', blockers: ['kyc_mismatch'], ageBucket: 'lt_24h' },
          { alias: 'S2', blockers: ['approval_changes_requested'], ageBucket: 'lt_24h' },
          { alias: 'S3', blockers: ['approval_pending_stalled', 'redlines_open'], ageBucket: 'd3_7' },
          { alias: 'S4', blockers: ['kyc_needs_review', 'kyc_pending'], ageBucket: 'h24_48' },
        ]);
        const stepQuery = queries.find((q) => q.sql.toLowerCase().includes('from "ludy_sign"."envelope_approval_step"'));
        expect(stepQuery).toBeDefined();
        expect(stepQuery!.parameters).not.toContain(envChangesId);
        expect(stepQuery!.parameters).toContain(envStalledId);
        expect(stepQuery!.parameters).toContain(envFreshId);
        expect(res.pack.truncated).toBe(false);
      }

      const serialized = JSON.stringify(res);
      for (const secret of [envStalledId, envChangesId, envFreshId, envHrId, envPrivId, envKycId, '99', '88', '77']) {
        expect(serialized).not.toContain(secret);
      }
      expect(res.draftTasks.map((t) => t.key)).toEqual([
        'sign.approvals_review',
        'sign.redlines_review',
        'sign.kyc_checks_review',
      ]);
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Wave 47-6: batches deduplicated can_read_sign_file checks in dossier_readiness_and_playbook_pack, skips dead file IDs, and stays fail-closed (#14276)', async () => {
    const envId = '01900000-0000-7000-8000-000000000801';
    const draftParentId = '01900000-0000-7000-8000-000000000802';
    const shadowedSourceFileId = '01900000-0000-7000-8000-000000000811';
    const docFileId = '01900000-0000-7000-8000-000000000812';
    const sealedFileId = '01900000-0000-7000-8000-000000000813';
    const draftParentFileId = '01900000-0000-7000-8000-000000000814';
    const draftParentDocFileId = '01900000-0000-7000-8000-000000000815';
    const unrelatedAttachmentId = '01900000-0000-7000-8000-000000000816';
    const invoiceAttachmentId = '01900000-0000-7000-8000-000000000817';
    const kycAttachmentId = '01900000-0000-7000-8000-000000000818';
    const depositProofFileId = '01900000-0000-7000-8000-000000000819';
    const kycFieldId = '01900000-0000-7000-8000-000000000820';

    const runScenario = async (denySealed: boolean) => {
      const { trx, queries } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) {
          return { rows: [{ whole_org: true }] };
        }
        if (s.includes('can_read_sign_file')) {
          const ids = Array.isArray(compiled.parameters[0])
            ? (compiled.parameters[0] as string[])
            : [];
          return {
            rows: ids.map((id) => ({
              id,
              allowed: denySealed && id === sealedFileId ? false : true,
            })),
          };
        }
        if (s.includes('from "ludy_kernel"."file"')) {
          const ids = compiled.parameters.slice(1) as string[];
          return { rows: ids.map((id) => ({ id })) };
        }
        if (s.includes('from "ludy_sign"."envelope" as "e"') && s.includes('"e"."id" in')) {
          return {
            rows: [
              {
                id: draftParentId,
                parent_envelope_id: null,
                relationship_kind: null,
                status: 'sent',
                seal_status: 'unsealed',
                source_kind: 'standalone',
                retained_org_visible: true,
                source_file_id: draftParentFileId,
                sealed_file_id: null,
                certificate_file_id: null,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope" as "e"') && !s.includes('parent_envelope_id" in')) {
          return {
            rows: [
              {
                id: envId,
                title: 'Hop dong dich vu',
                status: 'completed',
                seal_status: 'sealed',
                source_kind: 'standalone',
                source_file_id: shadowedSourceFileId,
                sealed_file_id: sealedFileId,
                certificate_file_id: null,
                source_sha256: 'a'.repeat(64),
                parent_envelope_id: draftParentId,
                relationship_kind: null,
                sent_at: new Date('2026-12-10T02:00:00.000Z'),
                completed_at: new Date('2026-12-11T02:00:00.000Z'),
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope_document"')) {
          if (s.includes('doc_index')) {
            return {
              rows: [
                {
                  envelope_id: envId,
                  doc_index: 1,
                  file_id: docFileId,
                  source_sha256: 'a'.repeat(64),
                  source_kind: 'standalone',
                  retained_org_visible: true,
                },
              ],
            };
          }
          return {
            rows: [
              {
                envelope_id: draftParentId,
                file_id: draftParentDocFileId,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."field"')) {
          return {
            rows: [
              {
                id: '01900000-0000-7000-8000-000000000821',
                envelope_id: envId,
                field_type: 'attachment',
                field_key: 'brochure',
                label: 'Catalog brochure',
                value_text: null,
                attachment_file_id: unrelatedAttachmentId,
                attachment_filename: 'brochure.pdf',
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                id: '01900000-0000-7000-8000-000000000822',
                envelope_id: envId,
                field_type: 'attachment',
                field_key: 'invoice',
                label: 'Hoa don GTGT',
                value_text: null,
                attachment_file_id: invoiceAttachmentId,
                attachment_filename: 'invoice.pdf',
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                id: kycFieldId,
                envelope_id: envId,
                field_type: 'attachment',
                field_key: 'id_card',
                label: 'Giay to tuy than',
                value_text: null,
                attachment_file_id: kycAttachmentId,
                attachment_filename: 'id-card.pdf',
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."kyc_check"')) {
          return {
            rows: [
              {
                envelope_id: envId,
                field_id: kycFieldId,
                file_id: kycAttachmentId,
                status: 'matched',
                findings_json: {},
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope_deposit"')) {
          return {
            rows: [
              {
                envelope_id: envId,
                amount: '1000000.00',
                currency: 'VND',
                signer_proof_file_id: depositProofFileId,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'dossier_readiness_and_playbook_pack',
        windowDays: 90,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });
      const canReadQueries = queries.filter((q) => q.sql.toLowerCase().includes('can_read_sign_file'));
      return { res, canReadQueries };
    };

    const allowedRun = await runScenario(false);
    expect(allowedRun.canReadQueries).toHaveLength(1);
    const checkedIds = allowedRun.canReadQueries[0]!.parameters[0] as string[];
    expect(new Set(checkedIds).size).toBe(checkedIds.length);
    // Required files must still be evaluated by can_read_sign_file.
    expect(checkedIds).toContain(docFileId);
    expect(checkedIds).toContain(sealedFileId);
    expect(checkedIds).toContain(invoiceAttachmentId);
    expect(checkedIds).toContain(kycAttachmentId);
    expect(checkedIds).toContain(depositProofFileId);
    // Shadowed source_file_id, unrelated non-KYC attachment, and non-completed parent files are skipped.
    expect(checkedIds).not.toContain(shadowedSourceFileId);
    expect(checkedIds).not.toContain(unrelatedAttachmentId);
    expect(checkedIds).not.toContain(draftParentFileId);
    expect(checkedIds).not.toContain(draftParentDocFileId);
    expect(allowedRun.res.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (allowedRun.res.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(allowedRun.res.pack.dossier.issueCounts.coreEvidenceRestricted).toBe(0);
    }

    // Fail-closed: denying sealed_file_id still marks coreEvidenceRestricted = 1.
    const deniedRun = await runScenario(true);
    expect(deniedRun.res.pack.kind).toBe('dossier_readiness_and_playbook_pack');
    if (deniedRun.res.pack.kind === 'dossier_readiness_and_playbook_pack') {
      expect(deniedRun.res.pack.dossier.issueCounts.coreEvidenceRestricted).toBe(1);
    }
  });

  it('aggregates ca_webhooks_and_turnaround_health_pack without reading payload_json, URLs, or secrets (#14301)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
    try {
      const { trx, queries } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) {
          return { rows: [{ whole_org: true }] };
        }
        if (s.includes('ca_connection_list')) {
          return {
            rows: [
              { provider: 'sandbox', status: 'active', last_test_state: 'works' },
              { provider: 'vnpt_smartca', status: 'active', last_test_state: 'wrong_credentials' },
              { provider: 'misa_wesign', status: 'disabled', last_test_state: null },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."ca_signing_request"')) {
          return {
            rows: [
              {
                status: 'pending',
                created_at: new Date('2026-12-28T00:00:00.000Z'),
                // Simulate lost_answer poll retry bumping updated_at to 5 minutes ago.
                updated_at: new Date('2026-12-30T11:55:00.000Z'),
                signed_at: null,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                status: 'failed',
                created_at: new Date('2026-12-25T00:00:00.000Z'),
                updated_at: new Date('2026-12-25T01:00:00.000Z'),
                signed_at: null,
                source_kind: 'crm_quote',
                retained_org_visible: true,
              },
              // JS defense-in-depth must exclude confidential rows.
              {
                status: 'failed',
                created_at: new Date('2026-12-25T00:00:00.000Z'),
                updated_at: new Date('2026-12-25T01:00:00.000Z'),
                signed_at: null,
                source_kind: 'hr_contract',
                retained_org_visible: true,
              },
              {
                status: 'pending',
                created_at: new Date('2026-12-20T00:00:00.000Z'),
                updated_at: new Date('2026-12-20T00:00:00.000Z'),
                signed_at: null,
                source_kind: 'meeting_minutes',
                retained_org_visible: false,
              },
              {
                status: 'signed',
                created_at: new Date('2026-12-20T00:00:00.000Z'),
                updated_at: new Date('2026-12-20T02:00:00.000Z'),
                signed_at: new Date('2026-12-20T02:00:00.000Z'),
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        if (s.includes('webhook_list')) {
          return {
            rows: [
              { enabled: true, paused_reason: null, consecutive_failures: 0 },
              { enabled: true, paused_reason: null, consecutive_failures: 3 },
              { enabled: false, paused_reason: 'failing', consecutive_failures: 10 },
            ],
          };
        }
        if (s.includes('webhook_deliveries_list')) {
          return {
            rows: [
              { status: 'queued', last_code: null, created_at: '2026-12-30T11:55:00.000Z' },
              { status: 'sent', last_code: 200, created_at: '2026-12-29T10:00:00.000Z' },
              { status: 'failed', last_code: 404, created_at: '2026-12-29T09:00:00.000Z' },
              { status: 'failed', last_code: 429, created_at: '2026-12-29T08:00:00.000Z' },
              { status: 'failed', last_code: 503, created_at: '2026-12-29T07:00:00.000Z' },
              { status: 'failed', last_code: null, created_at: '2026-12-29T06:00:00.000Z' },
              { status: 'dropped', last_code: null, created_at: '2026-12-29T05:00:00.000Z' },
              // Outside 30d window: excluded from windowDays=30 counts.
              { status: 'failed', last_code: 500, created_at: '2026-11-10T05:00:00.000Z' },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."envelope"') && s.includes('count(*)')) {
          return { rows: [{ cnt: '2' }] };
        }
        if (s.includes('from "ludy_sign"."envelope"')) {
          return {
            rows: [
              {
                id: '01900000-0000-7000-8000-000000000951',
                status: 'completed',
                created_by: OWNER_ID,
                sent_at: new Date('2026-12-20T00:00:00.000Z'),
                completed_at: new Date('2026-12-20T12:00:00.000Z'),
                bulk_send_id: null,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
              {
                id: '01900000-0000-7000-8000-000000000952',
                status: 'sent',
                created_by: OWNER_ID,
                sent_at: new Date('2026-12-25T00:00:00.000Z'),
                completed_at: null,
                bulk_send_id: null,
                source_kind: 'standalone',
                retained_org_visible: true,
              },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'ca_webhooks_and_turnaround_health_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });

      assertExplicitSourceKindAllowlist(queries, 4);

      const whDelQuery = queries.find((q) => q.sql.toLowerCase().includes('webhook_deliveries_list'));
      expect(whDelQuery).toBeDefined();
      expect(whDelQuery!.sql.toLowerCase()).not.toContain('payload');
      expect(whDelQuery!.sql.toLowerCase()).not.toContain('envelopeid');
      expect(whDelQuery!.sql.toLowerCase()).not.toContain('webhookid');

      const whListQuery = queries.find((q) => q.sql.toLowerCase().includes('webhook_list'));
      expect(whListQuery).toBeDefined();
      expect(whListQuery!.sql.toLowerCase()).not.toContain("'url'");
      expect(whListQuery!.sql.toLowerCase()).not.toContain('secrethint');

      const caListQuery = queries.find((q) => q.sql.toLowerCase().includes('ca_connection_list'));
      expect(caListQuery).toBeDefined();
      expect(caListQuery!.sql.toLowerCase()).not.toContain('certref');
      expect(caListQuery!.sql.toLowerCase()).not.toContain("'label'");

      expect(res.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
      if (res.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
        expect(res.pack.ca.liveCaEnabled).toBe(false);
        expect(res.pack.ca.connections).toMatchObject({
          totalCount: 3,
          activeCount: 2,
          disabledCount: 1,
          sandboxCount: 1,
          liveProviderCount: 2,
          liveCaGatedCount: 2,
          testedWorksCount: 1,
          failingTestCount: 1,
          untestedCount: 1,
        });
        expect(res.pack.ca.requests).toEqual({
          pendingCount: 1,
          stalledOver48hCount: 1,
          signedCount: 1,
          rejectedCount: 0,
          expiredCount: 0,
          failedCount: 1,
          maxPendingHours: 60,
          truncated: false,
        });
        expect(res.pack.webhooks).toEqual({
          totalEndpointsCount: 3,
          enabledEndpointsCount: 2,
          disabledEndpointsCount: 1,
          pausedFailingEndpointsCount: 1,
          endpointsWithFailuresCount: 2,
          maxConsecutiveFailures: 10,
          sampledDeliveriesCount: 7,
          queuedCount: 1,
          sentCount: 1,
          failedCount: 4,
          droppedCount: 1,
          failureRatePct: '80.0',
          httpStatusBuckets: { s4xx: 1, s429: 1, s5xx: 1, otherOrNetwork: 1 },
          deliveriesTruncated: false,
        });
        expect(res.pack.turnaround.window30d).toMatchObject({
          sentCount: 2,
          completedCount: 1,
          completionRatePct: '50.0',
          medianTurnaroundHours: '12.0',
          avgTurnaroundHours: '12.0',
        });
        expect(res.pack.turnaround.stuckViewed48hCount).toBe(2);
        expect(res.pack.healthFlags).toEqual([
          'ca_live_gated',
          'ca_test_failing',
          'ca_request_stalled_48h',
          'ca_request_failed',
          'webhook_endpoint_paused',
          'webhook_failing_consecutive',
          'webhook_http_429',
          'webhook_http_5xx',
          'webhook_http_4xx',
          'webhook_network_error',
          'turnaround_stuck_viewed_48h',
        ]);
      }

      expect(res.draftTasks.map((t) => t.key)).toEqual([
        'sign.ca_health_review',
        'sign.webhook_failures_review',
        'sign.turnaround_bottleneck_review',
      ]);
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not flag webhook deliveriesTruncated when 100 rows already span past the 30d window (#14301)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
    try {
      const { trx } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) return { rows: [{ whole_org: true }] };
        if (s.includes('webhook_deliveries_list')) {
          return {
            rows: Array.from({ length: 100 }, (_, i) => ({
              status: 'sent',
              last_code: 200,
              created_at: i === 99 ? '2026-11-01T00:00:00.000Z' : '2026-12-29T00:00:00.000Z',
            })),
          };
        }
        if (s.includes('webhook_list')) {
          return { rows: [{ enabled: true, paused_reason: null, consecutive_failures: 1 }] };
        }
        if (s.includes('count(*)')) return { rows: [{ cnt: '0' }] };
        return { rows: [] };
      });
      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'ca_webhooks_and_turnaround_health_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });
      expect(res.pack.kind).toBe('ca_webhooks_and_turnaround_health_pack');
      if (res.pack.kind === 'ca_webhooks_and_turnaround_health_pack') {
        expect(res.pack.webhooks.deliveriesTruncated).toBe(false);
        expect(res.pack.webhooks.sentCount).toBe(99);
      }
      const whTask = res.draftTasks.find((t) => t.key === 'sign.webhook_failures_review');
      expect(whTask?.titleEn).toContain('1 endpoint(s) with consecutive failures');
    } finally {
      vi.useRealTimers();
    }
  });

  it('aggregates vault_seal_and_scheduled_send_health_pack with defense-in-depth exclusion and zero seal secrets (#14337)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
    try {
      const { trx, queries } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) return { rows: [{ whole_org: true }] };
        if (s.includes('from "ludy_sign"."org_seal_config"')) {
          return {
            rows: [
              {
                mode: 'csc',
                enabled: true,
                cert_valid_until: '2027-01-10T12:00:00.000Z',
              },
            ],
          };
        }
        if (s.includes('latest_failed')) {
          return {
            rows: [
              {
                source_kind: 'standalone',
                retained_org_visible: null,
                occurred_at: '2026-12-29T00:00:00.000Z',
                error_code: 'SIGN_SCHEDULE_MISSED',
                scheduled_for: '2026-12-27T00:00:00.000Z',
              },
              {
                source_kind: 'standalone',
                retained_org_visible: null,
                occurred_at: '2026-12-29T06:00:00.000Z',
                error_code: 'SIGN_SCHEDULE_CONTENT_CHANGED',
                scheduled_for: '2026-12-29T05:00:00.000Z',
              },
              {
                source_kind: 'hr_contract',
                retained_org_visible: null,
                occurred_at: '2026-12-29T00:00:00.000Z',
                error_code: 'SIGN_SCHEDULE_MISSED',
                scheduled_for: '2026-12-25T00:00:00.000Z',
              },
            ],
          };
        }
        if (s.includes('"scheduled_send_at"')) {
          return {
            rows: [
              { scheduled_send_at: '2026-12-28T00:00:00.000Z', source_kind: 'standalone', retained_org_visible: true },
              { scheduled_send_at: '2026-12-29T00:00:00.000Z', source_kind: 'hr_contract', retained_org_visible: true },
              { scheduled_send_at: '2026-12-29T00:00:00.000Z', source_kind: 'standalone', retained_org_visible: false },
              { scheduled_send_at: '2026-12-30T06:00:00.000Z', source_kind: 'crm_quote', retained_org_visible: null },
              { scheduled_send_at: '2027-01-02T12:00:00.000Z', source_kind: 'standalone', retained_org_visible: null },
              { scheduled_send_at: '2027-01-10T12:00:00.000Z', source_kind: 'standalone', retained_org_visible: null },
              { scheduled_send_at: '2027-01-20T12:00:00.000Z', source_kind: 'standalone', retained_org_visible: null },
              { scheduled_send_at: '2027-02-15T12:00:00.000Z', source_kind: 'standalone', retained_org_visible: null },
            ],
          };
        }
        if (s.includes('group by "e"."status", "e"."source_kind", "e"."retained_org_visible"')) {
          return {
            rows: [
              { status: 'completed', source_kind: 'standalone', retained_org_visible: null, count: '2' },
              { status: 'sent', source_kind: 'crm_quote', retained_org_visible: null, count: '1' },
              { status: 'completed', source_kind: 'hr_contract', retained_org_visible: null, count: '9' },
              { status: 'completed', source_kind: 'meeting_minutes', retained_org_visible: false, count: '5' },
              { status: 'draft', source_kind: 'standalone', retained_org_visible: false, count: '4' },
              { status: 'draft', source_kind: 'unknown_future_kind', retained_org_visible: null, count: '3' },
            ],
          };
        }
        if (s.includes('sum_value') && s.includes('"bucket"')) {
          return {
            rows: [
              { bucket: 'overdue', currency: 'VND', source_kind: 'standalone', retained_org_visible: null, sum_value: '1000000', contract_count: '1', valued_count: '1' },
              { bucket: 'within30', currency: 'VND', source_kind: 'crm_quote', retained_org_visible: null, sum_value: '2000000', contract_count: '1', valued_count: '1' },
              { bucket: 'within30', currency: 'VND', source_kind: 'hr_contract', retained_org_visible: null, sum_value: '99999999', contract_count: '1', valued_count: '1' },
            ],
          };
        }
        if (s.includes('sum_value')) {
          return {
            rows: [
              { status: 'completed', currency: 'VND', source_kind: 'standalone', retained_org_visible: null, sum_value: '3000000', contract_count: '2' },
              { status: 'completed', currency: 'VND', source_kind: 'hr_contract', retained_org_visible: null, sum_value: '88888888', contract_count: '1' },
            ],
          };
        }
        if (s.includes('open_risk_envelopes')) {
          return {
            rows: [
              { source_kind: 'standalone', retained_org_visible: null, open_risk_envelopes: '1', fail_findings: '1', warn_findings: '2' },
              { source_kind: 'meeting_minutes', retained_org_visible: false, open_risk_envelopes: '7', fail_findings: '7', warn_findings: '0' },
            ],
          };
        }
        if (s.includes('"kc"."status"')) {
          return {
            rows: [
              { status: 'mismatch', source_kind: 'standalone', retained_org_visible: null, count: '1' },
              { status: 'needs_review', source_kind: 'standalone', retained_org_visible: null, count: '1' },
              { status: 'mismatch', source_kind: 'hr_contract', retained_org_visible: null, count: '9' },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'vault_seal_and_scheduled_send_health_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });

      const sealQueries = queries.filter((q) => q.sql.toLowerCase().includes('org_seal_config'));
      expect(sealQueries).toHaveLength(1);
      const sealSql = sealQueries[0]!.sql.toLowerCase();
      for (const forbidden of [
        'cert_serial',
        'cert_subject',
        'cert_issuer',
        'credential_ciphertext',
        'credential_key_id',
        'credential_hint',
        'csc_base_url',
        'csc_credential_id',
        'label',
      ]) {
        expect(sealSql).not.toContain(forbidden);
      }

      expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
      if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
        expect(res.pack.vault.totalEnvelopes).toBe(3);
        expect(res.pack.vault.statusCounts).toEqual({
          activeCount: 1,
          completedCount: 2,
          draftCount: 0,
          closedCount: 0,
        });
        expect(res.pack.vault.currencyTotals).toEqual([
          {
            currency: 'VND',
            totalValue: '3000000',
            activeValue: '0',
            completedValue: '3000000',
            totalCount: 2,
            activeCount: 0,
            completedCount: 2,
          },
        ]);
        expect(res.pack.vault.expiring.overdueExpired.count).toBe(1);
        expect(res.pack.vault.expiring.within30Days.count).toBe(1);
        expect(res.pack.vault.risks).toEqual({
          playbookOpenRiskEnvelopes: 1,
          playbookFailFindings: 1,
          playbookWarnFindings: 2,
          kycPendingCount: 0,
          kycMismatchCount: 1,
          kycNeedsReviewCount: 1,
        });
        expect(res.pack.seal).toEqual({
          mode: 'csc',
          enabled: true,
          expiryStatus: 'expiring_soon',
          daysUntilExpiry: 11,
        });
        expect(res.pack.scheduledSend).toEqual({
          totalScheduledCount: 7,
          dueNowCount: 1,
          missedCount: 2,
          failedOtherCount: 1,
          upcomingCount: 4,
          oldestMissedHours: 84,
          ageBuckets: {
            missed: 2,
            dueNow: 1,
            d0_7: 1,
            d8_14: 1,
            d15_30: 1,
            d31_plus: 1,
          },
          truncated: false,
        });
        expect(res.pack.healthFlags).toEqual([
          'vault_expiring_overdue',
          'vault_expiring_30d',
          'vault_playbook_risks',
          'vault_kyc_mismatch',
          'vault_kyc_needs_review',
          'seal_cert_expiring_soon',
          'scheduled_send_missed',
          'scheduled_send_failed',
          'scheduled_send_due_now',
        ]);
      }

      expect(res.draftTasks.map((t) => t.key)).toEqual([
        'sign.seal_cert_renewal_review',
        'sign.scheduled_send_missed_review',
        'sign.vault_risk_review',
      ]);
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets vault_seal_and_scheduled_send_health_pack self-signed flag when disabled and flags >8 currencies (#14337)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T12:00:00.000Z'));
    try {
      const currencies = ['VND', 'USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CAD', 'SGD', 'CHF'];
      const { trx } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) return { rows: [{ whole_org: true }] };
        if (s.includes('sum_value') && !s.includes('"bucket"')) {
          return {
            rows: currencies.map((currency) => ({
              status: 'completed',
              currency,
              source_kind: 'standalone',
              retained_org_visible: null,
              sum_value: '100',
              contract_count: '1',
            })),
          };
        }
        return { rows: [] };
      });
      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'vault_seal_and_scheduled_send_health_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'vi',
        taintedAiInput: false,
      });
      expect(res.pack.kind).toBe('vault_seal_and_scheduled_send_health_pack');
      if (res.pack.kind === 'vault_seal_and_scheduled_send_health_pack') {
        expect(res.pack.seal).toEqual({
          mode: 'self_signed',
          enabled: false,
          expiryStatus: 'none',
          daysUntilExpiry: null,
        });
        expect(res.pack.vault.currencyTotals).toHaveLength(8);
        expect(res.pack.vault.truncated).toBe(true);
        expect(res.pack.truncated).toBe(true);
        expect(res.pack.healthFlags).toEqual(['seal_byo_disabled_self_signed']);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('aggregates api_keys_templates_and_messaging_health_pack with decimal.js cost_vnd strings and zero secret/PII leaks (#14434)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-02T05:00:00.000Z'));
    try {
      const { trx, queries } = createFakeTrx((compiled) => {
        const s = compiled.sql.toLowerCase();
        if (s.includes('ctx_le_scope')) return { rows: [{ whole_org: true }] };
        if (s.includes('api_key_list')) {
          return {
            rows: [
              // Active fresh key with sign:draft
              {
                has_draft_scope: true,
                has_send_scope: false,
                expires_at: '2027-06-01T00:00:00.000Z',
                revoked_at: null,
                last_used_at: '2027-01-01T00:00:00.000Z',
                created_at: '2026-12-01T00:00:00.000Z',
              },
              // Active expiring within 30d + unused >90d (sign:send without sign:draft)
              {
                has_draft_scope: false,
                has_send_scope: true,
                expires_at: '2027-01-15T00:00:00.000Z',
                revoked_at: null,
                last_used_at: null,
                created_at: '2026-09-01T00:00:00.000Z',
              },
              // Expired not revoked (must NOT count in activeCount, draftScopeEnabledCount, or sendScopeEnabledCount)
              {
                has_draft_scope: true,
                has_send_scope: true,
                expires_at: '2026-12-31T00:00:00.000Z',
                revoked_at: null,
                last_used_at: '2026-12-20T00:00:00.000Z',
                created_at: '2026-06-01T00:00:00.000Z',
              },
              // Revoked key
              {
                has_draft_scope: true,
                has_send_scope: true,
                expires_at: '2027-06-01T00:00:00.000Z',
                revoked_at: '2026-12-10T00:00:00.000Z',
                last_used_at: '2026-12-05T00:00:00.000Z',
                created_at: '2026-05-01T00:00:00.000Z',
              },
            ],
          };
        }
        if (s.includes('template_direct_link_enabled')) {
          return {
            rows: [
              {
                active_count: 2,
                draft_count: 1,
                archived_count: 3,
                pending_inspect_count: 1,
                failed_inspect_count: 1,
                direct_link_enabled_count: 1,
              },
            ],
          };
        }
        if (s.includes('template_catalog_source')) {
          return {
            rows: [
              {
                total_count: 3,
                enabled_count: 2,
                disabled_count: 1,
                missing_credential_count: 1,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."messaging_settings"')) {
          return {
            rows: [
              {
                zns_enabled: true,
                sms_enabled: true,
                zns_monthly_cap_vnd: '500000.0000',
                sms_monthly_cap: 100,
              },
            ],
          };
        }
        if (s.includes('from "ludy_sign"."messaging_delivery"')) {
          return {
            rows: [
              // Decimal precision check (0.1 + 0.2 = 0.3000 exact via decimal.js)
              {
                channel: 'zns',
                status: 'sent',
                source_kind: 'standalone',
                retained_org_visible: null,
                cnt: '1',
                cost_sum: '0.1000',
              },
              {
                channel: 'zns',
                status: 'sent',
                source_kind: 'crm_quote',
                retained_org_visible: null,
                cnt: '1',
                cost_sum: '0.2000',
              },
              {
                channel: 'zns',
                status: 'failed',
                source_kind: 'standalone',
                retained_org_visible: null,
                cnt: '1',
                cost_sum: '250.0000',
              },
              {
                channel: 'sms',
                status: 'unknown',
                source_kind: 'standalone',
                retained_org_visible: null,
                cnt: '2',
                cost_sum: '700.5000',
              },
              // Defense-in-depth confidential rows MUST be ignored in JS too.
              {
                channel: 'zns',
                status: 'sent',
                source_kind: 'hr_contract',
                retained_org_visible: null,
                cnt: '9',
                cost_sum: '99999.0000',
              },
              {
                channel: 'sms',
                status: 'failed',
                source_kind: 'meeting_minutes',
                retained_org_visible: false,
                cnt: '7',
                cost_sum: '77777.0000',
              },
              {
                channel: 'zns',
                status: 'unknown',
                source_kind: 'standalone',
                retained_org_visible: false,
                cnt: '5',
                cost_sum: '55555.0000',
              },
            ],
          };
        }
        return { rows: [] };
      });

      const res = await signVyOpsDispatch.handler(makeOwnerCommandCtx(trx), {
        kind: 'api_keys_templates_and_messaging_health_pack',
        windowDays: 30,
        horizonDays: 30,
        stageTasks: false,
        language: 'en',
        taintedAiInput: false,
      });

      // Verify zero secret/PII columns queried on api_key_list, template_catalog_source, messaging_settings, messaging_delivery.
      const keySql = queries.find((q) => q.sql.toLowerCase().includes('api_key_list'))!.sql.toLowerCase();
      for (const forbidden of ['keyprefix', 'key_prefix', 'key_sha256', 'createdby', 'created_by', "'name'", "'id'"]) {
        expect(keySql).not.toContain(forbidden);
      }
      const catalogSql = queries.find((q) => q.sql.toLowerCase().includes('template_catalog_source'))!.sql.toLowerCase();
      for (const forbidden of ['base_url', 'credential_hint', 'select "name"', '"name",']) {
        expect(catalogSql).not.toContain(forbidden);
      }
      const deliverySql = queries.find((q) => q.sql.toLowerCase().includes('messaging_delivery'))!.sql.toLowerCase();
      for (const forbidden of ['provider_msg_id', 'error_code', 'phone', 'otp_id', 'signer_id']) {
        expect(deliverySql).not.toContain(forbidden);
      }
      expect(deliverySql).toContain('inner join "ludy_sign"."envelope"');
      expect(deliverySql).toContain('retained_org_visible is distinct from false');

      expect(res.pack.kind).toBe('api_keys_templates_and_messaging_health_pack');
      if (res.pack.kind === 'api_keys_templates_and_messaging_health_pack') {
        expect(res.pack.apiKeys).toEqual({
          activeCount: 2,
          expiringWithin30dCount: 1,
          expiredNotRevokedCount: 1,
          staleUnused90dCount: 1,
          revokedCount: 1,
          draftScopeEnabledCount: 1,
          sendScopeEnabledCount: 1,
        });
        expect(res.pack.templates).toEqual({
          activeCount: 2,
          draftCount: 1,
          archivedCount: 3,
          pendingInspectCount: 1,
          failedInspectCount: 1,
          directLinkEnabledCount: 1,
        });
        expect(res.pack.templateCatalog).toEqual({
          totalCount: 3,
          enabledCount: 2,
          disabledCount: 1,
          missingCredentialCount: 1,
        });
        expect(res.pack.messaging).toEqual({
          monthKey: '2027-01',
          znsEnabled: true,
          smsEnabled: true,
          znsMonthlyCapVnd: '500000.0000',
          smsMonthlyCap: 100,
          totalDeliveriesCount: 5,
          totalCostVnd: '950.8000',
          spentCostVnd: '700.8000',
          zns: {
            totalCount: 3,
            statusCounts: { queued: 0, claimed: 0, sent: 2, failed: 1, unknown: 0 },
            totalCostVnd: '250.3000',
            spentCostVnd: '0.3000',
          },
          sms: {
            totalCount: 2,
            statusCounts: { queued: 0, claimed: 0, sent: 0, failed: 0, unknown: 2 },
            totalCostVnd: '700.5000',
            spentCostVnd: '700.5000',
          },
        });
        expect(res.pack.healthFlags).toEqual([
          'api_key_expired_not_revoked',
          'api_key_expiring_30d',
          'api_key_stale_unused_90d',
          'template_failed_inspect',
          'template_pending_inspect',
          'messaging_zns_enabled',
          'messaging_sms_enabled',
          'messaging_delivery_failed',
          'messaging_delivery_unknown',
        ]);
      }

      expect(res.draftTasks.map((t) => t.key)).toEqual([
        'sign.api_keys_hygiene_review',
        'sign.templates_catalog_review',
        'sign.messaging_delivery_review',
      ]);
      expect(res.autoSent).toBe(0);
      expect(res.autoSigned).toBe(0);
      expect(res.tokensMinted).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
