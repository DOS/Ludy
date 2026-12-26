// SPDX-License-Identifier: AGPL-3.0-only
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type Transaction } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import type { CommandContext } from '@ludy/kernel-runtime';
import {
  computeHomeBlockEligibility,
  createEntitlementsReader,
  homeLayoutGetQuery,
  homeLayoutSaveCommand,
  mergeHomeLayout,
  mergeSavedBlocks,
} from '../src/home-layout.ts';

function createCapturingTrx(events: string[]) {
  const baseDriver = new DummyDriver();
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        ...baseDriver,
        init: async () => undefined,
        acquireConnection: async () => ({
          executeQuery: async <R>(compiledQuery: CompiledQuery) => {
            const sql = compiledQuery.sql.toLowerCase();
            if (sql.includes('delete from "ludy_kernel"."member_home_layout"')) {
              events.push('delete_layout');
            } else if (sql.includes('insert into "ludy_kernel"."member_home_layout"')) {
              events.push('upsert_layout');
            } else if (sql.includes('from "ludy_kernel"."member_home_layout"')) {
              events.push('select_layout');
            }
            return { rows: [] as R[] };
          },
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: async () => undefined,
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        releaseConnection: async () => undefined,
        destroy: async () => undefined,
      }),
    },
  });
  return db as unknown as Transaction<Database>;
}

function createFakeCtx(events: string[]): {
  ctx: CommandContext;
  audits: unknown[];
  emitted: Array<{ type: string; payload: unknown }>;
} {
  const audits: unknown[] = [];
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const ctx: CommandContext = {
    trx: createCapturingTrx(events),
    orgId: '00000000-0000-4000-8000-000000000001',
    actor: { type: 'user', userId: '00000000-0000-4000-8000-000000000002', aal: 'aal1' },
    role: 'owner',
    commandId: '00000000-0000-4000-8000-000000000003',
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
    emit: async (type, payload) => {
      emitted.push({ type, payload });
      return '00000000-0000-4000-8000-000000000004';
    },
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
    query: async () => {
      throw new Error('unexpected nested query');
    },
    numbering: {} as CommandContext['numbering'],
  };
  return { ctx, audits, emitted };
}

const allModulesOn = () => true;

describe('home-layout eligibility and merging', () => {
  it('computes Role x Enabled-App defaults accurately', () => {
    const owner = computeHomeBlockEligibility({ role: 'owner', permissions: new Set(), roleKeys: new Set(), isModuleOn: allModulesOn });
    expect(owner.map((b) => [b.id, b.moduleEnabled, b.permitted, b.defaultVisible])).toEqual([
      ['finance_tax_deadlines', true, true, true],
      ['finance_approvals', true, true, true],
      ['teamwork_my_work', true, true, true],
      ['engage_pipeline', true, true, true],
      ['hr_pending', true, true, true],
      ['esign_pending', true, true, true],
    ]);

    const plainMember = computeHomeBlockEligibility({ role: 'member', permissions: new Set(), roleKeys: new Set(['crm.sales']), isModuleOn: allModulesOn });
    expect(plainMember.map((b) => [b.id, b.permitted, b.defaultVisible])).toEqual([
      ['finance_tax_deadlines', true, false],
      ['finance_approvals', false, false],
      ['teamwork_my_work', true, true],
      ['engage_pipeline', true, true],
      ['hr_pending', true, true],
      ['esign_pending', true, true],
    ]);

    const financeMember = computeHomeBlockEligibility({ role: 'member', permissions: new Set(), roleKeys: new Set(['finance.accountant']), isModuleOn: allModulesOn });
    expect(financeMember.find((b) => b.id === 'finance_tax_deadlines')).toMatchObject({ permitted: true, defaultVisible: true });
    expect(financeMember.find((b) => b.id === 'finance_approvals')).toMatchObject({ permitted: true, defaultVisible: true });

    const financeViewerMember = computeHomeBlockEligibility({ role: 'member', permissions: new Set(), roleKeys: new Set(['finance.viewer']), isModuleOn: allModulesOn });
    expect(financeViewerMember.find((b) => b.id === 'finance_tax_deadlines')).toMatchObject({ permitted: true, defaultVisible: true });
    expect(financeViewerMember.find((b) => b.id === 'finance_approvals')).toMatchObject({ permitted: false, defaultVisible: false });

    const viewerNotesOn = computeHomeBlockEligibility({ role: 'viewer', permissions: new Set(), roleKeys: new Set(), isModuleOn: allModulesOn });
    expect(viewerNotesOn.filter((b) => b.moduleEnabled && b.permitted).map((b) => b.id)).toEqual(['teamwork_my_work']);

    const viewerNotesOff = computeHomeBlockEligibility({ role: 'viewer', permissions: new Set(), roleKeys: new Set(), isModuleOn: (m) => m !== 'notes' });
    expect(viewerNotesOff.filter((b) => b.moduleEnabled && b.permitted)).toEqual([]);
  });

  it('merges saved preference, filters disabled/unpermitted blocks, and appends newly eligible defaults', () => {
    const eligibility = computeHomeBlockEligibility({
      role: 'member',
      permissions: new Set(['finance.proposal.approve']),
      roleKeys: new Set(),
      isModuleOn: (m) => m !== 'hr',
    });
    const merged = mergeHomeLayout(eligibility, {
      v: 1,
      blocks: [
        { id: 'hr_pending', visible: true },
        { id: 'esign_pending', visible: false },
        { id: 'finance_approvals', visible: true },
      ],
    });
    expect(merged.customized).toBe(true);
    expect(merged.blocks.map((b) => [b.id, b.visible])).toEqual([
      ['esign_pending', false],
      ['finance_approvals', true],
      ['finance_tax_deadlines', true],
      ['teamwork_my_work', true],
      ['engage_pipeline', true],
    ]);
    expect(merged.defaults.map((b) => b.id)).toEqual([
      'finance_tax_deadlines',
      'finance_approvals',
      'teamwork_my_work',
      'engage_pipeline',
      'esign_pending',
    ]);
  });

  afterEach(() => vi.useRealTimers());

  it('preserves saved visibility and anchor placement for disabled or concurrently re-enabled unedited blocks', () => {
    const stored = mergeSavedBlocks(
      [
        { id: 'hr_pending', visible: false },
        { id: 'teamwork_my_work', visible: true },
        { id: 'engage_pipeline', visible: true },
        { id: 'esign_pending', visible: true },
      ],
      {
        v: 1,
        blocks: [
          { id: 'finance_approvals', visible: false },
          { id: 'teamwork_my_work', visible: true },
          { id: 'finance_tax_deadlines', visible: false },
          { id: 'hr_pending', visible: true },
          { id: 'engage_pipeline', visible: true },
          { id: 'esign_pending', visible: true },
        ],
      },
    );
    expect(stored).toEqual([
      { id: 'finance_approvals', visible: false },
      { id: 'hr_pending', visible: false },
      { id: 'teamwork_my_work', visible: true },
      { id: 'finance_tax_deadlines', visible: false },
      { id: 'engage_pipeline', visible: true },
      { id: 'esign_pending', visible: true },
    ]);
  });

  it('caches billing entitlements and falls back to last known answer or full on errors/timeouts', async () => {
    vi.useFakeTimers();
    let now = 100_000;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const port = vi
        .fn<(_: string) => Promise<readonly string[]>>()
        .mockRejectedValueOnce(new Error('billing down'))
        .mockResolvedValueOnce(['notes'])
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(['finance', 'hr']);

      const read = createEntitlementsReader(port, () => now);

      // Initial outage falls back to ['full'] and caches negative result for 10s.
      expect(await read('org-1')).toEqual(['full']);
      now += 5_000;
      expect(await read('org-1')).toEqual(['full']);
      expect(port).toHaveBeenCalledTimes(1);

      // After 10s retry window, reads fresh answer and caches for 60s.
      now += 6_000;
      expect(await read('org-1')).toEqual(['notes']);
      now += 30_000;
      expect(await read('org-1')).toEqual(['notes']);
      expect(port).toHaveBeenCalledTimes(2);

      // After 60s TTL, a hanging port times out at 3s and falls back to last cached answer (['notes']).
      now += 31_000;
      const pending = read('org-1');
      await vi.advanceTimersByTimeAsync(3_000);
      now += 3_000;
      expect(await pending).toEqual(['notes']);
      expect(port).toHaveBeenCalledTimes(3);

      // After 10s retry window, recovers fresh entitlements.
      now += 11_000;
      expect(await read('org-1')).toEqual(['finance', 'hr']);
      expect(port).toHaveBeenCalledTimes(4);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('loads entitlements before DELETE on reset: true and skips redundant member_home_layout SELECT', async () => {
    const events: string[] = [];
    const port = vi.fn(async () => {
      events.push('entitlements');
      return ['notes', 'hr'];
    });
    const entitlementsReader = createEntitlementsReader(port);
    const save = homeLayoutSaveCommand({
      apps: {
        deployment: ['kernel', 'finance', 'notes', 'hr'],
        entitlements: port,
        entitlementsReader,
      },
    });
    const { ctx, audits, emitted } = createFakeCtx(events);

    const view = await save.handler(ctx, { reset: true });
    expect(events).toEqual(['entitlements', 'delete_layout']);
    expect(audits).toEqual([{ reset: true, blockCount: 0 }]);
    expect(emitted).toEqual([
      {
        type: 'kernel.member.home_layout_updated',
        payload: { userId: '00000000-0000-4000-8000-000000000002', reset: true, blockCount: 0 },
      },
    ]);
    expect(view.customized).toBe(false);
    expect(view.blocks.map((b) => b.id)).toEqual(['teamwork_my_work', 'hr_pending']);
    expect(view.defaults).toEqual(view.blocks);
  });

  it('shares one entitlementsReader cache between homeLayoutGetQuery and homeLayoutSaveCommand', async () => {
    const port = vi
      .fn<(_: string) => Promise<readonly string[]>>()
      .mockResolvedValueOnce(['notes'])
      .mockResolvedValueOnce(['finance', 'notes', 'hr']);
    const sharedReader = createEntitlementsReader(port);
    const apps = {
      deployment: ['kernel', 'finance', 'notes', 'hr'],
      entitlements: port,
      entitlementsReader: sharedReader,
    };
    const get = homeLayoutGetQuery({ apps });
    const save = homeLayoutSaveCommand({ apps });

    const { ctx } = createFakeCtx([]);
    const before = await get.handler(ctx, {});
    expect(before.blocks.map((b) => b.id)).toEqual(['teamwork_my_work']);

    const afterSave = await save.handler(ctx, { blocks: [{ id: 'teamwork_my_work', visible: false }] });
    expect(afterSave.blocks.map((b) => [b.id, b.visible])).toEqual([['teamwork_my_work', false]]);

    const afterReset = await save.handler(ctx, { reset: true });
    expect(afterReset.blocks.map((b) => b.id)).toEqual(['teamwork_my_work']);
    expect(port).toHaveBeenCalledTimes(1);
  });
});
