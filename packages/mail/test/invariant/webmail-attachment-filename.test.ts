// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): outbound attachment filename header/parameter injection security invariants (#13793).
// Self-contained: imports only vitest and the mail module under test.
import { describe, expect, it } from 'vitest';
import { buildOutboundRfc822, type OutboundRfc822Attachment } from '../../src/index.ts';

function buildRaw(attachment: Partial<OutboundRfc822Attachment> & { filename: string }): string {
  return buildOutboundRfc822({
    from: { email: 'sales@example.com' },
    to: [{ email: 'client@example.com' }],
    subject: 'Files',
    bodyText: 'Hello',
    rfcMessageId: '<files-1@example.com>',
    attachments: [{ contentType: 'application/pdf', content: Buffer.from('%PDF-1.7'), ...attachment }],
  }).rawRfc822;
}

/** Header lines of the file part, still folded. */
function filePartHeaders(raw: string): string[] {
  const part = raw.split(/\r\n--ludy-(?:mix|rel)-[0-9a-f]+\r\n/).find((p) => p.includes('Content-Disposition:'));
  return part!.slice(0, part!.indexOf('\r\n\r\n')).split('\r\n');
}

/** Name in `Content-Disposition`, read as RFC 2231 says: sections in order, joined, then percent-decoded. */
function dispositionName(raw: string): string {
  const header = filePartHeaders(raw).join('\n').replace(/\n /g, ' ').split('\n').find((l) => l.startsWith('Content-Disposition:'))!;
  const single = /; filename\*=UTF-8''([^;]*)$/.exec(header);
  if (single) return decodeURIComponent(single[1]!);
  const sections = [...header.matchAll(/; filename\*(\d+)\*=([^;]*)/g)];
  expect(sections.map((s) => Number(s[1]))).toEqual(sections.map((_, i) => i));
  // Each section decodes alone, so no character is split between two of them.
  return sections.map((s, i) => decodeURIComponent(i === 0 ? s[2]!.replace(/^UTF-8''/, '') : s[2]!)).join('');
}

describe('outbound attachment file name header-injection invariants (#13793)', () => {
  it('never lets a name add a header or a parameter', () => {
    const hostile = 'giá"\r\nBcc: attacker@evil.test\r\nX: "; filename="x.exe';
    const raw = buildRaw({ filename: hostile });
    expect(raw).toMatch(/^[\x20-\x7e\r\n]*$/);
    expect(raw).not.toMatch(/^(?:Bcc|X):/m);
    expect(raw).not.toContain('filename="x.exe');
    expect(dispositionName(raw)).toBe('giá___Bcc: attacker@evil.test__X: _; filename=_x.exe');

    const asciiHostile = buildRaw({ filename: 'a"\r\nBcc: attacker@evil.test' });
    expect(asciiHostile).toMatch(/^[\x20-\x7e\r\n]*$/);
    expect(asciiHostile).not.toMatch(/^Bcc:/m);
    expect(asciiHostile).toContain('filename="a___Bcc: attacker@evil.test"');

    // Half a surrogate pair is replaced, not thrown on.
    expect(dispositionName(buildRaw({ filename: 'x\ud83d.pdf' }))).toBe('x\ufffd.pdf');
  });
});
