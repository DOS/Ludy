// SPDX-License-Identifier: AGPL-3.0-only
// Security and contract tests for Ludy Mail RFC 5322 MIME parsing, deterministic allowlist HTML pre-sanitization,
// tracking-pixel removal, attachment filename sanitization, and Markdown signature sanitization (#13416).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EXTRACT_KINDS, EXTRACT_LIMITS, zExtractResponse, zExtractSuccess } from '@ludy/extract-contract';
import {
  readMailMime,
  sanitizeAttachmentFilename,
  sanitizeMailHtml,
  sanitizeMailSignatureMarkdown,
} from '../src/mail-mime.ts';
import { parse } from '../src/parse.ts';
import { createExtractApp } from '../src/server.ts';

const encode = (text: string) => new TextEncoder().encode(text);

function buildMime(parts: string[]): Uint8Array {
  return encode(parts.join('\r\n'));
}

function buildNestedMimeBomb(depth: number): Uint8Array {
  const lines = [
    'From: attacker@evil.test',
    'To: victim@ludy.test',
    'Subject: Deep MIME bomb',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b0"',
    '',
  ];
  for (let i = 0; i < depth; i++) {
    lines.push(`--b${i}`);
    if (i === depth - 1) {
      lines.push('Content-Type: text/plain; charset=utf-8', '', 'leaf');
    } else {
      lines.push(`Content-Type: multipart/mixed; boundary="b${i + 1}"`, '');
    }
  }
  for (let i = depth - 1; i >= 0; i--) {
    lines.push(`--b${i}--`);
  }
  lines.push('');
  return encode(lines.join('\r\n'));
}

function buildManyAttachmentsMime(count: number): Uint8Array {
  const lines = [
    'From: sender@company.test',
    'To: inbox@ludy.test',
    'Subject: Many attachments',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="many"',
    '',
    '--many',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Body text',
  ];
  const payload = Buffer.from('x').toString('base64');
  for (let i = 0; i < count; i++) {
    lines.push(
      '--many',
      'Content-Type: application/octet-stream',
      `Content-Disposition: attachment; filename="file-${i + 1}.txt"`,
      'Content-Transfer-Encoding: base64',
      '',
      payload,
    );
  }
  lines.push('--many--', '');
  return encode(lines.join('\r\n'));
}

describe('mail_mime contract registration', () => {
  it('registers mail_mime in EXTRACT_KINDS', () => {
    expect(EXTRACT_KINDS).toContain('mail_mime');
  });
});

describe('sanitizeMailHtml allowlist pre-sanitizer', () => {
  it('strips script, iframe, object, embed, applet, form, base, meta http-equiv, svg, math, and inline event handlers', () => {
    const hostile = [
      '<html><head>',
      '<base href="https://phish.evil.test/" />',
      '<meta http-equiv="refresh" content="0;url=https://phish.evil.test/" />',
      '<style>body { background: url(https://track.evil.test/css.gif); }</style>',
      '</head><body onload="alert(1)">',
      '<script>alert("xss1")</script>',
      '<ScRiPt src="https://evil.test/x.js">alert("xss2")</ScRiPt>',
      '<svg onload="alert(2)"><script>alert(3)</script></svg>',
      '<math><mtext><script>alert(4)</script></mtext></math>',
      '<iframe src="https://evil.test/frame" srcdoc="<script>alert(5)</script>">fallback</iframe>',
      '<object data="https://evil.test/a.swf"></object>',
      '<embed src="https://evil.test/b.swf" />',
      '<applet code="Evil.class"></applet>',
      '<form action="https://evil.test/steal" method="POST"><input name="pw" /><button>Submit</button></form>',
      '<noscript><img src="https://evil.test/ns.gif" onerror="alert(6)" /></noscript>',
      '<template><script>alert(7)</script></template>',
      '<p onclick="alert(8)" onmouseover="alert(9)" id="clobber" name="clobber">Safe business text</p>',
      '<img src="x" onerror="alert(10)" />',
      '</body></html>',
    ].join('\n');

    const { html, hasRemoteImages, strippedTrackingPixels } = sanitizeMailHtml(hostile);
    expect(html).toContain('Safe business text');
    for (const forbidden of [
      '<script',
      'alert(',
      '<iframe',
      'srcdoc',
      '<object',
      '<embed',
      '<applet',
      '<form',
      '<input',
      '<button',
      '<base',
      '<meta',
      'http-equiv',
      '<style',
      '<svg',
      '<math',
      '<noscript',
      '<template',
      'onload',
      'onclick',
      'onmouseover',
      'onerror',
      'id="clobber"',
      'name="clobber"',
      'phish.evil.test',
      'track.evil.test',
    ]) {
      expect(html.toLowerCase(), forbidden).not.toContain(forbidden.toLowerCase());
    }
    expect(hasRemoteImages).toBe(false);
    expect(strippedTrackingPixels).toBe(0);
  });

  it('blocks javascript:, vbscript:, data:text/html, and protocol-relative links while rewriting safe links with target and rel', () => {
    const input = [
      '<a href="javascript:alert(1)">js1</a>',
      '<a href="JaVaScRiPt:alert(2)">js2</a>',
      '<a href="java\tscript:alert(3)">js3</a>',
      '<a href="&#106;avascript:alert(4)">js4</a>',
      '<a href="vbscript:msgbox(1)">vbs</a>',
      '<a href="data:text/html,<script>alert(5)</script>">data</a>',
      '<a href="//evil.test/phish">proto-rel</a>',
      '<a href="https://ludy.vn/invoices/123?tab=pdf" target="_self" rel="opener">Invoice</a>',
      '<a href="http://partner.example.test/quote">Quote</a>',
      '<a href="mailto:ketoan@company.example">Email Accountant</a>',
    ].join('\n');

    const { html } = sanitizeMailHtml(input);
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html.toLowerCase()).not.toContain('vbscript:');
    expect(html.toLowerCase()).not.toContain('data:text/html');
    expect(html).not.toContain('//evil.test');
    expect(html).not.toContain('target="_self"');
    expect(html).not.toContain('rel="opener"');
    expect(html).toContain('<a href="https://ludy.vn/invoices/123?tab=pdf" target="_blank" rel="noopener noreferrer">Invoice</a>');
    expect(html).toContain('<a href="http://partner.example.test/quote" target="_blank" rel="noopener noreferrer">Quote</a>');
    expect(html).toContain('<a href="mailto:ketoan@company.example" target="_blank" rel="noopener noreferrer">Email Accountant</a>');
  });

  it('strips CSS url(), expression(), backslash escapes, and position overlays while preserving safe typography styles', () => {
    const input = [
      '<div style="color: #1f2937; font-weight: bold; background-image: url(https://track.evil.test/bg.png); position: fixed; top: 0; z-index: 9999">Notice</div>',
      '<p style="width: expression(alert(1)); background: \\75rl(https://track.evil.test/esc.png); margin: 12px 0; text-align: left">Paragraph</p>',
      '<span style="behavior: url(#default#userData); -moz-binding: url(https://evil.test/xbl); font-size: 14px">Span</span>',
    ].join('\n');

    const { html } = sanitizeMailHtml(input);
    expect(html.toLowerCase()).not.toContain('url(');
    expect(html.toLowerCase()).not.toContain('expression(');
    expect(html.toLowerCase()).not.toContain('track.evil.test');
    expect(html.toLowerCase()).not.toContain('position');
    expect(html.toLowerCase()).not.toContain('z-index');
    expect(html.toLowerCase()).not.toContain('behavior');
    expect(html.toLowerCase()).not.toContain('-moz-binding');
    expect(html).toContain('color:#1f2937');
    expect(html).toContain('font-weight:bold');
    expect(html).toContain('margin:12px 0');
    expect(html).toContain('font-size:14px');
  });

  it('neutralizes remote tracking pixels by default while keeping legitimate https, cid, and safe raster data images', () => {
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const svgData = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+';

    const trackersOnly = [
      '<p>Hello</p>',
      '<img src="https://track.evil.test/p1.gif" width="1" height="1" />',
      '<img src="https://track.evil.test/p2.gif" width="0" height="0" />',
      '<img src="https://track.evil.test/p3.gif" style="width: 1px; height: 1px" />',
      '<img src="https://track.evil.test/p4.gif" style="display: none" />',
      '<img src="https://track.evil.test/p5.gif" style="visibility: hidden" />',
      '<img src="https://track.evil.test/p6.gif" style="opacity: 0" />',
      `<img src="${svgData}" alt="evil-svg" />`,
      '<img src="http://insecure.example.test/banner.png" width="600" height="200" />',
    ].join('\n');

    const resTrackers = sanitizeMailHtml(trackersOnly);
    expect(resTrackers.strippedTrackingPixels).toBe(6);
    expect(resTrackers.hasRemoteImages).toBe(false);
    expect(resTrackers.html).not.toContain('<img');
    expect(resTrackers.html).not.toContain('track.evil.test');
    expect(resTrackers.html).not.toContain('svg+xml');
    expect(resTrackers.html).not.toContain('insecure.example.test');

    const withSafeImages = [
      `<img src="${png1x1}" alt="inline-png" width="32" height="32" />`,
      '<img src="cid:logo-1@company.test" alt="company-logo" width="120" height="40" />',
      '<img src="https://cdn.company.test/hero.png" alt="hero" width="600" height="200" />',
    ].join('\n');

    const resSafe = sanitizeMailHtml(withSafeImages);
    expect(resSafe.strippedTrackingPixels).toBe(0);
    expect(resSafe.hasRemoteImages).toBe(true);
    expect(resSafe.html).toContain(`src="${png1x1}"`);
    expect(resSafe.html).toContain('src="cid:logo-1@company.test"');
    expect(resSafe.html).toContain('src="https://cdn.company.test/hero.png"');
  });
});

describe('sanitizeAttachmentFilename', () => {
  it('strips path traversal, Windows drives, null/control bytes, and BiDi override characters', () => {
    expect(sanitizeAttachmentFilename('../../../etc/passwd', 'text/plain', 0)).toBe('passwd');
    expect(sanitizeAttachmentFilename('..\\..\\windows\\system32\\cmd.exe', 'application/octet-stream', 0)).toBe('cmd.exe');
    expect(sanitizeAttachmentFilename('C:\\Users\\evil\\invoice.pdf', 'application/pdf', 0)).toBe('invoice.pdf');
    expect(sanitizeAttachmentFilename('invoice_\u202egnp.exe', 'application/octet-stream', 0)).toBe('invoice_gnp.exe');
    expect(sanitizeAttachmentFilename('hoa\u0000don\r\n.xml', 'application/xml', 0)).toBe('hoadon.xml');
    expect(sanitizeAttachmentFilename('.../../..', 'application/pdf', 2)).toBe('attachment-3.pdf');
    expect(sanitizeAttachmentFilename(undefined, 'application/xml', 0)).toBe('attachment-1.xml');

    const longName = `${'a'.repeat(300)}.pdf`;
    const sanitized = sanitizeAttachmentFilename(longName, 'application/pdf', 0);
    expect(sanitized.length).toBeLessThanOrEqual(EXTRACT_LIMITS.maxMailFilenameChars);
    expect(sanitized.endsWith('.pdf')).toBe(true);
  });
});

describe('sanitizeMailSignatureMarkdown', () => {
  it('renders safe Markdown formatting and allowlisted links while stripping raw HTML, XSS links, remote images, and BiDi chars', () => {
    const raw = [
      '**Nguyen Van A** \u202e',
      '*Giam doc* | [Website](https://example.com) | [XSS](javascript:alert(1)) | [Data](data:text/html,hi)',
      '![tracker](https://track.evil.test/sig.gif)',
      '<script>alert(1)</script><img src=x onerror=alert(2)>',
      '---',
      '- Hotline: `1900-1234`',
      '- Email: [support@example.com](mailto:support@example.com)',
    ].join('\n');

    const { html, text } = sanitizeMailSignatureMarkdown(raw);
    expect(html).toContain('<strong>Nguyen Van A</strong>');
    expect(html).toContain('<em>Giam doc</em>');
    expect(html).toContain('<a href="https://example.com/" target="_blank" rel="noopener noreferrer">Website</a>');
    expect(html).toContain('<a href="mailto:support@example.com" target="_blank" rel="noopener noreferrer">support@example.com</a>');
    expect(html).toContain('<code>1900-1234</code>');
    expect(html).toContain('<hr />');
    expect(html).not.toContain('\u202e');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('track.evil.test');
    expect(text).toContain('Nguyen Van A');
    expect(text).toContain('1900-1234');
  });
});

describe('readMailMime and sandboxed mail_mime endpoint', () => {
  it('parses RFC 5322 multipart messages with plain text, sanitized HTML, cid inline and regular attachments with SHA-256', async () => {
    const xmlContent = Buffer.from('<HDon><DLHDon><TTChung><SHDon>999</SHDon></TTChung></DLHDon></HDon>', 'utf8');
    const pngContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const raw = buildMime([
      'From: "Ke Toan" <ketoan@supplier.example>',
      'To: "An Nguyen" <an@company.example>',
      'Cc: sales@company.example',
      'Reply-To: billing@supplier.example',
      'Subject: Hoa don thang 12',
      'Date: Mon, 28 Dec 2026 03:30:00 +0000',
      'Message-ID: <msg-2@supplier.example>',
      'In-Reply-To: <msg-1@company.example>',
      'References: <msg-0@company.example> <msg-1@company.example>',
      'Authentication-Results: mx.ludy.test; dkim=pass header.d=supplier.example',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="outer"',
      '',
      '--outer',
      'Content-Type: multipart/alternative; boundary="alt"',
      '',
      '--alt',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Xin gui hoa don thang 12.',
      '--alt',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<div><script>alert(1)</script><p>Xin gui <a href="https://supplier.example/hd">hoa don</a></p><img src="cid:logo@supplier.example" /><img src="https://track.evil.test/px.gif" width="1" height="1" /></div>',
      '--alt--',
      '--outer',
      'Content-Type: image/png',
      'Content-Disposition: inline; filename="logo.png"',
      'Content-ID: <logo@supplier.example>',
      'Content-Transfer-Encoding: base64',
      '',
      pngContent.toString('base64'),
      '--outer',
      'Content-Type: application/xml',
      'Content-Disposition: attachment; filename="../../evil/\u202ehd-999.xml"',
      'Content-Transfer-Encoding: base64',
      '',
      xmlContent.toString('base64'),
      '--outer--',
      '',
    ]);

    const result = await parse('mail_mime', raw);
    expect(result.ok).toBe(true);
    expect(zExtractSuccess.safeParse(result).success).toBe(true);
    if (!result.ok || result.kind !== 'mail_mime') throw new Error('expected mail_mime success');

    const { message } = result;
    expect(message.messageId).toBe('<msg-2@supplier.example>');
    expect(message.inReplyTo).toBe('<msg-1@company.example>');
    expect(message.references).toEqual(['<msg-0@company.example>', '<msg-1@company.example>']);
    expect(message.from).toEqual({ address: 'ketoan@supplier.example', name: 'Ke Toan' });
    expect(message.to).toEqual([{ address: 'an@company.example', name: 'An Nguyen' }]);
    expect(message.cc).toEqual([{ address: 'sales@company.example', name: null }]);
    expect(message.replyTo).toEqual([{ address: 'billing@supplier.example', name: null }]);
    expect(message.subject).toBe('Hoa don thang 12');
    expect(message.sentAt).toBe('2026-12-28T03:30:00.000Z');
    expect(message.bodyText).toBe('Xin gui hoa don thang 12.');
    expect(message.sanitizedHtml).not.toContain('<script');
    expect(message.sanitizedHtml).not.toContain('track.evil.test');
    expect(message.sanitizedHtml).toContain('href="https://supplier.example/hd" target="_blank" rel="noopener noreferrer"');
    expect(message.sanitizedHtml).toContain('src="cid:logo@supplier.example"');
    expect(message.hasRemoteImages).toBe(false);
    expect(message.strippedTrackingPixels).toBe(1);
    expect(message.automated).toBe(false);
    expect(message.multipleFrom).toBe(false);
    expect(message.authResults).toEqual(['mx.ludy.test; dkim=pass header.d=supplier.example']);
    expect(message.truncatedAttachments).toBe(0);
    expect(message.attachments).toHaveLength(2);

    const inlineImg = message.attachments[0];
    expect(inlineImg).toEqual({
      filename: 'logo.png',
      contentType: 'image/png',
      sizeBytes: pngContent.byteLength,
      sha256: createHash('sha256').update(pngContent).digest('hex'),
      isInline: true,
      contentId: 'logo@supplier.example',
      contentBase64: pngContent.toString('base64'),
      truncated: false,
    });

    const xmlAtt = message.attachments[1];
    expect(xmlAtt).toEqual({
      filename: 'hd-999.xml',
      contentType: 'application/xml',
      sizeBytes: xmlContent.byteLength,
      sha256: createHash('sha256').update(xmlContent).digest('hex'),
      isInline: false,
      contentId: null,
      contentBase64: xmlContent.toString('base64'),
      truncated: false,
    });
  });

  it('derives safe plain-text fallback when a message contains only HTML', async () => {
    const raw = buildMime([
      'From: sender@example.test',
      'To: user@example.test',
      'Subject: HTML only',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<h1>Bao gia Q1</h1><script>alert(1)</script><p>Tong tien: 10.000.000 VND</p>',
      '',
    ]);
    const msg = await readMailMime(raw);
    expect(msg.bodyText).toContain('Bao gia Q1');
    expect(msg.bodyText).toContain('Tong tien: 10.000.000 VND');
    expect(msg.bodyText).not.toContain('alert(1)');
  });

  it('rejects deeply nested MIME bombs cleanly with a typed invalid error', async () => {
    const bomb = buildNestedMimeBomb(25);
    const result = await parse('mail_mime', bomb);
    expect(result).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('caps attachments at maxMailAttachments and records truncatedAttachments', async () => {
    const raw = buildManyAttachmentsMime(EXTRACT_LIMITS.maxMailAttachments + 5);
    const result = await parse('mail_mime', raw);
    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'mail_mime') throw new Error('expected mail_mime success');
    expect(result.message.attachments).toHaveLength(EXTRACT_LIMITS.maxMailAttachments);
    expect(result.message.truncatedAttachments).toBe(5);
  });

  it('runs end-to-end inside the Node permission sandbox via POST /extract?kind=mail_mime', async () => {
    const app = createExtractApp();
    const raw = buildMime([
      'From: client@example.test',
      'To: team@ludy.test',
      'Subject: Sandbox check',
      'Message-ID: <sb-1@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Hello <a href="https://ludy.vn">Ludy</a></p><svg onload="alert(1)"></svg><img src="https://cdn.example.test/pic.png" width="400" height="300" />',
      '',
    ]);
    const response = await app.request('/extract?kind=mail_mime', {
      method: 'POST',
      body: new Uint8Array(raw),
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(response.status).toBe(200);
    const parsed = zExtractResponse.parse(await response.json());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.kind !== 'mail_mime') throw new Error('expected mail_mime response');
    expect(parsed.message.sanitizedHtml).toContain('target="_blank" rel="noopener noreferrer"');
    expect(parsed.message.sanitizedHtml).not.toContain('<svg');
    expect(parsed.message.hasRemoteImages).toBe(true);
  }, 15_000);

  it('handles prototype CSS properties, unclosed head, comment/unit tracking pixels, NUL bytes, and raw HTML fallback safely', async () => {
    // Prototype-chain CSS properties must never crash extraction.
    const protoRes = sanitizeMailHtml('<div style="constructor: 1; __proto__: 1; toString: 1; color: #111">Safe</div>');
    expect(protoRes.html).toMatch(/color:\s*#111/);
    expect(protoRes.html).not.toContain('constructor');
    expect(protoRes.html).not.toContain('__proto__');

    // Malformed HTML missing </head> keeps body content while dropping head-level tags.
    const unclosedHead = sanitizeMailHtml('<head><meta charset="utf-8"><title>Secret</title><p>Invoice #123</p>');
    expect(unclosedHead.html).toContain('<p>Invoice #123</p>');
    expect(unclosedHead.html).not.toContain('Secret');

    // Tracking pixels hidden via 0em, 0%, .5px, .0 opacity, or CSS comments are stripped.
    const sneakyTrackers = sanitizeMailHtml([
      '<img src="https://track.evil.test/a.gif" style="width: 0em; height: 0em" />',
      '<img src="https://track.evil.test/b.gif" width="0%" height="0%" />',
      '<img src="https://track.evil.test/c.gif" style="/*bypass*/width: .5px; height: 1px" />',
      '<img src="https://track.evil.test/d.gif" style="opacity: .0" />',
      '<p>Body</p>',
    ].join(''));
    expect(sneakyTrackers.strippedTrackingPixels).toBe(4);
    expect(sneakyTrackers.hasRemoteImages).toBe(false);
    expect(sneakyTrackers.html).not.toContain('track.evil.test');

    // HTML-only email whose tags are entirely stripped must NOT leak raw form/iframe/svg text into bodyText.
    const strippedOnlyMime = buildMime([
      'From: attacker@example.test',
      'To: user@example.test',
      'Subject: Stripped HTML',
      'Date: 01 Jan 10000 00:00:00 GMT',
      'References: <bad\u0000id@evil.test> <good-id@example.test>',
      'Authentication-Results: mx.example.test; dkim=pass\u0000tail',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<form><input value="phish" />Enter password</form><iframe src="https://evil.test">Hidden iframe</iframe>',
      '',
    ]);
    const parsedStripped = await readMailMime(strippedOnlyMime);
    expect(parsedStripped.sanitizedHtml).toBeNull();
    expect(parsedStripped.bodyText).toBeNull();
    expect(parsedStripped.sentAt).toBeNull();
    expect(parsedStripped.references).toEqual(['<good-id@example.test>']);
    expect(parsedStripped.authResults[0]).not.toContain('\u0000');

    // HTML-only fallback strips BiDi controls and literal NUL bytes (and numeric &#0; never yields NUL).
    const bidiHtmlMime = buildMime([
      'From: sender@example.test',
      'To: user@example.test',
      'Subject: BiDi HTML',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Hello \u202eWorld\u0000!</p>',
      '',
    ]);
    const parsedBidi = await readMailMime(bidiHtmlMime);
    expect(parsedBidi.sanitizedHtml).not.toContain('\u0000');
    expect(parsedBidi.bodyText).toBe('Hello World!');
    expect(sanitizeMailHtml('<p>Zero&#0;Entity</p>').html).not.toContain('\u0000');
  });

  it('closes tags cleanly on oversized HTML, recomputes hasRemoteImages after truncation, preserves attachment disposition, and keeps URLs intact in Markdown signatures', async () => {
    // Oversized HTML closes open tags cleanly within maxMailHtmlChars and drops hasRemoteImages if image was past the cap.
    const huge = `<div><p><b>${'x'.repeat(EXTRACT_LIMITS.maxMailHtmlChars + 500)}</b></p><img src="https://cdn.example.test/tail.png" width="400" height="300" /></div>`;
    const capped = sanitizeMailHtml(huge);
    expect(capped.html.length).toBeLessThanOrEqual(EXTRACT_LIMITS.maxMailHtmlChars);
    expect(capped.html.endsWith('</b></p></div>')).toBe(true);
    expect(capped.hasRemoteImages).toBe(false);

    // Markdown signature URLs with '*' must not be corrupted into %3Cem%3E.
    const sig = sanitizeMailSignatureMarkdown('[Docs](https://example.com/abc*def*ghi) and [A](https://a.test/*) and [B](https://b.test/*)');
    expect(sig.html).toContain('href="https://example.com/abc*def*ghi"');
    expect(sig.html).toContain('href="https://a.test/*"');
    expect(sig.html).toContain('href="https://b.test/*"');
    expect(sig.html).not.toContain('%3Cem%3E');

    // Windows reserved device names and early-dot long filenames.
    expect(sanitizeAttachmentFilename('CON.pdf', 'application/pdf', 0)).toBe('_CON.pdf');
    expect(sanitizeAttachmentFilename('nul', 'text/plain', 0)).toBe('_nul');
    const longEarlyDot = sanitizeAttachmentFilename(`a.${'b'.repeat(300)}`, 'text/plain', 0);
    expect(longEarlyDot.length).toBe(EXTRACT_LIMITS.maxMailFilenameChars);
    expect(longEarlyDot.startsWith('a.bbb')).toBe(true);

    // Explicit Content-Disposition: attachment with Content-ID stays isInline: false.
    const raw = buildMime([
      'From: billing@example.test',
      'To: ap@example.test',
      'Subject: Invoice with CID',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="mix-cid"',
      '',
      '--mix-cid',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Attached PDF invoice.',
      '--mix-cid',
      'Content-Type: application/pdf; name="invoice.pdf"',
      'Content-Disposition: attachment; filename="invoice.pdf"',
      'Content-ID: <inv-1@example.test>',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('%PDF-1.4\n').toString('base64'),
      '--mix-cid--',
      '',
    ]);
    const msg = await readMailMime(raw);
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0]?.isInline).toBe(false);
    expect(msg.attachments[0]?.contentId).toBe('inv-1@example.test');
  });

  describe('what counts as a picture shown in the email (#13671)', () => {
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    const part = (type: string, headers: string[], bytes: Buffer = png) => [
      '--rel',
      `Content-Type: ${type}`,
      ...headers,
      'Content-Transfer-Encoding: base64',
      '',
      bytes.toString('base64').replace(/(.{76})/g, '$1\r\n'),
    ];
    const mail = (html: string, parts: string[][]) =>
      buildMime([
        'From: a@example.test',
        'To: b@example.test',
        'Subject: Pictures',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="rel"',
        '',
        '--rel',
        'Content-Type: text/html; charset=utf-8',
        '',
        html,
        ...parts.flat(),
        '--rel--',
        '',
      ]);
    const flags = async (raw: Uint8Array) => (await readMailMime(raw)).attachments.map((a) => a.isInline);

    it('lists a document sent with Content-Disposition: inline as a file', async () => {
      const raw = mail('<p>Hoa don</p>', [
        part('application/pdf', ['Content-Disposition: inline; filename="hoa-don.pdf"', 'Content-ID: <doc@x.test>'], Buffer.from('%PDF-1.4\n')),
      ]);
      const [file] = (await readMailMime(raw)).attachments;
      expect(file).toMatchObject({ filename: 'hoa-don.pdf', isInline: false, truncated: false });
    });

    it('lists a picture the HTML does not show, and one of a type the preview cannot embed', async () => {
      const raw = mail('<p>x</p><img src="cid:v@x.test" />', [
        part('image/png', ['Content-Disposition: inline; filename="loose.png"', 'Content-ID: <loose@x.test>']),
        part('image/svg+xml', ['Content-Disposition: inline; filename="v.svg"', 'Content-ID: <v@x.test>'], Buffer.from('<svg/>')),
      ]);
      expect(await flags(raw)).toEqual([false, false]);
    });

    it('lists a file that only claims to be a picture', async () => {
      const raw = mail('<img src="cid:fake@x.test" />', [part('image/png', ['Content-ID: <fake@x.test>'], Buffer.from('%PDF-1.4\n'))]);
      expect(await flags(raw)).toEqual([false]);
    });

    it('decodes the cid: URL but not the Content-ID (RFC 2392)', async () => {
      const raw = mail('<img src="cid:photo%2541@x.test" />', [part('image/png', ['Content-ID: <photo%41@x.test>'])]);
      expect(await flags(raw)).toEqual([true]);
    });

    it('matches a percent-encoded cid: URL, and marks only the first part of a repeated Content-ID', async () => {
      const raw = mail('<img src="cid:Shot%401@x.test" />', [
        part('image/png', ['Content-ID: <shot@1@x.test>']),
        part('image/png', ['Content-ID: <shot@1@x.test>'], Buffer.concat([png, png])),
      ]);
      expect(await flags(raw)).toEqual([true, false]);
    });

    it('lists a picture over the preview caps as a file', async () => {
      const sized = (bytes: number) => Buffer.concat([png, Buffer.alloc(bytes - png.byteLength)]);
      const big = sized(EXTRACT_LIMITS.maxMailInlineImageBytes + 1);
      expect(await flags(mail('<img src="cid:big@x.test" />', [part('image/png', ['Content-ID: <big@x.test>'], big)]))).toEqual([false]);

      const each = sized(EXTRACT_LIMITS.maxMailInlineImageBytes);
      const ids = ['a@x.test', 'b@x.test', 'c@x.test'];
      const raw = mail(
        ids.map((id) => `<img src="cid:${id}" />`).join(''),
        ids.map((id) => part('image/png', [`Content-ID: <${id}>`], each)),
      );
      expect(await flags(raw)).toEqual([true, true, false]);
    });
  });
});
