// SPDX-License-Identifier: AGPL-3.0-only
// The portal update draft counts the decisions (#9110) and accepted action items (#13352) the source read kept out for a contact detail, so the screen still says "a line was left out" when the contact or neighbour guard took lines out before the draft saw them.
import { describe, expect, it } from 'vitest';
import { MEETING_PORTAL_UPDATE_DECISIONS_MAX, MEETING_PORTAL_UPDATE_ITEMS_MAX } from '../src/index.ts';
import { buildDeterministicPortalUpdateDraft } from '../src/meeting-portal-update.ts';

const base = {
  language: 'vi' as const,
  meetingTitle: 'Nghiệm thu tuần 1',
  meetingDate: '2026-10-15',
  summary: '',
  decisions: ['Chốt bố cục trang chủ'],
  items: [] as { title: string; whenDate: string | null }[],
};

describe('buildDeterministicPortalUpdateDraft: decisionsKeptOut & itemsKeptOut (#9110, #13352)', () => {
  it('adds the decisions and items the source kept out to the lines left out, and nothing to the text', () => {
    const draft = buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 2 });
    expect(draft.leftOut).toEqual({ summary: false, lines: 2 });
    expect(draft.bodyMd).toContain('Chốt bố cục trang chủ');

    const withItems = buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: 3 });
    expect(withItems.leftOut).toEqual({ summary: false, lines: 3 });
    expect(withItems.bodyMd).toContain('Chốt bố cục trang chủ');

    const both = buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 2, itemsKeptOut: 3 });
    expect(both.leftOut).toEqual({ summary: false, lines: 5 });
    expect(both.bodyMd).toContain('Chốt bố cục trang chủ');
  });

  it('adds to the lines the draft leaves out itself, and ignores negative, non-finite, or fractional parts', () => {
    const own = buildDeterministicPortalUpdateDraft({
      ...base,
      decisions: ['Chốt bố cục trang chủ', 'Giảm giá 10% cho khách B'],
      items: [{ title: 'Gọi 0912345678 xác nhận', whenDate: null }],
      decisionsKeptOut: 1,
      itemsKeptOut: 2,
    });
    expect(own.leftOut?.lines).toBe(5);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: -3 }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: Number.NaN }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: Number.POSITIVE_INFINITY }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 1.9 }).leftOut?.lines).toBe(1);
    expect(buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: -2 }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: Number.NaN }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: Number.POSITIVE_INFINITY }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: 2.8 }).leftOut?.lines).toBe(2);
  });

  it('never gives a count the draft shape refuses and tolerates throwing getters', () => {
    const maxLines = MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX;
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 100_000 }).leftOut?.lines).toBe(maxLines);
    expect(buildDeterministicPortalUpdateDraft({ ...base, itemsKeptOut: 100_000 }).leftOut?.lines).toBe(maxLines);
    expect(
      buildDeterministicPortalUpdateDraft({
        ...base,
        decisionsKeptOut: Number.MAX_VALUE,
        itemsKeptOut: Number.MAX_VALUE,
      }).leftOut?.lines,
    ).toBe(maxLines);

    const throwingDecision = Object.defineProperty({ ...base }, 'decisionsKeptOut', {
      enumerable: true,
      get() {
        throw new Error('boom:decisionsKeptOut');
      },
    });
    expect(buildDeterministicPortalUpdateDraft(throwingDecision).leftOut?.lines).toBe(0);

    const throwingItem = Object.defineProperty({ ...base }, 'itemsKeptOut', {
      enumerable: true,
      get() {
        throw new Error('boom:itemsKeptOut');
      },
    });
    expect(buildDeterministicPortalUpdateDraft(throwingItem).leftOut?.lines).toBe(0);
  });
});
