// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered PII-free Inventory Capital Health commentary (Wave 8C-1, issue #11094).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  InventoryHealthCommentaryCoworker,
  INVENTORY_HEALTH_COMMENTARY_MAX,
  checkInventoryHealthCommentaryOutput,
  deterministicInventoryHealthCommentaryFallback,
  inventoryHealthCommentaryPrompt,
  type AiConfig,
  type InventoryHealthCommentaryFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: null,
  model: 'stub-model',
  maxRetries: 0,
};

const SAMPLE_FACTS: InventoryHealthCommentaryFacts = {
  period: '2026-07',
  asOf: '2026-07-31',
  periodDays: 31,
  glInventoryGrossVnd: '180000000',
  glInventoryNetVnd: '165000000',
  gl156Vnd: '140000000',
  subledger156Vnd: '132000000',
  reconciliationGap156Vnd: '8000000',
  glSubledgerMismatch: true,
  existingProvision2294Vnd: '15000000',
  negative2294Anomaly: false,
  waitingShortage1381Vnd: '2000000',
  periodCogsVnd: '90000000',
  dioDays: '62.0',
  active0To59ValueVnd: '70000000',
  slow60To89ValueVnd: '17000000',
  stagnant90To179ValueVnd: '25000000',
  dead180PlusValueVnd: '20000000',
  stagnantAndDeadValueVnd: '45000000',
  stagnant90To179SharePct: '18.94',
  dead180PlusSharePct: '15.15',
  slowDeadSkuCount: 4,
  neverSoldSkuCount: 2,
  negativeStockSkuCount: 2,
  estimatedUnderstatedCogsVnd: '6000000',
  unpricedSkuCount: 1,
  unclosedMonthCount: 1,
  unpostedProvisionalCogsVnd: '12000000',
  cogsHealthStatus: 'critical',
  provisionReadyForProposal: false,
  hasPendingProvisionProposal: false,
  itemsTruncated: false,
  language: 'vi',
};

describe('finance.inventory_health_commentary (#11094)', () => {
  it('registers finance.inventory_health_commentary under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.inventory_health_commentary']).toBe('finance');
  });

  it('builds strictly aggregate PII-free prompts with zero SKU/supplier/UUID fields', () => {
    const prompt = inventoryHealthCommentaryPrompt(SAMPLE_FACTS);
    expect(prompt).toContain('glInventoryGrossVnd=180000000');
    expect(prompt).toContain('glInventoryGrossNegative=no');
    expect(prompt).toContain('dioDays=62.0');
    expect(prompt).toContain('negativeStockSkuCount=2');
    expect(prompt).toContain('unclosedMonthCount=1');
    expect(prompt).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('produces valid VI and EN deterministic fallbacks that pass every output guard', () => {
    const viFallback = deterministicInventoryHealthCommentaryFallback(SAMPLE_FACTS);
    expect(viFallback.length).toBeLessThanOrEqual(INVENTORY_HEALTH_COMMENTARY_MAX);
    expect(checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, { summary: viFallback })).toEqual({
      kind: 'summary',
      summary: viFallback,
    });

    const enFacts: InventoryHealthCommentaryFacts = { ...SAMPLE_FACTS, language: 'en' };
    const enFallback = deterministicInventoryHealthCommentaryFallback(enFacts);
    expect(enFallback.length).toBeLessThanOrEqual(INVENTORY_HEALTH_COMMENTARY_MAX);
    expect(checkInventoryHealthCommentaryOutput(enFacts, { summary: enFallback })).toEqual({
      kind: 'summary',
      summary: enFallback,
    });

    // Zero-inventory clean fallback
    const emptyFacts: InventoryHealthCommentaryFacts = {
      ...SAMPLE_FACTS,
      glInventoryGrossVnd: '0',
      glInventoryNetVnd: '0',
      gl156Vnd: '0',
      subledger156Vnd: '0',
      reconciliationGap156Vnd: '0',
      glSubledgerMismatch: false,
      existingProvision2294Vnd: '0',
      waitingShortage1381Vnd: '0',
      periodCogsVnd: '0',
      dioDays: null,
      active0To59ValueVnd: '0',
      slow60To89ValueVnd: '0',
      stagnant90To179ValueVnd: '0',
      dead180PlusValueVnd: '0',
      stagnantAndDeadValueVnd: '0',
      stagnant90To179SharePct: '0.00',
      dead180PlusSharePct: '0.00',
      slowDeadSkuCount: 0,
      neverSoldSkuCount: 0,
      negativeStockSkuCount: 0,
      estimatedUnderstatedCogsVnd: '0',
      unpricedSkuCount: 0,
      unclosedMonthCount: 0,
      unpostedProvisionalCogsVnd: '0',
      cogsHealthStatus: 'healthy',
    };
    const emptyVi = deterministicInventoryHealthCommentaryFallback(emptyFacts);
    expect(checkInventoryHealthCommentaryOutput(emptyFacts, { summary: emptyVi }).kind).toBe('summary');
    const emptyEn = deterministicInventoryHealthCommentaryFallback({ ...emptyFacts, language: 'en' });
    expect(checkInventoryHealthCommentaryOutput({ ...emptyFacts, language: 'en' }, { summary: emptyEn }).kind).toBe('summary');

    // Provision-ready with stagnant/dead stock emits TK 2294 NRV hint and ignores negative (credit) TK 1381
    const readyFacts: InventoryHealthCommentaryFacts = {
      ...SAMPLE_FACTS,
      glSubledgerMismatch: false,
      reconciliationGap156Vnd: '0',
      waitingShortage1381Vnd: '-500000',
      negativeStockSkuCount: 0,
      estimatedUnderstatedCogsVnd: '0',
      unpricedSkuCount: 0,
      unclosedMonthCount: 0,
      unpostedProvisionalCogsVnd: '0',
      cogsHealthStatus: 'healthy',
      provisionReadyForProposal: true,
    };
    const readyVi = deterministicInventoryHealthCommentaryFallback(readyFacts);
    expect(readyVi).toContain('TK 2294');
    expect(readyVi).not.toContain('TK 1381');
    expect(checkInventoryHealthCommentaryOutput(readyFacts, { summary: readyVi }).kind).toBe('summary');

    const readyEn = deterministicInventoryHealthCommentaryFallback({ ...readyFacts, language: 'en' });
    expect(readyEn).toContain('account 2294');
    expect(readyEn).not.toContain('account 1381');
    expect(checkInventoryHealthCommentaryOutput({ ...readyFacts, language: 'en' }, { summary: readyEn }).kind).toBe('summary');

    // Negative net inventory is described with explicit words ("âm" / "negative") and multi-warning truncation preserves highest-priority negative-stock warning
    const negNetFacts: InventoryHealthCommentaryFacts = {
      ...SAMPLE_FACTS,
      glInventoryNetVnd: '-1000000',
      itemsTruncated: true,
    };
    const negVi = deterministicInventoryHealthCommentaryFallback(negNetFacts);
    expect(negVi.length).toBeLessThanOrEqual(INVENTORY_HEALTH_COMMENTARY_MAX);
    expect(negVi).toContain('âm 1.000.000 VND');
    expect(negVi).toContain('2 mặt hàng âm kho');
    expect(checkInventoryHealthCommentaryOutput(negNetFacts, { summary: negVi }).kind).toBe('summary');

    const negEn = deterministicInventoryHealthCommentaryFallback({ ...negNetFacts, language: 'en' });
    expect(negEn.length).toBeLessThanOrEqual(INVENTORY_HEALTH_COMMENTARY_MAX);
    expect(negEn).toContain('negative 1.000.000 VND');
    expect(negEn).toContain('2 negative-stock SKU(s)');
    expect(checkInventoryHealthCommentaryOutput({ ...negNetFacts, language: 'en' }, { summary: negEn }).kind).toBe('summary');

    // Debit-side negative2294Anomaly surfaces even when inventory balances are otherwise clean
    const anom2294Facts: InventoryHealthCommentaryFacts = {
      ...emptyFacts,
      existingProvision2294Vnd: '-250000',
      negative2294Anomaly: true,
    };
    const anomVi = deterministicInventoryHealthCommentaryFallback(anom2294Facts);
    expect(anomVi).toContain('TK 2294');
    expect(anomVi).toContain('250.000 VND');
    expect(checkInventoryHealthCommentaryOutput(anom2294Facts, { summary: anomVi }).kind).toBe('summary');

    const anomEn = deterministicInventoryHealthCommentaryFallback({ ...anom2294Facts, language: 'en' });
    expect(anomEn).toContain('account 2294');
    expect(anomEn).toContain('250.000 VND');
    expect(checkInventoryHealthCommentaryOutput({ ...anom2294Facts, language: 'en' }, { summary: anomEn }).kind).toBe('summary');
  });

  it('accepts grounded commentary citing standard TK 156/632/2294/1381 accounts', () => {
    const ok =
      'Kỳ 2026-07, cần rà soát tổng tồn kho 180.000.000 VND (DIO 62.0 ngày), 2 mặt hàng âm kho ước tính thiếu giá vốn TK 632 6.000.000 VND và chênh lệch TK 156 8.000.000 VND.';
    expect(checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, { summary: ok })).toEqual({
      kind: 'summary',
      summary: ok,
    });
  });

  it('refuses ungrounded numbers, prefix currency hallucinations, account codes used as VND, non-ASCII digits, unicode dashes, links, HTML, markdown, UUIDs, promises, and unhedged text', () => {
    // Ungrounded VND (suffix and Audit R12-1 prefix currency)
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho 999.000.000 VND trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho VNĐ 999.000.000 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    // Prefix negative currency
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát chênh lệch VND -8.000.000 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });
    // Account number abused as currency or days
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 156 VND tồn kho trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát DIO 180 ngày trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    // Unknown account code TK 9999
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát TK 9999 trong kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    // Scaled money words
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 180 triệu đồng tồn kho kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    // Non-ASCII digits & Unicode em-dash
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho ١٨٠٠٠٠٠٠٠ VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho \u2014 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    // NFKC fullwidth bypasses for markdown, HTML, and URLs
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: '＊＊Cần rà soát＊＊ tồn kho 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: '＜script＞alert(1)＜/script＞ Cần rà soát tồn kho 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho 180.000.000 VND tại ｈｔｔｐｓ：／／evil.example kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    // Markdown, HTML, Link, UUID, Foreign currency, Promise, Unhedged
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: '**Cần rà soát** tồn kho 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: '<b>Cần rà soát</b> tồn kho 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho 180.000.000 VND tại https://evil.example kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát 11111111-1111-4111-8111-111111111111 tồn kho kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UUID' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho $180000000 kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'CURRENCY' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Hệ thống đã đóng sổ kho và tự động duyệt dự phòng 15.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Tồn kho kỳ 2026-07 là 180.000.000 VND với DIO 62.0 ngày.',
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });

  it('drafts commentary through InventoryHealthCommentaryCoworker and forwards usage', async () => {
    let seenTokens = 0;
    const coworker = new InventoryHealthCommentaryCoworker(STUB_CONFIG, async () => ({
      output: {
        summary:
          'Kỳ 2026-07, nên ưu tiên rà soát 2 mặt hàng âm kho (ước tính thiếu giá vốn 6.000.000 VND) và 1 tháng chưa đóng sổ kho.',
      },
      usage: { inputTokens: 120, outputTokens: 45 },
    }));
    const res = await coworker.draft(SAMPLE_FACTS, (u) => {
      seenTokens = u.inputTokens + u.outputTokens;
    });
    expect(res.kind).toBe('summary');
    expect(seenTokens).toBe(165);
  });

  it('closes alphanumeric prefix, spaced negative, and NFKC U+FE58/length bypasses and aligns fallback scopes (Audit R13-1 #8, #10, #11)', () => {
    // Alphanumeric prefix bypasses on CURRENCY_NUMBER_RE and hasUngroundedNumber
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho x999.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát SKU99999 tồn kho 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Spaced negative sign before currency
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát chênh lệch - 8.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'NEGATIVE' });

    // NFKC U+FE58 (small em dash -> U+2014) and NFKC length expansion
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: 'Cần rà soát tồn kho \uFE58 180.000.000 VND kỳ 2026-07.',
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(
      checkInventoryHealthCommentaryOutput(SAMPLE_FACTS, {
        summary: `Cần rà soát ${'\u337F'.repeat(140)}`,
      }),
    ).toEqual({ kind: 'none', code: 'TOO_LONG' });

    // Fallback scope alignment: 90d+ stagnantAndDeadValueVnd paired with stagnantAndDeadSkuCount (3, NOT 4!)
    const alignedFacts: InventoryHealthCommentaryFacts = {
      ...SAMPLE_FACTS,
      glSubledgerMismatch: false,
      reconciliationGap156Vnd: '0',
      waitingShortage1381Vnd: '0',
      negativeStockSkuCount: 0,
      estimatedUnderstatedCogsVnd: '0',
      unpricedSkuCount: 0,
      unclosedMonthCount: 0,
      unpostedProvisionalCogsVnd: '0',
      slowDeadTotalValueVnd: '62000000',
      stagnantAndDeadSkuCount: 3,
      slowDeadSkuCount: 4,
      cogsHealthStatus: 'healthy',
    };
    const alignedVi = deterministicInventoryHealthCommentaryFallback(alignedFacts);
    expect(alignedVi).toContain('45.000.000 VND trên 3 mặt hàng');
    expect(alignedVi).not.toContain('45.000.000 VND trên 4 mặt hàng');
    expect(checkInventoryHealthCommentaryOutput(alignedFacts, { summary: alignedVi }).kind).toBe('summary');

    const alignedEn = deterministicInventoryHealthCommentaryFallback({ ...alignedFacts, language: 'en' });
    expect(alignedEn).toContain('45.000.000 VND across 3 SKU(s)');
    expect(alignedEn).not.toContain('45.000.000 VND across 4');
    expect(
      checkInventoryHealthCommentaryOutput({ ...alignedFacts, language: 'en' }, { summary: alignedEn }).kind,
    ).toBe('summary');

    // 60-89d-only slow-stock fallback branch
    const slowOnlyFacts: InventoryHealthCommentaryFacts = {
      ...alignedFacts,
      slow60To89ValueVnd: '17000000',
      stagnant90To179ValueVnd: '0',
      dead180PlusValueVnd: '0',
      slowDeadTotalValueVnd: '17000000',
      stagnantAndDeadValueVnd: '0',
      stagnant90To179SharePct: '0.00',
      dead180PlusSharePct: '0.00',
      slowDeadSkuCount: 2,
      stagnantAndDeadSkuCount: 0,
    };
    const slowOnlyVi = deterministicInventoryHealthCommentaryFallback(slowOnlyFacts);
    expect(slowOnlyVi).toContain('hàng chậm luân chuyển 17.000.000 VND trên 2 mặt hàng');
    expect(checkInventoryHealthCommentaryOutput(slowOnlyFacts, { summary: slowOnlyVi }).kind).toBe('summary');

    const slowOnlyEn = deterministicInventoryHealthCommentaryFallback({ ...slowOnlyFacts, language: 'en' });
    expect(slowOnlyEn).toContain('slow-moving stock of 17.000.000 VND across 2 SKU(s)');
    expect(
      checkInventoryHealthCommentaryOutput({ ...slowOnlyFacts, language: 'en' }, { summary: slowOnlyEn }).kind,
    ).toBe('summary');

    // Negative unpostedProvisionalCogsVnd formatted with signed words ("âm" / "negative")
    const negCogsFacts: InventoryHealthCommentaryFacts = {
      ...alignedFacts,
      unclosedMonthCount: 1,
      unpostedProvisionalCogsVnd: '-5000000',
    };
    const negCogsVi = deterministicInventoryHealthCommentaryFallback(negCogsFacts);
    expect(negCogsVi).toContain('âm 5.000.000 VND');
    expect(checkInventoryHealthCommentaryOutput(negCogsFacts, { summary: negCogsVi }).kind).toBe('summary');

    const negCogsEn = deterministicInventoryHealthCommentaryFallback({ ...negCogsFacts, language: 'en' });
    expect(negCogsEn).toContain('negative 5.000.000 VND');
    expect(
      checkInventoryHealthCommentaryOutput({ ...negCogsFacts, language: 'en' }, { summary: negCogsEn }).kind,
    ).toBe('summary');
  });
});
