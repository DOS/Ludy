// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { DECISIONS_OFFSET_MAX, DECISIONS_PAGE_MAX, zDecisionRegister, zDecisionRegisterInput } from '../src/meeting-decisions.ts';

const id = '0198a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b';

describe('the decision register input (#6257)', () => {
  it('takes no filter at all, and every filter alone', () => {
    expect(zDecisionRegisterInput.safeParse({}).success).toBe(true);
    for (const input of [{ q: 'chiet khau' }, { seriesId: id }, { dealId: id }, { projectId: id }, { from: '2026-12-01' }, { to: '2026-12-31' }, { limit: 10, offset: 20 }]) {
      expect(zDecisionRegisterInput.safeParse(input).success).toBe(true);
    }
  });

  it('trims the words and refuses a NUL, a long text, an unknown key and a bad id', () => {
    expect(zDecisionRegisterInput.parse({ q: '  giá  ' }).q).toBe('giá');
    expect(zDecisionRegisterInput.safeParse({ q: 'a\u0000b' }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ q: 'x'.repeat(201) }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ extra: 1 }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ seriesId: 'not-an-id' }).success).toBe(false);
  });

  it('refuses a day that is not a calendar form, two days the wrong way round, and a page beyond the caps', () => {
    for (const bad of ['2026-13-01', '2026-00-10', '2026-12-32', '2026-02-31', '2026-04-31', '12/01/2026', '2026-1-1', '']) {
      expect(zDecisionRegisterInput.safeParse({ from: bad }).success).toBe(false);
    }
    expect(zDecisionRegisterInput.safeParse({ from: '2026-12-10', to: '2026-12-09' }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ from: '2026-12-10', to: '2026-12-10' }).success).toBe(true);
    expect(zDecisionRegisterInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ limit: DECISIONS_PAGE_MAX + 1 }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ limit: DECISIONS_PAGE_MAX }).success).toBe(true);
    expect(zDecisionRegisterInput.safeParse({ offset: -1 }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ offset: DECISIONS_OFFSET_MAX + 1 }).success).toBe(false);
    expect(zDecisionRegisterInput.safeParse({ offset: DECISIONS_OFFSET_MAX }).success).toBe(true);
  });
});

describe('the decision register answer (#6257)', () => {
  const row = { meetingId: id, meetingTitle: 'Họp', heldAt: '2026-12-01T02:00:00.000Z', heldOn: '2026-12-01', seriesId: null, position: 1, text: 'Tăng giá' };
  it('holds rows, whether there is a next page, and the filters on offer', () => {
    expect(zDecisionRegister.safeParse({ rows: [row], hasMore: false, series: [{ seriesId: id, title: 'Họp tuần', meetings: 2 }], deals: [id], projects: [] }).success).toBe(true);
  });
  it('refuses a row that carries more than the register shows (strict), a place of 0 and a text over the cap', () => {
    expect(zDecisionRegister.safeParse({ rows: [{ ...row, extra: 1 }], hasMore: false, series: [], deals: [], projects: [] }).success).toBe(false);
    expect(zDecisionRegister.safeParse({ rows: [{ ...row, position: 0 }], hasMore: false, series: [], deals: [], projects: [] }).success).toBe(false);
    expect(zDecisionRegister.safeParse({ rows: [{ ...row, text: 'x'.repeat(501) }], hasMore: false, series: [], deals: [], projects: [] }).success).toBe(false);
  });
});
