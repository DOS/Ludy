// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for extended zEmailSegmentFilter validation bounds and backward compatibility (#8944).
import { describe, expect, it } from 'vitest';
import {
  EMAIL_SEGMENT_MAX_DAYS,
  EMAIL_SEGMENT_MAX_IDS,
  EMAIL_SEGMENT_MIN_DAYS,
  zCrmSegmentDealPartiesInput,
  zEmailAudiencePreviewCountInput,
  zEmailAudiencePreviewCountResult,
  zEmailSegmentAiDraftCall,
  zEmailSegmentAiDraftResult,
  zEmailSegmentFilter,
} from '../src/index.ts';

const UUID_A = '00000000-0000-7000-8000-000000000001';
const UUID_B = '00000000-0000-7000-8000-000000000002';

describe('zEmailSegmentFilter (#8944)', () => {
  it('stays 100% backward-compatible with empty and legacy saved JSONB filters', () => {
    expect(zEmailSegmentFilter.parse({})).toEqual({});
    expect(
      zEmailSegmentFilter.parse({
        topicId: UUID_A,
        sourceTrust: 'user',
        verifiedOnly: true,
        partyKind: 'organization',
        query: '  acme  ',
        behaviour: { preset: 'bought', withinDays: 90 },
      }),
    ).toEqual({
      topicId: UUID_A,
      sourceTrust: 'user',
      verifiedOnly: true,
      partyKind: 'organization',
      query: 'acme',
      behaviour: { preset: 'bought', withinDays: 90 },
    });
  });

  it('accepts all new CRM, opt-in email activity, and matchMode fields within bounds', () => {
    const parsed = zEmailSegmentFilter.parse({
      matchMode: 'any',
      dealStageIds: [UUID_A, UUID_B],
      dealStatus: 'open',
      companyIds: [UUID_A],
      addressQuery: '  Hà Nội  ',
      hasTaxCode: true,
      createdWithinDays: EMAIL_SEGMENT_MIN_DAYS,
      receivedWithinDays: 30,
      clickedWithinDays: EMAIL_SEGMENT_MAX_DAYS,
      neverEmailed: true,
    });
    expect(parsed).toEqual({
      matchMode: 'any',
      dealStageIds: [UUID_A, UUID_B],
      dealStatus: 'open',
      companyIds: [UUID_A],
      addressQuery: 'Hà Nội',
      hasTaxCode: true,
      createdWithinDays: 1,
      receivedWithinDays: 30,
      clickedWithinDays: 3650,
      neverEmailed: true,
    });
    expect(zEmailSegmentFilter.parse({ hasTaxCode: false })).toEqual({ hasTaxCode: false });
  });

  it('rejects out-of-range days, empty arrays, blank addressQuery, invalid UUIDs, and unknown keys', () => {
    expect(zEmailSegmentFilter.safeParse({ createdWithinDays: 0 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ createdWithinDays: 3651 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ createdWithinDays: 10.5 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ receivedWithinDays: 0 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ receivedWithinDays: 3651 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ clickedWithinDays: 0 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ clickedWithinDays: 3651 }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ dealStageIds: [] }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ dealStageIds: ['not-a-uuid'] }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ companyIds: [] }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ addressQuery: '   ' }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ addressQuery: 'a'.repeat(121) }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ matchMode: 'xor' }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ dealStatus: 'pending' }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ openedWithinDays: 30 }).success).toBe(false);

    const tooManyIds = Array.from(
      { length: EMAIL_SEGMENT_MAX_IDS + 1 },
      (_, i) => `00000000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
    );
    expect(zEmailSegmentFilter.safeParse({ dealStageIds: tooManyIds }).success).toBe(false);
    expect(zEmailSegmentFilter.safeParse({ companyIds: tooManyIds }).success).toBe(false);
  });

  it('validates CRM deal party port, preview count, and AI segment draft schemas', () => {
    expect(zCrmSegmentDealPartiesInput.safeParse({}).success).toBe(false);
    expect(zCrmSegmentDealPartiesInput.safeParse({ dealStatus: 'won' }).success).toBe(true);
    expect(zCrmSegmentDealPartiesInput.safeParse({ dealStageIds: [UUID_A] }).success).toBe(true);

    expect(
      zEmailAudiencePreviewCountInput.parse({
        filter: { hasTaxCode: true, createdWithinDays: 30 },
        topicId: UUID_A,
      }),
    ).toEqual({
      filter: { hasTaxCode: true, createdWithinDays: 30 },
      topicId: UUID_A,
    });
    expect(zEmailAudiencePreviewCountResult.parse({ totalMatched: 10, subscribedMailable: 7 })).toEqual({
      totalMatched: 10,
      subscribedMailable: 7,
    });
    expect(zEmailAudiencePreviewCountResult.safeParse({ totalMatched: -1, subscribedMailable: 0 }).success).toBe(false);

    expect(zEmailSegmentAiDraftCall.parse({ description: 'Khách B2B tại Hà Nội' })).toEqual({
      description: 'Khách B2B tại Hà Nội',
      language: 'vi',
    });
    expect(zEmailSegmentAiDraftCall.safeParse({ description: '   ' }).success).toBe(false);
    expect(
      zEmailSegmentAiDraftResult.parse({
        filter: { hasTaxCode: true, addressQuery: 'Hà Nội' },
        suggestedName: 'B2B Hà Nội',
        aiDrafted: true,
      }).aiDrafted,
    ).toBe(true);
  });
});
