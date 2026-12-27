// SPDX-License-Identifier: AGPL-3.0-only
// The portal update draft counts the decisions the source read kept out for a contact detail (#9110), so the screen still says "a line was left out" when the neighbour guard took a decision out before the draft saw it.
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

describe('buildDeterministicPortalUpdateDraft: decisionsKeptOut (#9110)', () => {
  it('adds the decisions the source kept out to the lines left out, and nothing to the text', () => {
    const draft = buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 2 });
    expect(draft.leftOut).toEqual({ summary: false, lines: 2 });
    expect(draft.bodyMd).toContain('Chốt bố cục trang chủ');
  });

  it('adds to the lines the draft leaves out itself, and ignores negative, non-finite, or fractional parts', () => {
    const own = buildDeterministicPortalUpdateDraft({
      ...base,
      decisions: ['Chốt bố cục trang chủ', 'Giảm giá 10% cho khách B'],
      decisionsKeptOut: 1,
    });
    expect(own.leftOut?.lines).toBe(2);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: -3 }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: Number.NaN }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: Number.POSITIVE_INFINITY }).leftOut?.lines).toBe(0);
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 1.9 }).leftOut?.lines).toBe(1);
  });

  it('never gives a count the draft shape refuses and tolerates a throwing getter', () => {
    const draft = buildDeterministicPortalUpdateDraft({ ...base, decisionsKeptOut: 100_000 });
    expect(draft.leftOut?.lines).toBe(MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX);

    const throwing = Object.defineProperty({ ...base }, 'decisionsKeptOut', {
      enumerable: true,
      get() {
        throw new Error('boom:decisionsKeptOut');
      },
    });
    expect(buildDeterministicPortalUpdateDraft(throwing).leftOut?.lines).toBe(0);
  });
});
