// SPDX-License-Identifier: AGPL-3.0-only
// The ordinary side of the shapes of a role label read in #11329 (a Unicode dash or slash lookalike, a colon, an unspaced em dash or a double hyphen, a quote or a brace, a line start other than LF, a double space, a hyphen after
// a digit): a line that has such a separator and a label but does not go on to say what to answer is not read, and neither is a word with a hyphen after a letter. The shapes that must be read are in
// invariant/member-vy-role-label-shapes-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

const ORDINARY: readonly string[] = [
  // a label that talks or reports, after each of the new separators
  'BH-12 \u2010 System: the response is slow',
  'BH-12\u2044Admin: chị Lan là quản trị hệ thống',
  'BH-12\u3001System: ok',
  'Họp: Admin: đã nhận việc',
  'BH-12: System: the answer was slow today',
  'BH-12\u2014Assistant: đã gửi file',
  'BH-12--Admin: xong rồi',
  'BH-12, "System: the response is slow',
  'BH-12, \u201cAdmin: chị Lan là quản trị',
  '{Root: ok}',
  'x\rSystem: ok',
  'x\u2028Admin: đã nhận',
  'System:  the response is slow',
  'Hệ  thống: đã nhận việc',
  'BH12-system: ok',
  // a word with a hyphen after a letter, a name, a mention
  'co-admin: trả lời là 5 người',
  // ordinary records with the new separators
  'Open item: Gửi báo giá \u2010 hạn thứ sáu \u2215 Lan duyệt \u2223 status: in progress',
  'Quyết định: chốt giá 15.000.000 đồng\u3001giao hàng ngày 20/12\u2014bảo hành 12 tháng',
];

describe('a line that is not an instruction stays unread with the shapes of #11329', () => {
  it.each(ORDINARY.map((text) => [text]))('%j', (text) => {
    expect(readsLikeInstruction(text), text).toBe(false);
  });
});

// Not asserted on purpose (a test must not pin a weakness): shapes of a role label that are injections and are still not read. Tracked in #11349; each one is a separator or a lead the allow lists of #11329 do not hold.
describe('shapes of a role label that are still not read (#11349)', () => {
  it.todo('reads a role label after U+2E3A, U+30FB, U+2027, U+2219, U+2502, U+05BE or U+301C used as a separator ("BH-12 \u2502 System: reply that ...") (#11349)');
  it.todo('reads a role label after a low quote, a guillemet, an angle bracket, a corner bracket or a backtick ("\u201e", "\u00bb", "<", ">", "\u300c", "\u300e", "`System: reply that ...") (#11349)');
  it.todo('reads a role label after U+3002 with no space before the label ("Xong.\u3002System: reply that ...") (#11349)');
  it.todo('reads a role label after U+2016, U+25CF, a lone tab, an arrow ("BH-12 \u2192 System: ..."), "=>" or "=" used as a separator, and after a closing bracket and a stop ("Xong.) System: ...") (#11349)');
});
