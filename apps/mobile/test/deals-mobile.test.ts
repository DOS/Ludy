// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile CRM Deals Pipeline model, exact BigInt decimal totals, tenant cache, RPC actions, and i18n/UX invariants (issue #13112, Wave J5).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import {
  createDealAction,
  loadDealDetail,
  loadDealsPipeline,
  moveDealStageAction,
  submitDealQuickNote,
} from '../src/screens/deals/actions.ts';
import { createDealsCache } from '../src/screens/deals/cache.ts';
import { DEALS_MESSAGES_EN, DEALS_MESSAGES_VI } from '../src/screens/deals/i18n-deals.ts';
import {
  buildDealDetailWebPath,
  buildDealsListWebPath,
  filterActiveOpenStages,
  filterDeals,
  foldVietnameseText,
  formatCurrencyTotals,
  groupDealsByStage,
  isValidIsoDate,
  mergeDealPages,
  resolveDealStageName,
  sumDealsByCurrency,
  sumDecimalAmountsExact,
  validateDealCreateInput,
  validateDealMoveInput,
  validateDealQuickNoteInput,
  type DealRecord,
  type PipelineStageRecord,
} from '../src/screens/deals/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

const PIPELINE_1 = '11111111-1111-4111-8111-111111111100';
const PIPELINE_2 = '11111111-1111-4111-8111-111111111199';
const STAGE_OPEN_1 = '11111111-1111-4111-8111-111111111101';
const STAGE_OPEN_2 = '11111111-1111-4111-8111-111111111102';
const STAGE_WON = '11111111-1111-4111-8111-111111111103';
const STAGE_LOST = '11111111-1111-4111-8111-111111111104';
const DEAL_1 = '22222222-2222-4222-8222-222222222201';
const DEAL_2 = '22222222-2222-4222-8222-222222222202';
const DEAL_3 = '22222222-2222-4222-8222-222222222203';
const PARTY_1 = '33333333-3333-4333-8333-333333333301';

function makeStages(): PipelineStageRecord[] {
  return [
    { id: STAGE_OPEN_1, pipelineId: PIPELINE_1, name: 'Tiếp nhận', position: 1, kind: 'open', winProbability: 20 },
    { id: STAGE_OPEN_2, pipelineId: PIPELINE_1, name: 'Báo giá', position: 2, kind: 'open', winProbability: 50 },
    { id: STAGE_WON, pipelineId: PIPELINE_1, name: 'Thắng', position: 3, kind: 'won', winProbability: 100 },
    { id: STAGE_LOST, pipelineId: PIPELINE_1, name: 'Thua', position: 4, kind: 'lost', winProbability: 0 },
  ] as unknown as PipelineStageRecord[];
}

function makeDeal(overrides: Partial<DealRecord> = {}): DealRecord {
  return {
    id: DEAL_1,
    pipelineId: PIPELINE_1,
    partyId: PARTY_1,
    partyName: 'Công ty TNHH Minh An',
    title: 'Gói bảo trì máy lạnh 12 tháng',
    stageId: STAGE_OPEN_1,
    stageKind: 'open',
    amount: '15000000',
    currency: 'VND',
    expectedClose: '2026-12-30',
    ownerUserId: null,
    version: 1,
    lostReason: null,
    followUp: null,
    actorOrigin: 'human',
    tainted: false,
    updatedAt: '2026-12-20T09:00:00Z',
    createdAt: '2026-12-10T09:00:00Z',
    ...overrides,
  } as unknown as DealRecord;
}

describe('Mobile Deals Pipeline model & exact decimal arithmetic', () => {
  it('folds Vietnamese diacritics and đ/Đ for accent-insensitive filtering', () => {
    expect(foldVietnameseText('Đồng Hồ Minh Đức')).toBe('dong ho minh duc');

    const deals = [
      makeDeal({ id: DEAL_1, title: 'Đơn hàng máy lọc nước', partyName: 'Nguyễn Thị Hương', stageId: STAGE_OPEN_1, stageKind: 'open' }),
      makeDeal({ id: DEAL_2, title: 'Gói tư vấn thuế', partyName: 'Công ty Ánh Dương', stageId: STAGE_WON, stageKind: 'won' }),
    ];

    expect(filterDeals(deals, { statusFilter: 'open', searchQuery: 'may loc' }).map((d) => d.id)).toEqual([DEAL_1]);
    expect(filterDeals(deals, { statusFilter: 'all', searchQuery: 'anh duong' }).map((d) => d.id)).toEqual([DEAL_2]);
    expect(filterDeals(deals, { statusFilter: 'all', stageId: STAGE_WON }).map((d) => d.id)).toEqual([DEAL_2]);
  });

  it('sums decimal strings via exact BigInt without floating point drift or cross-currency mixing', () => {
    expect(sumDecimalAmountsExact(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalAmountsExact(['9007199254740993.01', '1.99'])).toBe('9007199254740995');
    expect(sumDecimalAmountsExact(['12500000', '7500000'])).toBe('20000000');
    expect(sumDecimalAmountsExact([])).toBe('0');
    expect(sumDecimalAmountsExact(['12.50', 'not-a-number'])).toBeNull();

    const grouped = sumDealsByCurrency([
      { amount: '15000000', currency: 'VND' },
      { amount: '2500000', currency: 'vnd' },
      { amount: '1200.50', currency: 'USD' },
      { amount: '0.50', currency: 'USD' },
    ]);
    expect(grouped).toEqual([
      { currency: 'VND', total: '17500000' },
      { currency: 'USD', total: '1201' },
    ]);
    expect(formatCurrencyTotals(grouped, 'vi')).toBe('17.500.000 ₫ | 1.201 USD');
  });

  it('groups deals by ordered stages with accurate counts and currency totals', () => {
    const stages = makeStages();
    const deals = [
      makeDeal({ id: DEAL_1, stageId: STAGE_OPEN_1, stageKind: 'open', amount: '10000000', currency: 'VND' }),
      makeDeal({ id: DEAL_2, stageId: STAGE_OPEN_1, stageKind: 'open', amount: '5000000', currency: 'VND' }),
      makeDeal({ id: DEAL_3, stageId: STAGE_WON, stageKind: 'won', amount: '500', currency: 'USD' }),
    ];

    const openGroups = groupDealsByStage(stages, deals, { statusFilter: 'open' });
    expect(openGroups.map((g) => g.stage.id)).toEqual([STAGE_OPEN_1, STAGE_OPEN_2]);
    expect(openGroups[0]?.count).toBe(2);
    expect(openGroups[0]?.totals).toEqual([{ currency: 'VND', total: '15000000' }]);
    expect(openGroups[1]?.count).toBe(0);

    // Multi-pipeline stages keep pipeline grouping instead of interleaving by position
    const secondPipelineStage = {
      id: '11111111-1111-4111-8111-111111111109',
      pipelineId: PIPELINE_2,
      name: 'B2B Lead',
      position: 1,
      kind: 'open',
      winProbability: 10,
    } as unknown as PipelineStageRecord;
    const multiGroups = groupDealsByStage([...stages, secondPipelineStage], deals, { statusFilter: 'open' });
    expect(multiGroups.map((g) => g.stage.id)).toEqual([
      STAGE_OPEN_1,
      STAGE_OPEN_2,
      secondPipelineStage.id,
    ]);

    // Create-deal stage options exclude archived pipelines while keeping active open stages ordered
    expect(
      filterActiveOpenStages([...stages, secondPipelineStage], [PIPELINE_1]).map((s) => s.id),
    ).toEqual([STAGE_OPEN_1, STAGE_OPEN_2]);
    expect(
      filterActiveOpenStages([...stages, secondPipelineStage], [PIPELINE_2, PIPELINE_1]).map((s) => s.id),
    ).toEqual([secondPipelineStage.id, STAGE_OPEN_1, STAGE_OPEN_2]);
    expect(filterActiveOpenStages([...stages, secondPipelineStage], [])).toEqual([]);
    expect(
      filterActiveOpenStages([...stages, secondPipelineStage], null).map((s) => s.id),
    ).toEqual([STAGE_OPEN_1, STAGE_OPEN_2, secondPipelineStage.id]);

    expect(mergeDealPages([{ items: [deals[0]!, deals[1]!], next: null }, { items: [deals[1]!, deals[2]!], next: null }]).map((d) => d.id)).toEqual([
      DEAL_1,
      DEAL_2,
      DEAL_3,
    ]);
    expect(resolveDealStageName(STAGE_OPEN_2, 'open', stages, 'vi')).toBe('Báo giá');
    expect(resolveDealStageName('unknown', 'lost', stages, 'en')).toBe('Lost');
  });

  it('validates deal create, stage move, quick note inputs, dates, and safe web paths', () => {
    expect(isValidIsoDate('2026-02-28')).toBe(true);
    expect(isValidIsoDate('2026-02-29')).toBe(false);
    expect(isValidIsoDate('2024-02-29')).toBe(true);

    expect(
      validateDealCreateInput({
        partyId: null,
        title: 'Test',
        amount: '1000000',
        expectedClose: '',
      }),
    ).toEqual({ ok: false, reason: 'missing-party' });

    expect(
      validateDealCreateInput({
        partyId: PARTY_1,
        title: 'Hợp đồng thiết kế',
        amount: '100,50',
        expectedClose: '',
      }),
    ).toEqual({ ok: false, reason: 'invalid-amount' });

    expect(
      validateDealCreateInput({
        partyId: PARTY_1,
        title: 'Hợp đồng thiết kế',
        amount: '25000000.50',
        expectedClose: '2026-12-31',
        stageId: STAGE_OPEN_1,
      }),
    ).toEqual({
      ok: true,
      partyId: PARTY_1,
      title: 'Hợp đồng thiết kế',
      amount: '25000000.50',
      expectedClose: '2026-12-31',
      stageId: STAGE_OPEN_1,
    });

    const stages = makeStages();
    expect(
      validateDealMoveInput({
        currentStageId: STAGE_OPEN_1,
        targetStage: stages[0],
        lostReason: '',
      }),
    ).toEqual({ ok: false, reason: 'same-stage' });

    expect(
      validateDealMoveInput({
        currentStageId: STAGE_OPEN_1,
        targetStage: stages[3],
        lostReason: 'Khách chọn nhà cung cấp khác',
      }),
    ).toEqual({
      ok: true,
      stageId: STAGE_LOST,
      lostReason: 'Khách chọn nhà cung cấp khác',
    });

    expect(
      validateDealQuickNoteInput({
        dealTitle: 'Gói bảo trì',
        title: '',
        body: 'Đã gọi xác nhận lịch khảo sát sáng thứ 2.',
        locale: 'vi',
      }),
    ).toEqual({
      ok: true,
      title: 'Ghi chú cơ hội: Gói bảo trì',
      summary: 'Đã gọi xác nhận lịch khảo sát sáng thứ 2.',
    });

    expect(buildDealsListWebPath()).toBe('/deals');
    expect(buildDealDetailWebPath(DEAL_1)).toBe(`/deals?deal=${DEAL_1}`);
    expect(buildDealDetailWebPath('../evil')).toBeNull();
  });
});

describe('Mobile Deals cache isolation & RPC actions', () => {
  it('isolates cached pipeline snapshots by server, org, and user and wipes on clear', async () => {
    const cache = createDealsCache(memoryStore());
    const stages = makeStages();
    const deal = makeDeal();

    const secondPipelineStage = {
      id: '11111111-1111-4111-8111-111111111109',
      pipelineId: PIPELINE_2,
      name: 'B2B Lead',
      position: 1,
      kind: 'open',
      winProbability: 10,
    } as unknown as PipelineStageRecord;

    await cache.upsertPipeline({
      serverUrl: SERVER,
      orgSlug: 'org-a',
      userId: 'user-1',
      savedAt: 1_700_000_000_000,
      stages: [...stages, secondPipelineStage],
      deals: [deal],
    });

    expect((await cache.load(SERVER, 'org-a', 'user-1'))?.deals).toHaveLength(1);
    expect(await cache.load(SERVER, 'org-b', 'user-1')).toBeNull();
    expect(await cache.load(SERVER, 'org-a', 'user-2')).toBeNull();

    // Upserting detail for pipeline 1 must keep pipeline 2's stages in the shared snapshot
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: 'org-a',
      userId: 'user-1',
      savedAt: 1_700_000_001_000,
      detail: { deal, stages, quotes: [], orders: [] },
    });
    const afterDetail = await cache.load(SERVER, 'org-a', 'user-1');
    expect(afterDetail?.details[DEAL_1]?.deal.title).toBe(deal.title);
    expect(afterDetail?.stages.some((s) => s.id === secondPipelineStage.id)).toBe(true);

    await cache.evictDeal({ serverUrl: SERVER, orgSlug: 'org-a', userId: 'user-1', dealId: DEAL_1 });
    expect((await cache.load(SERVER, 'org-a', 'user-1'))?.deals).toHaveLength(0);

    await cache.clear();
    expect(await cache.load(SERVER, 'org-a', 'user-1')).toBeNull();
  });

  it('executes pipeline load, detail load, create, move, and quick note while enforcing viewer and offline guards', async () => {
    const stages = makeStages();
    const deal = makeDeal();
    const movedDeal = makeDeal({ stageId: STAGE_OPEN_2, version: 2 });

    const createMock = vi.fn(async () => deal);
    const moveMock = vi.fn(async () => movedDeal);
    const activityCreateMock = vi.fn(async () => ({ id: 'act-1' }));

    const stagesMock = vi.fn(async () => stages);
    const listPipelinesMock = vi.fn(async () => [
      { id: PIPELINE_2, name: 'Old B2B', isDefault: false, position: 2, archivedAt: '2026-11-01T00:00:00Z' },
      { id: PIPELINE_1, name: 'Quy trình bán hàng', isDefault: true, position: 1, archivedAt: null },
    ]);
    const client = {
      crm: {
        pipeline: { stages: stagesMock, list: listPipelinesMock },
        deals: {
          list: vi.fn(async () => ({ items: [deal], next: null })),
          get: vi.fn(async () => deal),
          create: createMock,
          move: moveMock,
        },
        quotes: { byDeal: vi.fn(async () => []) },
        salesOrders: { byDeal: vi.fn(async () => []) },
        activities: { create: activityCreateMock },
      },
    } as unknown as LudyClient;

    const pipeRes = await loadDealsPipeline({ client, isOffline: false });
    expect(pipeRes.ok).toBe(true);
    expect(stagesMock).toHaveBeenCalledTimes(1);
    expect(listPipelinesMock).toHaveBeenCalledWith({ includeArchived: false });
    if (pipeRes.ok) {
      expect(pipeRes.value.activePipelineIds).toEqual([PIPELINE_1]);
    }

    // Cursor pagination reuses existingStages and existingActivePipelineIds without redundant RPC calls
    const nextRes = await loadDealsPipeline(
      { client, isOffline: false },
      {
        cursor: { createdAt: '2026-12-20T09:00:00Z', id: DEAL_1 },
        existingStages: stages,
        existingActivePipelineIds: [PIPELINE_1],
      },
    );
    expect(nextRes.ok).toBe(true);
    expect(stagesMock).toHaveBeenCalledTimes(1);
    expect(listPipelinesMock).toHaveBeenCalledTimes(1);
    if (nextRes.ok) {
      expect(nextRes.value.activePipelineIds).toEqual([PIPELINE_1]);
    }

    const detailRes = await loadDealDetail({ client, isOffline: false }, { dealId: DEAL_1 });
    expect(detailRes.ok).toBe(true);

    expect(
      await createDealAction(
        { client, isOffline: false },
        { role: 'viewer', partyId: PARTY_1, title: 'Blocked', amount: '1000', expectedClose: '' },
      ),
    ).toMatchObject({ ok: false, reason: 'viewer' });

    expect(
      await createDealAction(
        { client, isOffline: true },
        { role: 'member', partyId: PARTY_1, title: 'Offline', amount: '1000', expectedClose: '' },
      ),
    ).toMatchObject({ ok: false, reason: 'offline' });

    const createdRes = await createDealAction(
      { client, isOffline: false },
      { role: 'member', partyId: PARTY_1, title: 'New Deal', amount: '5000000', expectedClose: '2026-12-30', stageId: STAGE_OPEN_1 },
    );
    expect(createdRes.ok).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);

    const moveRes = await moveDealStageAction(
      { client, isOffline: false },
      { role: 'member', deal, targetStage: stages[1], lostReason: '' },
    );
    expect(moveRes.ok).toBe(true);
    expect(moveMock).toHaveBeenCalledWith({ dealId: DEAL_1, version: 1, stageId: STAGE_OPEN_2 });

    const noteRes = await submitDealQuickNote(
      { client, isOffline: false },
      { role: 'member', partyId: PARTY_1, dealId: DEAL_1, dealTitle: deal.title, title: '', body: 'Followed up', locale: 'en' },
    );
    expect(noteRes).toEqual({ ok: true, value: { activityId: 'act-1' } });
    expect(activityCreateMock).toHaveBeenCalledWith({
      partyId: PARTY_1,
      dealId: DEAL_1,
      kind: 'note',
      title: `Deal note: ${deal.title}`,
      summary: 'Followed up',
    });
  });

  it('maintains VI/EN i18n parity, zero em/en dashes, and zero Dy/Uy chatbot controls in deals screens', () => {
    expect(Object.keys(DEALS_MESSAGES_EN).sort()).toEqual(Object.keys(DEALS_MESSAGES_VI).sort());
    for (const value of [...Object.values(DEALS_MESSAGES_VI), ...Object.values(DEALS_MESSAGES_EN)]) {
      expect(value).not.toMatch(/[\u2014\u2013]/);
      expect(value).not.toMatch(/Hỏi Dy|Hỏi Uy|Ask Dy|Ask Uy/i);
    }

    const mobileRoot = join(import.meta.dirname, '..');
    const listSrc = readFileSync(join(mobileRoot, 'src', 'screens', 'deals', 'DealsPipelineScreen.tsx'), 'utf8');
    const detailSrc = readFileSync(join(mobileRoot, 'src', 'screens', 'deals', 'DealDetailScreen.tsx'), 'utf8');
    expect(listSrc).not.toMatch(/Hỏi Dy|Hỏi Uy|Ask Dy|Ask Uy/i);
    expect(detailSrc).not.toMatch(/Hỏi Dy|Hỏi Uy|Ask Dy|Ask Uy/i);
  });
});
