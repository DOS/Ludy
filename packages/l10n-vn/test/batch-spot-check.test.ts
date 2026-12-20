// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic 20% random spot-check helper (Wave 7B-1A, issue #10902).
import { describe, expect, it } from 'vitest';
import {
  BATCH_SPOT_CHECK_DEFAULT_RATE,
  BATCH_SPOT_CHECK_MAX_SAMPLE,
  BATCH_SPOT_CHECK_MIN_BATCH_SIZE,
  BATCH_SPOT_CHECK_MIN_SAMPLE,
  computeBatchSpotCheckSampleSize,
  isValidBatchSpotCheckRate,
  requiresBatchSpotCheck,
  selectBatchSpotCheckSample,
  validateBatchSpotCheck,
} from '../src/index.ts';

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => {
    const suffix = (idx + 1).toString(16).padStart(12, '0');
    return `a1b2c3d4-1111-4111-8111-${suffix}`;
  });
}

describe('Batch spot-check sample-size calculation (#10902)', () => {
  it('returns 0 when batch size is below 2 and computes ceil(n * 0.2) clamped to [1, 10] when n >= 2', () => {
    expect(BATCH_SPOT_CHECK_MIN_BATCH_SIZE).toBe(2);
    expect(BATCH_SPOT_CHECK_MIN_SAMPLE).toBe(1);
    expect(BATCH_SPOT_CHECK_MAX_SAMPLE).toBe(10);
    expect(BATCH_SPOT_CHECK_DEFAULT_RATE).toBe('0.20');

    expect(requiresBatchSpotCheck(0)).toBe(false);
    expect(requiresBatchSpotCheck(1)).toBe(false);
    expect(requiresBatchSpotCheck(2)).toBe(true);
    expect(requiresBatchSpotCheck(10)).toBe(true);
    expect(requiresBatchSpotCheck(2.5)).toBe(false);

    expect(computeBatchSpotCheckSampleSize(-5)).toBe(0);
    expect(computeBatchSpotCheckSampleSize(0)).toBe(0);
    expect(computeBatchSpotCheckSampleSize(1)).toBe(0);
    expect(computeBatchSpotCheckSampleSize(2.5)).toBe(0);

    expect(computeBatchSpotCheckSampleSize(2)).toBe(1);
    expect(computeBatchSpotCheckSampleSize(3)).toBe(1);
    expect(computeBatchSpotCheckSampleSize(5)).toBe(1);
    expect(computeBatchSpotCheckSampleSize(6)).toBe(2);
    expect(computeBatchSpotCheckSampleSize(10)).toBe(2);
    expect(computeBatchSpotCheckSampleSize(15)).toBe(3);
    expect(computeBatchSpotCheckSampleSize(25)).toBe(5);
    expect(computeBatchSpotCheckSampleSize(35)).toBe(7);
    expect(computeBatchSpotCheckSampleSize(50)).toBe(10);
    expect(computeBatchSpotCheckSampleSize(51)).toBe(10);
    expect(computeBatchSpotCheckSampleSize(100)).toBe(10);
    // Exact decimal.js arithmetic: 25 * 0.28 = 7 (avoids IEEE-754 float 7.000000000000001 -> Math.ceil 8).
    expect(computeBatchSpotCheckSampleSize(25, '0.28')).toBe(7);
  });

  it('supports higher valid sample rates and rejects rates outside [0.20, 1.00]', () => {
    expect(isValidBatchSpotCheckRate('0.20')).toBe(true);
    expect(isValidBatchSpotCheckRate('0.2')).toBe(true);
    expect(isValidBatchSpotCheckRate('0.50')).toBe(true);
    expect(isValidBatchSpotCheckRate('1')).toBe(true);
    expect(isValidBatchSpotCheckRate('1.00')).toBe(true);

    expect(isValidBatchSpotCheckRate('0.19')).toBe(false);
    expect(isValidBatchSpotCheckRate('0.00')).toBe(false);
    expect(isValidBatchSpotCheckRate('-0.20')).toBe(false);
    expect(isValidBatchSpotCheckRate('1.01')).toBe(false);
    expect(isValidBatchSpotCheckRate('20%')).toBe(false);

    expect(computeBatchSpotCheckSampleSize(10, '0.50')).toBe(5);
    expect(computeBatchSpotCheckSampleSize(4, '1.00')).toBe(4);
    expect(computeBatchSpotCheckSampleSize(20, '1.00')).toBe(10);

    expect(() => computeBatchSpotCheckSampleSize(10, '0.19')).toThrow(RangeError);
    expect(() => computeBatchSpotCheckSampleSize(10, '1.50')).toThrow(RangeError);
    expect(() => computeBatchSpotCheckSampleSize(10, 'invalid')).toThrow(RangeError);
  });
});

describe('Batch spot-check random sample selection (#10902)', () => {
  it('returns an unbiased sample of exact required size without mutating the input array', () => {
    expect(selectBatchSpotCheckSample([])).toEqual([]);
    expect(selectBatchSpotCheckSample(['only-one'])).toEqual([]);

    const items = makeIds(10);
    const snapshot = [...items];
    let step = 0;
    const sample = selectBatchSpotCheckSample(items, {
      randomUint32: () => {
        step += 1;
        return step * 7;
      },
    });

    expect(sample).toHaveLength(2);
    expect(new Set(sample).size).toBe(2);
    for (const id of sample) {
      expect(items).toContain(id);
    }
    expect(items).toEqual(snapshot);
  });
});

describe('Batch spot-check server-side validation (#10902)', () => {
  it('accepts a complete valid 20% spot-check and canonicalizes UUID case', () => {
    const batchIds = makeIds(10);
    const sampled = [batchIds[1]!, batchIds[7]!];
    const result = validateBatchSpotCheck(
      {
        sampleItemIds: sampled.map((id) => id.toUpperCase()),
        verifiedItemIds: [sampled[1]!.toUpperCase(), sampled[0]!],
        sampleRate: '0.2',
        totalBatchCount: 10,
      },
      batchIds,
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.audit).toEqual({
        spotCheckedIds: [batchIds[7]!, batchIds[1]!],
        spotCheckSampleSize: 2,
        spotCheckTotalCount: 10,
        spotCheckSampleRate: '0.20',
      });
    }
  });

  it('accepts a 10-item capped spot-check on a 60-item batch', () => {
    const batchIds = makeIds(60);
    const sample = batchIds.slice(0, 10);
    const result = validateBatchSpotCheck(
      {
        sampleItemIds: sample,
        verifiedItemIds: sample,
        sampleRate: '0.20',
        totalBatchCount: 60,
      },
      batchIds,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.audit.spotCheckSampleSize).toBe(10);
      expect(result.audit.spotCheckTotalCount).toBe(60);
      expect(result.audit.spotCheckSampleRate).toBe('0.20');
    }
  });

  it('rejects every malformed or spoofed spot-check payload deterministically', () => {
    const batchIds = makeIds(10);
    const foreignId = '99999999-9999-4999-8999-999999999999';

    // Rate below 0.20 or invalid
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!],
          verifiedItemIds: [batchIds[0]!],
          sampleRate: '0.10',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'invalid_sample_rate' });

    // Invalid totalBatchCount bounds
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[1]!],
          verifiedItemIds: [batchIds[0]!, batchIds[1]!],
          sampleRate: '0.20',
          totalBatchCount: 0,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'invalid_total_count' });

    // Concurrent batch count mismatch (e.g. batch grew from 5 to 10)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!],
          verifiedItemIds: [batchIds[0]!],
          sampleRate: '0.20',
          totalBatchCount: 5,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'total_count_mismatch' });

    // Empty batch with spotCheck payload
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!],
          verifiedItemIds: [batchIds[0]!],
          sampleRate: '0.20',
          totalBatchCount: 1,
        },
        [],
      ),
    ).toMatchObject({ ok: false, code: 'total_count_mismatch' });

    // Empty sample list
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [],
          verifiedItemIds: [],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'empty_sample' });

    // Duplicate sample IDs (including case-insensitive duplicate to cheat sample size)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[0]!.toUpperCase()],
          verifiedItemIds: [batchIds[0]!, batchIds[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'duplicate_sample_id' });

    // Sample ID outside approved batch
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, foreignId],
          verifiedItemIds: [batchIds[0]!, foreignId],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'sample_not_in_batch' });

    // Insufficient sample size (only 1 for 10 items, needs 2)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!],
          verifiedItemIds: [batchIds[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'insufficient_sample_size' });

    // Insufficient sample size for declared higher rate (2 samples for 50% of 10 items, needs 5)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[1]!],
          verifiedItemIds: [batchIds[0]!, batchIds[1]!],
          sampleRate: '0.50',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'insufficient_sample_size' });

    // Duplicate verified IDs
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[1]!],
          verifiedItemIds: [batchIds[0]!, batchIds[0]!.toUpperCase()],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'duplicate_verified_id' });

    // Verified ID not in sampleItemIds (even though it exists in the batch)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[1]!],
          verifiedItemIds: [batchIds[0]!, batchIds[2]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'verified_not_in_sample' });

    // Incomplete verification (verified < sampled)
    expect(
      validateBatchSpotCheck(
        {
          sampleItemIds: [batchIds[0]!, batchIds[1]!],
          verifiedItemIds: [batchIds[0]!],
          sampleRate: '0.20',
          totalBatchCount: 10,
        },
        batchIds,
      ),
    ).toMatchObject({ ok: false, code: 'incomplete_verification' });
  });
});
