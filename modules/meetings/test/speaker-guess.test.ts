// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for speaker-guess pure helpers: UTF-16 code-point-safe slicing, NFC+case calendar title dedupe,
// finite non-negative numeric clamping, vyReason error mapping, and bounded concurrent crm.deal.get lookup (#10436).
import { describe, expect, it } from 'vitest';
import { zSpeakerGuessFacts } from '@ludy/kernel-contract';
import { DomainError, type Lookup } from '@ludy/kernel-runtime';
import {
  assertVyReasonAllowed,
  dedupeCalendarTitles,
  fetchDealPartyIds,
  nonNegativeFinite,
  truncateCodePointSafe,
} from '../src/speaker-guess.ts';

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const MEETING_ID = '11111111-1111-4111-8111-111111111111';

describe('speaker-guess helpers (#10436)', () => {
  it('truncateCodePointSafe preserves valid surrogate pairs, strips lone surrogates, and stays within Zod max 200', () => {
    const splitBoundary = truncateCodePointSafe(`${'a'.repeat(199)}🎉tail`, 200);
    expect(splitBoundary).toBe('a'.repeat(199));

    const exactFit = truncateCodePointSafe(`${'a'.repeat(198)}🎉tail`, 200);
    expect(exactFit).toBe(`${'a'.repeat(198)}🎉`);

    const allAstral = truncateCodePointSafe('🎉'.repeat(150), 200);
    expect(allAstral).toBe('🎉'.repeat(100));
    expect(allAstral.length).toBe(200);

    const trailingSpaceBeforeAstral = truncateCodePointSafe(`${'a'.repeat(198)} 🚀tail`, 200);
    expect(trailingSpaceBeforeAstral).toBe('a'.repeat(198));

    expect(truncateCodePointSafe('a\uD800b\uDC00c', 200)).toBe('abc');
    expect(truncateCodePointSafe('   \uD83D   ', 200)).toBe('');
    expect(truncateCodePointSafe('abc', 0)).toBe('');
    expect(truncateCodePointSafe('abc', -5)).toBe('');
    expect(truncateCodePointSafe('abc', Number.NaN)).toBe('');

    for (const value of [splitBoundary, exactFit, allAstral, trailingSpaceBeforeAstral]) {
      expect(value.length).toBeLessThanOrEqual(200);
      expect(LONE_SURROGATE.test(value)).toBe(false);
      expect(() =>
        zSpeakerGuessFacts.parse({
          meetingId: MEETING_ID,
          language: 'vi',
          meetingTitle: value,
          calendarContext: value,
          participants: [],
          segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'Speaker 1', text: 'Xin chào' }],
        }),
      ).not.toThrow();
    }
  });

  it('dedupeCalendarTitles collapses NFC/NFD and mixed-case Vietnamese duplicates cleanly', () => {
    const deduped = dedupeCalendarTitles([
      '  Họp Quý 1  ',
      'Ho\u0323p quy\u0301 1',
      'HỌP QUÝ 1',
      null,
      undefined,
      '   ',
      '\uD800',
      'Trao đổi kỹ thuật',
      'trao đo\u0302\u0309i ky\u0303 thua\u0323\u0302t',
    ]);
    expect(deduped).toEqual(['Họp Quý 1', 'Trao đổi kỹ thuật']);
  });

  it('nonNegativeFinite clamps NaN, Infinity, and negative values to 0 while preserving finite non-negative numbers', () => {
    expect(nonNegativeFinite('12.5')).toBe(12.5);
    expect(nonNegativeFinite(0)).toBe(0);
    expect(nonNegativeFinite(-0)).toBe(0);
    expect(Object.is(nonNegativeFinite(-0), 0)).toBe(true);
    expect(nonNegativeFinite(-42)).toBe(0);
    expect(nonNegativeFinite('-3.5')).toBe(0);
    expect(nonNegativeFinite('NaN')).toBe(0);
    expect(nonNegativeFinite(Number.NaN)).toBe(0);
    expect(nonNegativeFinite(Number.POSITIVE_INFINITY)).toBe(0);
    expect(nonNegativeFinite(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(nonNegativeFinite('Infinity')).toBe(0);
    expect(nonNegativeFinite(null)).toBe(0);
    expect(nonNegativeFinite(undefined)).toBe(0);
    expect(nonNegativeFinite('not-a-number')).toBe(0);
  });

  it('assertVyReasonAllowed maps every vyReason refusal to the exact DomainError code and HTTP status', () => {
    expect(() => assertVyReasonAllowed(null)).not.toThrow();
    expect(() => assertVyReasonAllowed('off')).toThrow(DomainError);
    try {
      assertVyReasonAllowed('off');
    } catch (error) {
      expect(error).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    }
    try {
      assertVyReasonAllowed('forbidden');
    } catch (error) {
      expect(error).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    }
    try {
      assertVyReasonAllowed('paused');
    } catch (error) {
      expect(error).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    }
    try {
      assertVyReasonAllowed('budget');
    } catch (error) {
      expect(error).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    }
  });

  it('fetchDealPartyIds runs crm.deal.get sequentially (maxInFlight === 1), caps at 3 deals, and tolerates recoverable errors', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const called: string[] = [];

    const ctx = {
      query: async <O,>(name: string, input: unknown): Promise<Lookup<O>> => {
        expect(name).toBe('crm.deal.get');
        const { dealId } = input as { dealId: string };
        called.push(dealId);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        if (dealId === 'deal-2') {
          throw new DomainError('NOT_FOUND', 404, 'Deal not found');
        }
        return { status: 'ok', value: { partyId: `party-for-${dealId}` } as O };
      },
    };

    const parties = await fetchDealPartyIds(ctx, ['deal-1', 'deal-2', 'deal-3', 'deal-4']);
    expect(called).toEqual(['deal-1', 'deal-2', 'deal-3']);
    expect(maxInFlight).toBe(1);
    expect(parties).toEqual(['party-for-deal-1', 'party-for-deal-3']);

    // Non-recoverable errors surface instead of being swallowed.
    const failingCtx = {
      query: async <O,>(): Promise<Lookup<O>> => {
        throw new DomainError('INTERNAL_DB', 500, 'Unexpected CRM error');
      },
    };
    await expect(fetchDealPartyIds(failingCtx, ['deal-1'])).rejects.toMatchObject({ code: 'INTERNAL_DB', status: 500 });
  });
});
