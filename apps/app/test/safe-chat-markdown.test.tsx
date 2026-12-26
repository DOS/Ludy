// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for SafeChatMarkdown (#12954, ADR-0018): formatting, unclosed/nested markers,
// linear-time ReDoS safety, and strict XSS/HTML/link neutralization.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SafeChatMarkdown } from '../src/components/safe-chat-markdown.tsx';

describe('SafeChatMarkdown (#12954)', () => {
  it('uses zero HTML sinks in source', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'components', 'safe-chat-markdown.tsx'), 'utf8');
    expect(src).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML/);
  });

  it('renders paragraphs, line breaks, bold, italic, and inline code', () => {
    const html = renderToStaticMarkup(
      <SafeChatMarkdown
        text={
          'Line one with **bold**, *italic*, and `code`.\nLine two in same paragraph.\n\nSecond paragraph with **bold and `nestedCode`** and **bold with *italic***.'
        }
      />,
    );

    expect(html).toContain('<strong');
    expect(html).toContain('>bold</strong>');
    expect(html).toContain('<em');
    expect(html).toContain('>italic</em>');
    expect(html).toContain('<code');
    expect(html).toContain('>code</code>');
    expect(html).toContain('<br/>');
    expect(html).toContain('>nestedCode</code>');
    expect(html).toContain('Second paragraph');
    expect(html.match(/<p /g)?.length).toBe(2);
  });

  it('renders bullet lists (- and *), numbered lists, headings, and fenced code blocks', () => {
    const md = [
      '### Summary',
      '',
      '- First **bullet**',
      '* Second `bullet`',
      '',
      '1. Step *one*',
      '2. Step two',
      '',
      '```ts',
      'const total = 100;',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(<SafeChatMarkdown text={md} />);

    expect(html).toContain('Summary');
    expect(html).toContain('<ul ');
    expect(html).toContain('<li>First <strong');
    expect(html).toContain('>bullet</strong></li>');
    expect(html).toContain('<li>Second <code');
    expect(html).toContain('<ol ');
    expect(html).toContain('<li>Step <em');
    expect(html).toContain('>one</em></li>');
    expect(html).toContain('<li>Step two</li>');
    expect(html).toContain('<pre ');
    expect(html).toContain('<code>const total = 100;</code>');
  });

  it('renders unclosed and literal markers safely as plain text', () => {
    const md = 'Unclosed **bold and *italic and `code and 2 * 3 * 4';
    const html = renderToStaticMarkup(<SafeChatMarkdown text={md} />);

    expect(html).not.toContain('<strong');
    expect(html).not.toContain('<em');
    expect(html).not.toContain('<code');
    expect(html).toContain('Unclosed **bold and *italic and `code and 2 * 3 * 4');
  });

  it('strictly escapes XSS, raw HTML tags, and javascript:/untrusted Markdown links', () => {
    const payload = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[phish](https://evil.example/steal)',
      '**<script>alert(2)</script>**',
      '`<img src=x onerror=alert(3)>`',
    ].join('\n');

    const html = renderToStaticMarkup(<SafeChatMarkdown text={payload} />);

    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('[click](javascript:alert(1))');
    expect(html).toContain('[phish](https://evil.example/steal)');
  });

  it('preserves ordered list start numbers across separated blocks', () => {
    const html = renderToStaticMarkup(<SafeChatMarkdown text={'1. Prepare\n\n2. Execute\n3. Verify'} />);
    expect(html).toContain('<ol class=');
    expect(html).toContain('start="2"');
    expect(html).toContain('<li>Prepare</li>');
    expect(html).toContain('<li>Execute</li>');
    expect(html).toContain('<li>Verify</li>');
  });

  it('handles unclosed fenced code blocks gracefully during streaming', () => {
    const html = renderToStaticMarkup(<SafeChatMarkdown text={'```ts\nconst ok = true;'} />);
    expect(html).toContain('<pre ');
    expect(html).toContain('<code>const ok = true;</code>');
  });

  it('parses pathological long unclosed markers in linear time (ReDoS-safe)', () => {
    const adversarial = `${'*a '.repeat(15_000)} ${'**b '.repeat(15_000)} ${'`c '.repeat(15_000)}`;
    const start = performance.now();
    const html = renderToStaticMarkup(<SafeChatMarkdown text={adversarial} />);
    const elapsedMs = performance.now() - start;

    expect(html.length).toBeGreaterThan(100_000);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
