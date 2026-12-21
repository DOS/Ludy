// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly Inventory Capital Health AI wrapper (Wave 8C-1, issue #11094):
// verifies strict zero-PII fact extraction, deterministic AI-off fallback,
// org+entity-scoped bounded 30-min cache isolation, DraftBudget busy, and budget/refusal fallbacks.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type InventoryHealthCommentaryFacts } from '@ludy/agent';
import {
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  inventoryProvisionKey,
  type FinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  INVENTORY_HEALTH_COMMENTARY_KEEP_MS,
  buildInventoryHealthCommentaryFacts,
  explainInventoryHealth,
  inventoryHealthCommentaryAi,
} from '../src/finance-inventory-health-ai.ts';

const SAMPLE_WORKBENCH: FinanceInventoryHealthOut = {
  period: '2026-07',
  from: '2026-07-01',
  to: '2026-07-31',
  flowTo: '2026-07-31',
  asOf: '2026-07-31',
  legalEntityId: '11111111-1111-4111-8111-111111111111',
  regime: 'tt133',
  costingMethod: 'monthly_weighted_average',
  gl: {
    gl152: '10000000',
    gl153: '5000000',
    gl155: '25000000',
    gl156: '140000000',
    glInventoryGross: '180000000',
    existingProvision2294: '15000000',
    negative2294Anomaly: false,
    glInventoryNet: '165000000',
    waitingShortage1381: '2000000',
    subledger156Value: '132000000',
    subledgerTotalValue: '132000000',
    reconciliationGap156: '8000000',
    glSubledgerMismatch: true,
    periodCogs: '90000000',
    periodDays: 31,
    dioDays: '62.0',
  },
  aging: {
    buckets: {
      active_0_59: { skuCount: 5, closingValue: '70000000', sharePct: '53.03' },
      slow_60_89: { skuCount: 1, closingValue: '17000000', sharePct: '12.88' },
      stagnant_90_179: { skuCount: 2, closingValue: '25000000', sharePct: '18.94' },
      dead_180_plus: { skuCount: 1, closingValue: '20000000', sharePct: '15.15' },
      unknown_age: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
    },
    positiveSkuCount: 9,
    positiveStockValue: '132000000',
    slowDeadTotalCount: 4,
    slowDeadReturnedCount: 1,
    slowDeadTruncated: false,
    slowDeadTotalValue: '62000000',
    stagnantAndDeadValue: '45000000',
    dead180PlusValue: '20000000',
    neverSoldCount: 2,
    neverSoldValue: '30000000',
  },
  slowDeadSkus: [
    {
      itemId: '22222222-2222-4222-8222-222222222221',
      code: 'SECRET-SKU-999',
      name: 'Hang bi mat NCC Cong ty ABC MST 0312345678',
      unit: 'cai',
      stockAccount: '156',
      closingQuantity: '10',
      closingValue: '20000000',
      unitCost: '2000000',
      lastOutDate: null,
      lastInDate: '2026-01-01',
      daysIdle: 211,
      neverSold: true,
      bucket: 'dead_180_plus',
    },
  ],
  negativeStockSkus: [
    {
      itemId: '33333333-3333-4333-8333-333333333331',
      code: 'NEG-SKU-777',
      name: 'San pham am kho secret@supplier.example.com',
      unit: 'cai',
      stockAccount: '156',
      closingQuantity: '-3',
      shortfallQuantity: '3',
      estimatedUnitCost: '2000000',
      estimatedUnderstatedCogsVnd: '6000000',
      blocksStockClose: true,
    },
  ],
  unpricedSkus: [
    {
      itemId: '44444444-4444-4444-8444-444444444441',
      code: 'UNP-SKU-888',
      name: 'San pham chua gia',
      unit: 'cai',
      stockAccount: '156',
      outQuantity: '2',
      closingQuantity: '-2',
      blocksStockClose: true,
    },
  ],
  cogsHealth: {
    status: 'critical',
    negativeStockCount: 2,
    negativeStockReturnedCount: 1,
    negativeStockTruncated: false,
    totalEstimatedUnderstatedCogsVnd: '6000000',
    unpricedCount: 1,
    unpricedReturnedCount: 1,
    unpricedTruncated: false,
    lastClosedMonth: '2026-05',
    unclosedMonths: ['2026-06'],
    unpostedProvisionalCogsVnd: '12000000',
  },
  provisionHint: {
    legalCitationId: INVENTORY_PROVISION_LEGAL_CITATION_ID,
    existing2294Balance: '15000000',
    stagnantAndDeadValue: '45000000',
    dead180PlusValue: '20000000',
    prerequisites: {
      hasNegativeStock: true,
      hasUnpricedMoves: true,
      hasUnclosedPriorPeriods: true,
      waitingShortage1381: '2000000',
      hasWaitingShortage1381: true,
      periodLockedForAsOf: false,
      negative2294Anomaly: false,
      readyForProposal: false,
    },
    proposalTag: inventoryProvisionKey('2026-07-31'),
    pendingProposalId: '55555555-5555-4555-8555-555555555551',
    accounts: { expense: '632', provision: '2294' },
    requiresHumanApproval: true,
  },
  itemsScanned: 12,
  itemsTruncated: false,
};

describe('finance-inventory-health-ai (#11094)', () => {
  it('strips all SKU names, SKU codes, supplier names, MSTs, emails, and UUIDs from LLM facts', () => {
    const facts = buildInventoryHealthCommentaryFacts(SAMPLE_WORKBENCH, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('SECRET-SKU-999');
    expect(serialized).not.toContain('Hang bi mat');
    expect(serialized).not.toContain('0312345678');
    expect(serialized).not.toContain('NEG-SKU-777');
    expect(serialized).not.toContain('secret@supplier.example.com');
    expect(serialized).not.toContain('UNP-SKU-888');
    expect(serialized).not.toContain('22222222-2222-4222-8222-222222222221');
    expect(serialized).not.toContain('33333333-3333-4333-8333-333333333331');
    expect(serialized).not.toContain('55555555-5555-4555-8555-555555555551');
    expect(serialized).not.toContain(SAMPLE_WORKBENCH.legalEntityId);

    expect(facts.glInventoryGrossVnd).toBe('180000000');
    expect(facts.dioDays).toBe('62.0');
    expect(facts.slowDeadTotalValueVnd).toBe('62000000');
    expect(facts.stagnantAndDeadSkuCount).toBe(3);
    expect(facts.negativeStockSkuCount).toBe(2);
    expect(facts.estimatedUnderstatedCogsVnd).toBe('6000000');
    expect(facts.unclosedMonthCount).toBe(1);
    expect(facts.hasPendingProvisionProposal).toBe(true);
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = inventoryHealthCommentaryAi(null, new DraftBudget());
    const out = await explainInventoryHealth(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi');
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('180.000.000');
    expect(out.summary).toContain('62.0');
  });

  it('caches per (orgId, legalEntityId, language, digest) for 30 min and isolates across entities, orgs, and TTL expiry', async () => {
    const received: InventoryHealthCommentaryFacts[] = [];
    const ai = inventoryHealthCommentaryAi(
      {
        inventoryHealthCommentary: async (facts) => {
          received.push(facts);
          return {
            kind: 'summary',
            summary:
              'Kỳ 2026-07, cần rà soát tồn kho 180.000.000 VND (DIO 62.0 ngày) và 2 mặt hàng âm kho ước tính thiếu giá vốn 6.000.000 VND.',
          };
        },
      },
      new DraftBudget(),
    );

    const first = await explainInventoryHealth(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 1000);
    const cached = await explainInventoryHealth(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 2000);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(cached).toEqual(first);
    expect(received).toHaveLength(1);

    // Different legal entity must NOT reuse cached entry
    const entity2 = { ...SAMPLE_WORKBENCH, legalEntityId: '99999999-9999-4999-8999-999999999999' };
    await explainInventoryHealth(ai, 'org-1', 'user-1', entity2, 'vi', () => 3000);
    expect(received).toHaveLength(2);

    // Different org must NOT reuse cached entry
    await explainInventoryHealth(ai, 'org-2', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 4000);
    expect(received).toHaveLength(3);

    // Expired TTL (> 30 min) triggers fresh call
    await explainInventoryHealth(
      ai,
      'org-1',
      'user-1',
      SAMPLE_WORKBENCH,
      'vi',
      () => 1000 + INVENTORY_HEALTH_COMMENTARY_KEEP_MS + 1,
    );
    expect(received).toHaveLength(4);
  });

  it('falls back deterministically on AiBudgetExhaustedError, refused output, and busy DraftBudget', async () => {
    const cappedAi = inventoryHealthCommentaryAi(
      {
        inventoryHealthCommentary: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const cappedOut = await explainInventoryHealth(cappedAi, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'en');
    expect(cappedOut.ai).toBe('budget');
    expect(cappedOut.fallback).toBe(true);
    expect(cappedOut.summary).toContain('180.000.000');

    const refusedAi = inventoryHealthCommentaryAi(
      {
        inventoryHealthCommentary: async () => ({ kind: 'none', code: 'PROMISE' }),
      },
      new DraftBudget(),
    );
    const refusedOut = await explainInventoryHealth(refusedAi, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi');
    expect(refusedOut.ai).toBe('failed');
    expect(refusedOut.fallback).toBe(true);
    expect(refusedOut.summary).toContain('180.000.000');

    // Busy DraftBudget (in-flight limit reached)
    const busyBudget = new DraftBudget();
    const held = busyBudget.take('org-1', 'user-1');
    expect(held.allowed).toBe(true);
    if (!held.allowed) throw new Error('expected first ticket');
    const busyAi = inventoryHealthCommentaryAi(
      {
        inventoryHealthCommentary: async () => ({
          kind: 'summary',
          summary: 'Should not be called while busy.',
        }),
      },
      busyBudget,
    );
    const busyOut = await explainInventoryHealth(busyAi, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi');
    expect(busyOut.ai).toBe('busy');
    expect(busyOut.fallback).toBe(true);
    held.release();
  });
});
