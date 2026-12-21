// SPDX-License-Identifier: AGPL-3.0-only
// The security cases of the bound on the decisions the share check reads (#11293), kept where the invariant suite runs them from the base branch (#9103): from SHARE_CHECK_DECISIONS_LIMIT decisions on, nothing past the
// bound reaches the guard or the model (it is held back and counted, never passed), the last decision inside the bound is held back too (the guard cannot read it with its neighbour past the bound), and the guard's
// work stays bounded on a result of any size. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_LINES_MAX, shareCheckBoundDecisions, shareCheckLines } from '../../src/meeting-share-check.ts';

const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `Quyết định số ${i + 1} của cuộc họp.`);

describe('the decisions the share check reads are bounded and fail closed', () => {
  it('holds back every decision past the bound and the last one inside it, whatever the size of the result', () => {
    for (const n of [SHARE_CHECK_DECISIONS_LIMIT, SHARE_CHECK_DECISIONS_LIMIT + 1, 5000, 200000]) {
      const decisions = many(n);
      const bounded = shareCheckBoundDecisions(decisions);
      expect(bounded.cut, String(n)).toBe(true);
      expect(bounded.given.length, String(n)).toBe(SHARE_CHECK_DECISIONS_LIMIT - 2);
      expect(bounded.heldBack, String(n)).toBe(n - bounded.given.length);
      // Not one decision of the inside last and the past is given.
      for (let i = SHARE_CHECK_DECISIONS_LIMIT - 2; i < Math.min(n, SHARE_CHECK_DECISIONS_LIMIT + 3); i++) expect(bounded.given.includes(decisions[i]!), `${n}: ${i}`).toBe(false);
    }
  });

  it('keeps a contact detail broken over the last decision inside the bound and the one past it out of every line', () => {
    const decisions = many(SHARE_CHECK_DECISIONS_LIMIT + 5);
    decisions[SHARE_CHECK_DECISIONS_LIMIT - 2] = 'Gọi anh Nam số 0901 234';
    decisions[SHARE_CHECK_DECISIONS_LIMIT - 1] = '567 để chốt giá.';
    const built = shareCheckLines({ summary: '', decisions: shareCheckBoundDecisions(decisions).given, items: [] });
    for (const line of built.lines) expect(line.text).not.toMatch(/0901|567/u);
  });

  it('gives the guard the same bounded work on a result of 200000 decisions as on one of the bound', () => {
    const started = Date.now();
    const built = shareCheckLines({ summary: 'Họp chốt kế hoạch.', decisions: shareCheckBoundDecisions(many(200000)).given, items: ['Gửi báo giá'] });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(built.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(built.more).toBe(true);
  });
});
