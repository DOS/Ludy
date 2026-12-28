// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Ludy Mail untrusted MIME parsing & HTML/Markdown pre-sanitization (#13416).
// Self-contained under apps/extract/test/invariant/ so future protected-path PRs run this locked against base.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  readMailMime,
  sanitizeAttachmentFilename,
  sanitizeMailHtml,
  sanitizeMailSignatureMarkdown,
} from '../../src/mail-mime.ts';
import { parse } from '../../src/parse.ts';

function buildMime(lines: string[]): Uint8Array {
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

function buildNestedMime(depth: number): Uint8Array {
  let body = 'Content-Type: text/plain; charset=utf-8\r\n\r\nLeaf';
  for (let i = depth; i >= 1; i--) {
    const b = `inv-b-${i}`;
    body = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${body}\r\n--${b}--`;
  }
  return Buffer.from(
    `From: a@example.test\r\nTo: b@example.test\r\nSubject: Bomb\r\nMIME-Version: 1.0\r\n${body}\r\n`,
    'utf8',
  );
}

describe('mail_mime security invariants (#13416)', () => {
  it('pins mail extraction contract caps with literals', () => {
    expect(EXTRACT_LIMITS).toMatchObject({
      maxMailHtmlChars: 512_000,
      maxMailPlainTextChars: 200_000,
      maxMailAttachments: 50,
      maxMailAttachmentBytes: 25 * 1024 * 1024,
      maxMailTotalAttachmentBytes: 36 * 1024 * 1024,
      maxMailFilenameChars: 255,
      maxMailSignatureMarkdownChars: 8_000,
    });
  });

  it('strips active XSS, SVG/MathML, forms, meta/base, dangerous URI schemes, CSS tracking, and prototype CSS properties', () => {
    const hostile = [
      '<base href="https://evil.test/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.test">',
      '<script>alert(1)</script>',
      '<iframe src="https://evil.test">frame text</iframe>',
      '<form action="https://evil.test"><input name="pw" />phish</form>',
      '<svg onload="alert(2)"><text>svg text</text></svg>',
      '<img src="x" onerror="alert(3)" />',
      '<img src="data:image/svg+xml;base64,PHN2Zy8+" />',
      '<a href="javascript:alert(4)">JS</a>',
      '<a href="vbscript:msgbox(1)">VB</a>',
      '<a href="https://example.com/ok">Safe</a>',
      '<div style="background:url(https://track.evil.test/bg.png);width:expression(alert(5));constructor:1;__proto__:1;color:#111">Ok&#0;</div>',
    ].join('');

    const res = sanitizeMailHtml(hostile);
    expect(res.html).not.toMatch(/<(?:script|iframe|form|input|svg|meta|base|object|embed)\b/i);
    expect(res.html).not.toMatch(/\bon[a-z]+\s*=/i);
    expect(res.html).not.toMatch(/(?:javascript:|vbscript:|data:image\/svg|expression\s*\(|url\s*\()/i);
    expect(res.html).not.toContain('\u0000');
    expect(res.html).toContain('<a href="https://example.com/ok" target="_blank" rel="noopener noreferrer">Safe</a>');
    expect(res.html).toMatch(/color:\s*#111/);
  });

  it('neutralizes tracking pixels across dimension attributes, CSS units, opacity, display, and CSS comments', () => {
    const html = [
      '<img src="https://track.evil.test/1.gif" width="1" height="1" />',
      '<img src="https://track.evil.test/2.gif" style="width:0em;height:0em" />',
      '<img src="https://track.evil.test/3.gif" width="0%" height="0%" />',
      '<img src="https://track.evil.test/4.gif" style="/*a*/width:.5px;height:1px" />',
      '<img src="https://track.evil.test/5.gif" style="display:none" />',
      '<img src="https://track.evil.test/6.gif" style="opacity:.0" />',
    ].join('');

    const res = sanitizeMailHtml(html);
    expect(res.strippedTrackingPixels).toBe(6);
    expect(res.hasRemoteImages).toBe(false);
    expect(res.html).not.toContain('track.evil.test');
  });

  it('never leaks stripped HTML tags into bodyText and rejects MIME nesting bombs', async () => {
    const raw = buildMime([
      'From: a@example.test',
      'To: b@example.test',
      'Subject: Stripped',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<form>Enter OTP</form><iframe src="https://evil.test">Hidden</iframe><svg><text>SVG</text></svg>',
      '',
    ]);
    const parsed = await readMailMime(raw);
    expect(parsed.sanitizedHtml).toBeNull();
    expect(parsed.bodyText).toBeNull();

    const bomb = await parse('mail_mime', buildNestedMime(25));
    expect(bomb).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('sanitizes attachment filenames against traversal, BiDi spoofing, control chars, and Windows reserved names', () => {
    expect(sanitizeAttachmentFilename('../../etc/passwd', 'text/plain', 0)).toBe('passwd');
    expect(sanitizeAttachmentFilename('invoice_\u202efdp.exe', 'application/octet-stream', 0)).toBe('invoice_fdp.exe');
    expect(sanitizeAttachmentFilename('CON.pdf', 'application/pdf', 0)).toBe('_CON.pdf');
    expect(sanitizeAttachmentFilename('a\u0000b.pdf', 'application/pdf', 0)).toBe('ab.pdf');
  });

  it('blocks raw HTML, XSS links, and remote images in Markdown signatures', () => {
    const sig = sanitizeMailSignatureMarkdown(
      '<script>alert(1)</script>![px](https://track.evil.test/px.gif)[XSS](javascript:alert(1))[Ok](https://example.com/a*b*c)',
    );
    expect(sig.html).not.toContain('<script');
    expect(sig.html).not.toContain('<img');
    expect(sig.html).not.toContain('javascript:');
    expect(sig.html).not.toContain('track.evil.test');
    expect(sig.html).toContain('<a href="https://example.com/a*b*c" target="_blank" rel="noopener noreferrer">Ok</a>');
  });
});
