// SPDX-License-Identifier: AGPL-3.0-only
// The share check keeps out a line whose SENT form holds a contact detail (#9072, PO security review of #9073): it sends 299 units and an ellipsis, and "…" is "..." under NFKC, so a cut that stops right after a
// domain ("acme.com" then "1 rồi" cut away) makes a bare domain that the whole text hides. The existing tests are in meeting-share-check.test.ts and are unchanged.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_LINE_CHARS, shareCheckFlat, shareCheckLines } from '../src/meeting-share-check.ts';

const HEAD = 'Khách hỏi giá ';
// A sentence whose domain ends exactly at the last unit before the ellipsis of the sent form.
const padded = (domain: string, tail: string): string => `${HEAD}${'a'.repeat(SHARE_CHECK_LINE_CHARS - 1 - HEAD.length - 1 - domain.length)} ${domain}${tail}`;
const DOMAINS: ReadonlyArray<readonly [string, string]> = [
  ['acme.com', '1 rồi'],
  ['congty.vn', '2024 rồi'],
  ['shopee.vn', '5 rồi'],
];

describe('shareCheckLines: the sent form is the form that is read', () => {
  it('sends the cut with an ellipsis for these inputs, so the cut really ends on the domain', () => {
    for (const [domain, tail] of DOMAINS) expect(shareCheckFlat(padded(domain, tail)).normalize('NFKC').endsWith(`${domain}...`), domain).toBe(true);
  });

  it('keeps out a decision whose cut ends on a domain, and says so in skipped', () => {
    for (const [domain, tail] of DOMAINS) {
      const out = shareCheckLines({ summary: '', decisions: [padded(domain, tail), 'Giữ giá cũ'], items: [] });
      expect(out.lines.map((l) => l.text), domain).toEqual(['Giữ giá cũ']);
      expect(out.skipped, domain).toBe(1);
    }
  });

  it('keeps out a summary sentence whose cut ends on a domain, and an item title', () => {
    for (const [domain, tail] of DOMAINS) {
      const sentence = padded(domain, tail);
      const fromSummary = shareCheckLines({ summary: `Họp về giá.\n${sentence}\nChốt kế hoạch.`, decisions: [], items: [] });
      expect(JSON.stringify(fromSummary.lines), domain).not.toContain(domain);
      expect(fromSummary.skipped, domain).toBeGreaterThanOrEqual(1);
      const fromItem = shareCheckLines({ summary: '', decisions: [], items: [sentence, 'Soạn hợp đồng'] });
      expect(fromItem.lines.map((l) => l.text), domain).toEqual(['Soạn hợp đồng']);
    }
  });

  it('keeps a long sentence that holds no domain at its cut', () => {
    const out = shareCheckLines({ summary: '', decisions: [`${HEAD}${'a'.repeat(400)} rồi`], items: [] });
    expect(out.lines).toHaveLength(1);
    expect(out.skipped).toBe(0);
  });
});
