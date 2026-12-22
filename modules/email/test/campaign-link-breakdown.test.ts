// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for per-URL campaign link click breakdown, clickShare calculation, and suppression lift policy (#11818).
import { describe, expect, it } from 'vitest';
import {
  EMAIL_SUPPRESSION_REASONS,
  canLiftEmailSuppressionReason,
} from '@ludy/kernel-contract';
import { buildRankedCampaignLinkBreakdown, computeLinkClickShare } from '../src/domain/campaigns.ts';

describe('per-link click breakdown & clickShare (#11818)', () => {
  it('computes bounded 4-decimal clickShare safely including zero denominators', () => {
    expect(computeLinkClickShare(0, 0)).toBe(0);
    expect(computeLinkClickShare(5, 0)).toBe(0);
    expect(computeLinkClickShare(0, 10)).toBe(0);
    expect(computeLinkClickShare(2, 3)).toBe(0.6667);
    expect(computeLinkClickShare(1, 4)).toBe(0.25);
    expect(computeLinkClickShare(15, 10)).toBe(1);
    expect(computeLinkClickShare(-3, 10)).toBe(0);
  });

  it('aggregates across revisions by URL, ranks descending by clicks, tie-breaks lexicographically, and keeps uniqueClicks null (PDPL zero-PII)', () => {
    const ranked = buildRankedCampaignLinkBreakdown(
      [
        { targetUrl: 'https://ludy.vn/pricing', clickCount: 4, lastClickedAt: '2026-12-20T10:00:00.000Z' },
        { targetUrl: 'https://ludy.vn/docs', clickCount: 5, lastClickedAt: '2026-12-20T09:00:00.000Z' },
        { targetUrl: 'https://ludy.vn/pricing', clickCount: 6, lastClickedAt: '2026-12-20T12:00:00.000Z' },
        { targetUrl: 'https://ludy.vn/blog', clickCount: 5, lastClickedAt: '2026-12-20T11:00:00.000Z' },
      ],
      20,
    );

    expect(ranked).toEqual([
      {
        rank: 1,
        url: 'https://ludy.vn/pricing',
        totalClicks: 10,
        uniqueClicks: null,
        clickShare: 0.5,
        lastClickedAt: '2026-12-20T12:00:00.000Z',
      },
      {
        rank: 2,
        url: 'https://ludy.vn/blog',
        totalClicks: 5,
        uniqueClicks: null,
        clickShare: 0.25,
        lastClickedAt: '2026-12-20T11:00:00.000Z',
      },
      {
        rank: 3,
        url: 'https://ludy.vn/docs',
        totalClicks: 5,
        uniqueClicks: null,
        clickShare: 0.25,
        lastClickedAt: '2026-12-20T09:00:00.000Z',
      },
    ]);
  });

  it('returns empty array when no valid links are provided', () => {
    expect(buildRankedCampaignLinkBreakdown([], 0)).toEqual([]);
    expect(buildRankedCampaignLinkBreakdown([{ targetUrl: '   ', clickCount: 3, lastClickedAt: null }], 3)).toEqual([]);
  });
});

describe('suppression lift safety policy (#11818)', () => {
  it('allows lifting ONLY manual suppressions and strictly refuses complaint, hard_bounce, erasure, unsubscribe_all, and provider', () => {
    const expected: Record<(typeof EMAIL_SUPPRESSION_REASONS)[number], boolean> = {
      manual: true,
      complaint: false,
      hard_bounce: false,
      erasure: false,
      unsubscribe_all: false,
      provider: false,
    };
    for (const reason of EMAIL_SUPPRESSION_REASONS) {
      expect(canLiftEmailSuppressionReason(reason), reason).toBe(expected[reason]);
    }
  });
});
