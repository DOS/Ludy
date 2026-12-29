// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted fake-DOM tests for Ludy Messenger compact inside-box composer v2
// (Aa formatting toolbar, emoji picker catalog & caret insertion, expand toggle, unified single @)
// and XSS-safe Markdown rendering preserving @mention pills (Refs #13701).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessengerMentionCandidatesResult, MessengerMessageView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MESSENGER_EMOJI_CATEGORIES,
  applyMessengerFormat,
  insertMentionInsideFormatMarkers,
  insertTextAtCaret,
  needsSpaceBeforeMentionTrigger,
  parseMessengerInlineNodes,
  parseMessengerInlineNodesWithCodeMask,
  parseMessengerMarkdownBlocks,
  parseMessengerMarkdownBlocksWithCodeMask,
} from '../src/lib/messenger-markdown.ts';
import { stripMarkdownCodePreservingOffsets } from '../src/lib/messenger-mentions.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    time: () => '10:30',
    date: (v: string) => v.slice(0, 10),
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, preload: _p, params: _pr, search: _s, ...anchor } = rest;
    return createElement('a', { href: typeof to === 'string' ? to : '#', ...anchor }, children);
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: '/acme/messenger', searchStr: '' }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MessengerComposer } = await import('../src/components/messenger/message-composer.tsx');
const { MessengerMessageItem } = await import('../src/components/messenger/message-item.tsx');

const USER_ME = '01950000-0000-7000-8000-000000000001';
const USER_AN = '01950000-0000-7000-8000-000000000002';
const CHANNEL_ID = '01950000-0000-7000-8000-000000000010';
const MSG_ID = '01950000-0000-7000-8000-000000000020';

const SAMPLE_CANDIDATES: MessengerMentionCandidatesResult = {
  humans: [
    { userId: USER_ME, displayName: 'Minh Phương', role: 'owner' },
    { userId: USER_AN, displayName: 'Nguyễn Văn An', role: 'member' },
  ],
  coworkers: [
    { coworkerKey: 'gm', displayName: 'Vy', defaultName: 'Vy', roleTitle: 'Trợ lý điều hành', readiness: 'active' },
    { coworkerKey: 'finance', displayName: 'Ly', defaultName: 'Ly', roleTitle: 'Kế toán & Nhân sự', readiness: 'active' },
  ],
};

const MEMBER_NAMES = new Map<string, string>([
  [USER_ME, 'Minh Phương'],
  [USER_AN, 'Nguyễn Văn An'],
]);

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function setTextareaSelection(node: FakeDomNode, value: string, start: number, end = start): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  (node as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = start;
  (node as unknown as { selectionStart: number; selectionEnd: number }).selectionEnd = end;
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('messenger-markdown pure helpers (#13701)', () => {
  it('wraps and unwraps inline formatting markers cleanly while keeping outer spaces outside', () => {
    expect(applyMessengerFormat({ value: 'hello world', start: 0, end: 6 }, 'bold')).toEqual({
      value: '**hello** world',
      start: 2,
      end: 7,
    });
    expect(applyMessengerFormat({ value: '**hello** world', start: 2, end: 7 }, 'bold')).toEqual({
      value: 'hello world',
      start: 0,
      end: 5,
    });
    expect(applyMessengerFormat({ value: 'note', start: 0, end: 4 }, 'italic')).toEqual({
      value: '*note*',
      start: 1,
      end: 5,
    });
    expect(applyMessengerFormat({ value: 'old', start: 0, end: 3 }, 'strike')).toEqual({
      value: '~~old~~',
      start: 2,
      end: 5,
    });
    expect(applyMessengerFormat({ value: '~~old~~', start: 2, end: 5 }, 'strike')).toEqual({
      value: 'old',
      start: 0,
      end: 3,
    });
    expect(applyMessengerFormat({ value: 'id', start: 0, end: 2 }, 'code')).toEqual({
      value: '`id`',
      start: 1,
      end: 3,
    });
    expect(applyMessengerFormat({ value: '', start: 0, end: 0 }, 'bold')).toEqual({
      value: '****',
      start: 2,
      end: 2,
    });
  });

  it('toggles fenced code blocks, bullet lists, numbered lists, and blockquotes', () => {
    const block = applyMessengerFormat({ value: 'const x = 1;', start: 0, end: 12 }, 'codeBlock');
    expect(block.value).toBe('```\nconst x = 1;\n```');
    expect(applyMessengerFormat(block, 'codeBlock').value).toBe('const x = 1;');

    const ul = applyMessengerFormat({ value: 'first\nsecond', start: 0, end: 12 }, 'bulletList');
    expect(ul.value).toBe('- first\n- second');
    expect(applyMessengerFormat(ul, 'bulletList').value).toBe('first\nsecond');

    const ol = applyMessengerFormat(ul, 'numberedList');
    expect(ol.value).toBe('1. first\n2. second');
    expect(applyMessengerFormat(ol, 'numberedList').value).toBe('first\nsecond');

    const quote = applyMessengerFormat({ value: 'line 1\nline 2', start: 0, end: 13 }, 'quote');
    expect(quote.value).toBe('> line 1\n> line 2');
    expect(applyMessengerFormat(quote, 'quote').value).toBe('line 1\nline 2');
  });

  it('inserts Unicode emojis at caret and guards maxLength', () => {
    expect(insertTextAtCaret({ value: 'Hi team', start: 2, end: 2 }, ' 👋')).toEqual({
      value: 'Hi 👋 team',
      start: 2 + ' 👋'.length,
      end: 2 + ' 👋'.length,
    });
    const full = { value: '12345', start: 5, end: 5 };
    expect(insertTextAtCaret(full, '🔥', 5)).toEqual(full);
    expect(applyMessengerFormat(full, 'bold', 5)).toEqual(full);
    expect(MESSENGER_EMOJI_CATEGORIES.length).toBe(4);
    expect(MESSENGER_EMOJI_CATEGORIES.every((c) => c.emojis.length > 0)).toBe(true);
  });

  it('parses blocks and inline nodes safely in O(N) without throwing on adversarial input', () => {
    const blocks = parseMessengerMarkdownBlocks(
      'Intro\n\n```ts\nconst a = 1;\n```\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted',
    );
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'codeBlock', 'ul', 'ol', 'quote']);

    // Preserves explicit ordered-list item numbers (including 0, gaps, and descending numbers).
    const customOl = parseMessengerMarkdownBlocks('0. zero\n3. three\n2. two');
    expect(customOl).toEqual([
      {
        kind: 'ol',
        start: 0,
        items: [
          { value: 0, text: 'zero' },
          { value: 3, text: 'three' },
          { value: 2, text: 'two' },
        ],
      },
    ]);

    const inline = parseMessengerInlineNodes('**bold** *em* ~~del~~ `code` [ok](https://ludy.vn) [bad](javascript:alert(1))');
    expect(inline.map((n) => n.kind)).toEqual([
      'bold', 'text', 'italic', 'text', 'strike', 'text', 'code', 'text', 'link', 'text',
    ]);

    // Word-boundary guards keep ordinary business math/dimensions verbatim.
    expect(parseMessengerInlineNodes('thùng 30*40*50')).toEqual([{ kind: 'text', text: 'thùng 30*40*50' }]);
    expect(parseMessengerInlineNodes('2**3**4')).toEqual([{ kind: 'text', text: '2**3**4' }]);
    expect(parseMessengerInlineNodes('foo~~bar~~baz')).toEqual([{ kind: 'text', text: 'foo~~bar~~baz' }]);

    // Bounded ordered-list regex keeps phone numbers / leading zeros / >9-digit numbers verbatim as paragraphs.
    expect(parseMessengerMarkdownBlocks('0912345678. Gọi lại')).toEqual([
      { kind: 'paragraph', lines: ['0912345678. Gọi lại'] },
    ]);
    expect(parseMessengerMarkdownBlocks('9999999999. Số quá lớn')).toEqual([
      { kind: 'paragraph', lines: ['9999999999. Số quá lớn'] },
    ]);

    // Quote syntax requires whitespace or EOL after ">" so comparisons stay verbatim.
    expect(parseMessengerMarkdownBlocks('>500k cần duyệt')).toEqual([
      { kind: 'paragraph', lines: ['>500k cần duyệt'] },
    ]);

    // Fence opener parity with stripMarkdownCodePreservingOffsets: info strings with backticks still open a fence,
    // and non-language text after the fence opener is never dropped.
    expect(parseMessengerMarkdownBlocks('```code``` @Ly')).toEqual([
      { kind: 'codeBlock', code: 'code``` @Ly', lang: '' },
    ]);
    expect(parseMessengerMarkdownBlocks('```npm install```')).toEqual([
      { kind: 'codeBlock', code: 'npm install', lang: '' },
    ]);
    expect(parseMessengerMarkdownBlocks('~~~some text')).toEqual([
      { kind: 'codeBlock', code: 'some text', lang: '' },
    ]);
    expect(parseMessengerMarkdownBlocks('```hello')).toEqual([
      { kind: 'codeBlock', code: '', lang: 'hello' },
    ]);

    // Closing fence parity: 4+ leading spaces or tabs do NOT close a fence (matches stripMarkdownCodePreservingOffsets).
    expect(parseMessengerMarkdownBlocks('```\ncode\n    ```\n@Vy help')).toEqual([
      { kind: 'codeBlock', code: 'code\n    ```\n@Vy help', lang: '' },
    ]);
    expect(parseMessengerMarkdownBlocks('```\ncode\n\t```\n@Vy help')).toEqual([
      { kind: 'codeBlock', code: 'code\n\t```\n@Vy help', lang: '' },
    ]);

    const adversarial = '**a '.repeat(200) + '*b '.repeat(200) + '~~c '.repeat(200);
    expect(parseMessengerInlineNodes(adversarial).length).toBeGreaterThan(0);
  });

  it('keeps single-line list/quote prefixes outside inline markers and avoids corrupting double-span selections', () => {
    const bulleted = applyMessengerFormat({ value: 'item', start: 0, end: 4 }, 'bulletList');
    expect(bulleted).toEqual({ value: '- item', start: 0, end: 6 });
    const boldBullet = applyMessengerFormat(bulleted, 'bold');
    expect(boldBullet).toEqual({ value: '- **item**', start: 4, end: 8 });
    expect(parseMessengerMarkdownBlocks(boldBullet.value)).toEqual([{ kind: 'ul', items: ['**item**'] }]);
    expect(applyMessengerFormat(boldBullet, 'bold').value).toBe('- item');

    const quoteItalic = applyMessengerFormat({ value: '> note', start: 0, end: 6 }, 'italic');
    expect(quoteItalic).toEqual({ value: '> *note*', start: 3, end: 7 });
    expect(parseMessengerMarkdownBlocks(quoteItalic.value)).toEqual([{ kind: 'quote', lines: ['*note*'] }]);

    // Selecting two separate bold/strike/code/italic spans wraps the whole selection instead of stripping inner edges.
    expect(applyMessengerFormat({ value: '**a** and **b**', start: 0, end: 15 }, 'bold').value).toBe(
      '****a** and **b****',
    );
    expect(applyMessengerFormat({ value: '`a` and `b`', start: 0, end: 11 }, 'code').value).toBe(
      '``a` and `b``',
    );
    expect(applyMessengerFormat({ value: '~~a~~ and ~~b~~', start: 0, end: 15 }, 'strike').value).toBe(
      '~~~~a~~ and ~~b~~~~',
    );
    expect(applyMessengerFormat({ value: '*a* and *b*', start: 0, end: 11 }, 'italic').value).toBe(
      '**a* and *b**',
    );
  });

  it('wraps and unwraps multi-line selections line-by-line preserving list/quote prefixes', () => {
    const boldMulti = applyMessengerFormat({ value: 'line1\nline2', start: 0, end: 11 }, 'bold');
    expect(boldMulti.value).toBe('**line1**\n**line2**');
    const parsedBold = parseMessengerMarkdownBlocks(boldMulti.value);
    expect(parsedBold).toEqual([{ kind: 'paragraph', lines: ['**line1**', '**line2**'] }]);
    expect(parseMessengerInlineNodes('**line1**\n**line2**').filter((n) => n.kind === 'bold')).toHaveLength(2);
    expect(applyMessengerFormat(boldMulti, 'bold').value).toBe('line1\nline2');

    const listBold = applyMessengerFormat({ value: '- item 1\n- item 2', start: 0, end: 17 }, 'bold');
    expect(listBold.value).toBe('- **item 1**\n- **item 2**');
    expect(applyMessengerFormat(listBold, 'bold').value).toBe('- item 1\n- item 2');

    const quoteItalic = applyMessengerFormat({ value: '> a\n> b', start: 0, end: 7 }, 'italic');
    expect(quoteItalic.value).toBe('> *a*\n> *b*');

    // Bold -> Italic -> Italic on multi-line selection toggles back to bold cleanly (no ****line1****).
    const boldItalicMulti = applyMessengerFormat(boldMulti, 'italic');
    expect(boldItalicMulti.value).toBe('***line1***\n***line2***');
    expect(applyMessengerFormat(boldItalicMulti, 'italic').value).toBe('**line1**\n**line2**');
    expect(applyMessengerFormat({ value: '***x***', start: 0, end: 7 }, 'italic').value).toBe('**x**');
  });

  it('skips blank lines in multi-line bullet and numbered list toggles (#13718)', () => {
    const bulleted = applyMessengerFormat({ value: 'first\n\nsecond', start: 0, end: 13 }, 'bulletList');
    expect(bulleted.value).toBe('- first\n\n- second');
    expect(applyMessengerFormat(bulleted, 'bulletList').value).toBe('first\n\nsecond');

    const numbered = applyMessengerFormat({ value: 'first\n\nsecond', start: 0, end: 13 }, 'numberedList');
    expect(numbered.value).toBe('1. first\n\n2. second');
    expect(applyMessengerFormat(numbered, 'numberedList').value).toBe('first\n\nsecond');

    // Whitespace-only separator line also stays untouched.
    expect(applyMessengerFormat({ value: 'a\n   \nb', start: 0, end: 7 }, 'bulletList').value).toBe(
      '- a\n   \n- b',
    );
    expect(applyMessengerFormat({ value: 'a\n   \nb', start: 0, end: 7 }, 'numberedList').value).toBe(
      '1. a\n   \n2. b',
    );

    // Multi-line all-blank selection is a no-op, while a single blank line still inserts a prefix.
    expect(applyMessengerFormat({ value: '\n\n', start: 0, end: 2 }, 'bulletList').value).toBe('\n\n');
    expect(applyMessengerFormat({ value: '', start: 0, end: 0 }, 'bulletList')).toEqual({
      value: '- ',
      start: 2,
      end: 2,
    });
    expect(applyMessengerFormat({ value: '', start: 0, end: 0 }, 'numberedList')).toEqual({
      value: '1. ',
      start: 3,
      end: 3,
    });
  });

  it('preserves marker balance and cursor when triggering or picking @mentions inside empty format markers (#13718)', () => {
    expect(needsSpaceBeforeMentionTrigger('**', '**')).toBe(false);
    expect(needsSpaceBeforeMentionTrigger('*', '*')).toBe(false);
    expect(needsSpaceBeforeMentionTrigger('~~', '~~')).toBe(false);
    expect(needsSpaceBeforeMentionTrigger('`', '`')).toBe(false);
    expect(needsSpaceBeforeMentionTrigger('***', '***')).toBe(false);
    expect(needsSpaceBeforeMentionTrigger('hello', '')).toBe(true);
    expect(needsSpaceBeforeMentionTrigger('**a**', '')).toBe(true);

    expect(insertMentionInsideFormatMarkers('**@**', 2, 3, 'Vy')).toEqual({
      nextText: '**@Vy** ',
      nextCursor: 8,
      token: '@Vy',
    });
    // Also trims a stray leading space immediately after the opening marker.
    expect(insertMentionInsideFormatMarkers('** @**', 3, 4, 'Vy')).toEqual({
      nextText: '**@Vy** ',
      nextCursor: 8,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('*@*', 1, 2, 'Vy')).toEqual({
      nextText: '*@Vy* ',
      nextCursor: 6,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('~~@~~', 2, 3, 'Vy')).toEqual({
      nextText: '~~@Vy~~ ',
      nextCursor: 8,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('`@`', 1, 2, 'Vy')).toEqual({
      nextText: '`@Vy` ',
      nextCursor: 6,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('***@***', 3, 4, 'Vy')).toEqual({
      nextText: '***@Vy*** ',
      nextCursor: 10,
      token: '@Vy',
    });
    // Preserves an existing trailing space after the closing marker instead of doubling it,
    // and keeps the caret on the same line when followed by a newline.
    expect(insertMentionInsideFormatMarkers('hi **@** there', 5, 6, 'Vy')).toEqual({
      nextText: 'hi **@Vy** there',
      nextCursor: 11,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('hi **@**\nnext', 5, 6, 'Vy')).toEqual({
      nextText: 'hi **@Vy**\nnext',
      nextCursor: 10,
      token: '@Vy',
    });
    // Does not jump over a new bold span when prior openers are balanced (even count).
    expect(insertMentionInsideFormatMarkers('**a** @**b**', 6, 7, 'Vy')).toBeNull();
    // Ignores `* ` bullet prefixes so parity checks stay exact on bullet lines.
    expect(insertMentionInsideFormatMarkers('* item *@*', 8, 9, 'Vy')).toEqual({
      nextText: '* item *@Vy* ',
      nextCursor: 13,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('* @*b*', 2, 3, 'Vy')).toBeNull();
    // Nested empty format markers consume all consecutive matched closing markers before adding space.
    expect(insertMentionInsideFormatMarkers('**~~@~~**', 4, 5, 'Vy')).toEqual({
      nextText: '**~~@Vy~~** ',
      nextCursor: 12,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('**`@`**', 3, 4, 'Vy')).toEqual({
      nextText: '**`@Vy`** ',
      nextCursor: 10,
      token: '@Vy',
    });
    // Ignores inline format markers inside backtick code spans during parity checks.
    expect(insertMentionInsideFormatMarkers('`**` **@**', 7, 8, 'Vy')).toEqual({
      nextText: '`**` **@Vy** ',
      nextCursor: 13,
      token: '@Vy',
    });
    expect(insertMentionInsideFormatMarkers('`**` @**b**', 5, 6, 'Vy')).toBeNull();
    // Respects maxLength.
    expect(insertMentionInsideFormatMarkers('**@**', 2, 3, 'Vy', 6)).toBeNull();
  });

  it('supports partial-word bolding and balanced nested double-span bolding while keeping math verbatim (#13718)', () => {
    expect(parseMessengerInlineNodes('hel**lo**')).toEqual([
      { kind: 'text', text: 'hel' },
      { kind: 'bold', children: [{ kind: 'text', text: 'lo' }] },
    ]);
    expect(parseMessengerInlineNodes('**hel**lo')).toEqual([
      { kind: 'bold', children: [{ kind: 'text', text: 'hel' }] },
      { kind: 'text', text: 'lo' },
    ]);
    expect(parseMessengerInlineNodes('hel*lo*')).toEqual([
      { kind: 'text', text: 'hel' },
      { kind: 'italic', children: [{ kind: 'text', text: 'lo' }] },
    ]);
    expect(parseMessengerInlineNodes('hel~~lo~~')).toEqual([
      { kind: 'text', text: 'hel' },
      { kind: 'strike', children: [{ kind: 'text', text: 'lo' }] },
    ]);

    // Dimensions/math/footnotes remain verbatim (digits and punctuation never open partial-word emphasis).
    expect(parseMessengerInlineNodes('Họ tên*, SĐT*, email*')).toEqual([
      { kind: 'text', text: 'Họ tên*, SĐT*, email*' },
    ]);
    expect(parseMessengerInlineNodes('a*(b)*(c)')).toEqual([{ kind: 'text', text: 'a*(b)*(c)' }]);
    expect(parseMessengerInlineNodes('2**3**')).toEqual([{ kind: 'text', text: '2**3**' }]);
    expect(parseMessengerInlineNodes('30*40*')).toEqual([{ kind: 'text', text: '30*40*' }]);
    expect(parseMessengerInlineNodes('2**3**4')).toEqual([{ kind: 'text', text: '2**3**4' }]);
    expect(parseMessengerInlineNodes('thùng 30*40*50')).toEqual([{ kind: 'text', text: 'thùng 30*40*50' }]);
    expect(parseMessengerInlineNodes('foo~~bar~~baz')).toEqual([{ kind: 'text', text: 'foo~~bar~~baz' }]);

    // Mixed and double-span bolding parse cleanly with zero stray markers and toggle back cleanly.
    expect(parseMessengerInlineNodes('****a** and **b****')).toEqual([
      {
        kind: 'bold',
        children: [
          { kind: 'bold', children: [{ kind: 'text', text: 'a' }] },
          { kind: 'text', text: ' and ' },
          { kind: 'bold', children: [{ kind: 'text', text: 'b' }] },
        ],
      },
    ]);
    expect(applyMessengerFormat({ value: '****a** and **b****', start: 0, end: 19 }, 'bold')).toEqual({
      value: '**a** and **b**',
      start: 0,
      end: 15,
    });
    expect(parseMessengerInlineNodes('****a** and b**')).toEqual([
      {
        kind: 'bold',
        children: [
          { kind: 'bold', children: [{ kind: 'text', text: 'a' }] },
          { kind: 'text', text: ' and b' },
        ],
      },
    ]);
    expect(parseMessengerInlineNodes('**a and **b****')).toEqual([
      {
        kind: 'bold',
        children: [
          { kind: 'text', text: 'a and ' },
          { kind: 'bold', children: [{ kind: 'text', text: 'b' }] },
        ],
      },
    ]);
    expect(applyMessengerFormat({ value: '~~~~a~~ and ~~b~~~~', start: 0, end: 19 }, 'strike')).toEqual({
      value: '~~a~~ and ~~b~~',
      start: 0,
      end: 15,
    });

    // Intraword or unbalanced openers never swallow or disable later valid spans on the same line.
    expect(parseMessengerInlineNodes('dài*rộng*cao là *quan trọng*')).toEqual([
      { kind: 'text', text: 'dài*rộng*cao là ' },
      { kind: 'italic', children: [{ kind: 'text', text: 'quan trọng' }] },
    ]);
    expect(parseMessengerInlineNodes('a*b and *c*')).toEqual([
      { kind: 'text', text: 'a*b and ' },
      { kind: 'italic', children: [{ kind: 'text', text: 'c' }] },
    ]);
    expect(parseMessengerInlineNodes('a**b and **c**')).toEqual([
      { kind: 'text', text: 'a**b and ' },
      { kind: 'bold', children: [{ kind: 'text', text: 'c' }] },
    ]);
    expect(parseMessengerInlineNodes('foo**bar**baz and **x**')).toEqual([
      { kind: 'text', text: 'foo**bar**baz and ' },
      { kind: 'bold', children: [{ kind: 'text', text: 'x' }] },
    ]);
    expect(parseMessengerInlineNodes('**Lưu ý: **quan trọng** và **gấp**')).toEqual([
      { kind: 'text', text: '**Lưu ý: ' },
      { kind: 'bold', children: [{ kind: 'text', text: 'quan trọng' }] },
      { kind: 'text', text: ' và ' },
      { kind: 'bold', children: [{ kind: 'text', text: 'gấp' }] },
    ]);
    expect(parseMessengerInlineNodes('foo~~bar~~baz and ~~x~~')).toEqual([
      { kind: 'text', text: 'foo~~bar~~baz and ' },
      { kind: 'strike', children: [{ kind: 'text', text: 'x' }] },
    ]);
    expect(parseMessengerInlineNodes('**a****b**')).toEqual([
      { kind: 'bold', children: [{ kind: 'text', text: 'a' }] },
      { kind: 'bold', children: [{ kind: 'text', text: 'b' }] },
    ]);
    // Trailing bold inside italic and trailing italic inside bold both resolve cleanly.
    expect(parseMessengerInlineNodes('*italic **both***')).toEqual([
      {
        kind: 'italic',
        children: [
          { kind: 'text', text: 'italic ' },
          { kind: 'bold', children: [{ kind: 'text', text: 'both' }] },
        ],
      },
    ]);
    expect(parseMessengerInlineNodes('**bold *both***')).toEqual([
      {
        kind: 'bold',
        children: [
          { kind: 'text', text: 'bold ' },
          { kind: 'italic', children: [{ kind: 'text', text: 'both' }] },
        ],
      },
    ]);
    // Word-boundary opener stays on the stack when a rejected candidate precedes the real closing marker.
    expect(parseMessengerInlineNodes('**Size 2**3 cm**')).toEqual([
      { kind: 'bold', children: [{ kind: 'text', text: 'Size 2**3 cm' }] },
    ]);
  });

  it('masks cross-block inline code ranges with exact parity to stripMarkdownCodePreservingOffsets (#13718)', () => {
    const entries = parseMessengerMarkdownBlocksWithCodeMask(
      '- `a\n- @Vy b` @Ly',
      stripMarkdownCodePreservingOffsets,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.block.kind).toBe('ul');
    const secondItem = entries[0]?.block.kind === 'ul' ? entries[0].block.items[1] : '';
    const secondMask = entries[0]?.masks[1];
    const inline = parseMessengerInlineNodesWithCodeMask(secondItem ?? '', secondMask);
    expect(inline.some((n) => n.kind === 'text' && n.text === '@Vy' && n.codeMasked === true)).toBe(true);
    expect(inline.some((n) => n.kind === 'text' && n.text.includes('@Ly') && !n.codeMasked)).toBe(true);

    // Cross-block closing backtick followed by another inline code span must keep `@Ly` outside code.
    const mixed = parseMessengerMarkdownBlocksWithCodeMask(
      '- `a\n- b` @Ly `c`',
      stripMarkdownCodePreservingOffsets,
    );
    const mixedItem = mixed[0]?.block.kind === 'ul' ? mixed[0].block.items[1] : '';
    const mixedMask = mixed[0]?.masks[1];
    const mixedInline = parseMessengerInlineNodesWithCodeMask(mixedItem ?? '', mixedMask);
    expect(mixedInline.some((n) => n.kind === 'text' && n.text.includes('@Ly') && !n.codeMasked)).toBe(true);
    expect(mixedInline.some((n) => n.kind === 'code' && n.code === 'c')).toBe(true);
  });
});

describe('MessengerMessageItem safe Markdown rendering (#13701)', () => {
  const baseMessage: MessengerMessageView = {
    id: MSG_ID,
    channelId: CHANNEL_ID,
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: USER_AN,
    coworkerKey: null,
    appName: null,
    appCard: null,
    body: '',
    mentions: [USER_ME],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-29T03:30:00.000Z',
    updatedAt: '2026-12-29T03:30:00.000Z',
  };

  it('renders bold, italic, strike, inline code, code blocks, lists, quotes, and safe links alongside @mentions', () => {
    const body = [
      'Chào @Minh Phương, **gấp** *hôm nay* ~~cũ~~ `code` và **@Vy**',
      '',
      '```sql',
      'SELECT @Ly FROM invoices;',
      '```',
      '',
      '- việc một',
      '- việc hai',
      '',
      '1. bước 1',
      '2. bước 2',
      '',
      '> trích dẫn @Nguyễn Văn An',
      '',
      '[tài liệu](https://ludy.vn/docs)',
    ].join('\n');

    const html = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('<strong');
    expect(html).toContain('gấp</strong>');
    expect(html).toContain('<em');
    expect(html).toContain('hôm nay</em>');
    expect(html).toContain('<del');
    expect(html).toContain('cũ</del>');
    expect(html).toContain('<code');
    expect(html).toContain('<pre');
    expect(html).toContain('SELECT @Ly FROM invoices;');
    expect(html).toContain('<ul');
    expect(html).toContain('<ol');
    expect(html).toContain('<blockquote');
    expect(html).toContain('data-mention-kind="me"');
    expect(html).toContain('data-mention-kind="coworker"');
    expect(html).toContain('data-coworker-key="gm"');
    // Code block must NOT turn @Ly inside SQL into a coworker mention pill.
    expect(html).not.toContain('data-coworker-key="finance"');
    expect(html).toContain('href="https://ludy.vn/docs"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });

  it('keeps multi-line inline code un-mentioned and preserves dimensions and explicit list numbers', () => {
    const body = 'Kích thước thùng 30*40*50 và 2**3**4\n`line1\n@Vy inside code`\n\n5. năm\n3. ba';
    const html = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body, mentions: [] }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(html).toContain('30*40*50');
    expect(html).toContain('2**3**4');
    expect(html).not.toContain('<em');
    expect(html).not.toContain('<strong');
    expect(html).not.toContain('data-mention-kind="coworker"');
    expect(html).toContain('value="5"');
    expect(html).toContain('value="3"');

    // Plain lang label and one-line fenced text remain visible in rendered HTML.
    const fenceHtml = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body: '```npm install```\n\n```hello', mentions: [] }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(fenceHtml).toContain('npm install');
    expect(fenceHtml).toContain('hello');
  });

  it('does not render coworker mention pills inside cross-block inline code spans (#13718)', () => {
    const cases = [
      '- `a\n- @Vy b`',
      '1. `a\n2. @Vy b`',
      '- `a\n- **@Vy** b`',
      '> `a\n- @Vy b`',
      '`a\n\n@Vy b`',
      '- `a\n- @Vy\n- @Ly b`',
    ];
    for (const body of cases) {
      const html = renderSsr(
        <MessengerMessageItem
          slug="acme"
          message={{ ...baseMessage, body, mentions: [] }}
          gmName="Vy"
          currentUserId={USER_ME}
          memberNames={MEMBER_NAMES}
          coworkers={SAMPLE_CANDIDATES.coworkers}
          canApprove={true}
          onToggleReaction={() => {}}
        />,
        'vi',
      );
      expect(html).not.toContain('data-mention-kind="coworker"');
    }

    // Mentions placed AFTER the closing backtick in the second list item still highlight.
    const trailingMentionHtml = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body: '- `a\n- @Vy b` @Ly', mentions: [] }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'vi',
    );
    expect(trailingMentionHtml).not.toContain('data-coworker-key="gm"');
    expect(trailingMentionHtml).toContain('data-coworker-key="finance"');
  });

  it('escapes raw HTML/XSS payloads and refuses unsafe javascript: / data: links', () => {
    const xssBody =
      '<img src=x onerror=alert(1)> <script>evil()</script> [x](javascript:alert(1)) [y](data:text/html,hi)';
    const html = renderSsr(
      <MessengerMessageItem
        slug="acme"
        message={{ ...baseMessage, body: xssBody, mentions: [] }}
        gmName="Vy"
        currentUserId={USER_ME}
        memberNames={MEMBER_NAMES}
        coworkers={SAMPLE_CANDIDATES.coworkers}
        canApprove={true}
        onToggleReaction={() => {}}
      />,
      'en',
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
    expect(html).toContain('&lt;script&gt;evil()&lt;/script&gt;');
  });
});

describe('MessengerComposer inside-box controls & invariants (#13701)', () => {
  const harness = createScopedDomHarness();
  let body!: FakeDomNode;

  beforeEach(() => {
    body = harness.installScopedDom();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('toggles Aa formatting bar, wraps selected text, toggles expand mode, and triggers unified @ picker', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = (globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MessengerComposer
              channelName="general"
              gmName="Vy"
              canUseVy={true}
              permissionsLoaded={true}
              aiStatus="ready"
              mentionCandidates={SAMPLE_CANDIDATES}
              currentUserId={USER_ME}
              onSend={() => {}}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Formatting bar hidden by default; single @ button only (no duplicate @Vy button).
    expect(container.querySelector('[data-testid="messenger-composer-format-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="messenger-composer-vy-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="messenger-composer-mention-btn"]')).not.toBeNull();

    // Toggle Aa formatting bar on.
    const aaBtn = container.querySelector('[data-testid="messenger-composer-format-toggle"]');
    expect(aaBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(aaBtn);
    });
    expect(aaBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="messenger-composer-format-bar"]')).not.toBeNull();

    // Select word and click Bold button.
    const input = container.querySelector('[data-testid="messenger-composer-input"]')!;
    await act(async () => {
      setTextareaSelection(input, 'hello team', 0, 5);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-fmt-bold"]'));
    });
    expect(input.value).toBe('**hello** team');

    // Toggle expand/collapse mode.
    const expandBtn = container.querySelector('[data-testid="messenger-composer-expand-btn"]')!;
    expect(expandBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(expandBtn);
    });
    expect(expandBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      clickNode(expandBtn);
    });
    expect(expandBtn.getAttribute('aria-pressed')).toBe('false');

    // Clicking unified @ trigger opens mention popover containing @Vy and teammates.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-mention-btn"]'));
    });
    expect(container.querySelector('[data-testid="messenger-composer-mention-popover"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="messenger-composer-mention-option-coworker:gm"]')).not.toBeNull();
  });

  it('keeps narrow flex-col textarea sizing non-collapsing and balances @mention inside empty bold markers (#13718)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = (globalThis.document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement('div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MessengerComposer
              channelName="general"
              gmName="Vy"
              canUseVy={true}
              permissionsLoaded={true}
              aiStatus="ready"
              mentionCandidates={SAMPLE_CANDIDATES}
              currentUserId={USER_ME}
              onSend={() => {}}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector('[data-testid="messenger-composer-input"]')!;
    const compactClass = input.getAttribute('class') ?? '';
    expect(compactClass).toContain('flex-none');
    expect(compactClass).toContain('@[30rem]/composer:flex-1');

    // Expanded mode is always flex-col, so it must stay flex-none without flex-1.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-expand-btn"]'));
    });
    const expandedClass = input.getAttribute('class') ?? '';
    expect(expandedClass).toContain('flex-none');
    expect(expandedClass).not.toContain('flex-1');

    // Toggle Bold on empty input -> **|**, click @ -> **@|**, pick Vy -> **@Vy** |
    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-format-toggle"]'));
    });
    await act(async () => {
      setTextareaSelection(input, '', 0, 0);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-fmt-bold"]'));
    });
    expect(input.value).toBe('****');
    // FakeDomNode does not implement setSelectionRange, so sync selectionStart/End as a browser does after RAF.
    (input as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = 2;
    (input as unknown as { selectionStart: number; selectionEnd: number }).selectionEnd = 2;

    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-mention-btn"]'));
    });
    expect(input.value).toBe('**@**');
    (input as unknown as { selectionStart: number; selectionEnd: number }).selectionStart = 3;
    (input as unknown as { selectionStart: number; selectionEnd: number }).selectionEnd = 3;

    await act(async () => {
      clickNode(container.querySelector('[data-testid="messenger-composer-mention-option-coworker:gm"]'));
    });
    expect(input.value).toBe('**@Vy** ');
  });

  it('uses zero dangerouslySetInnerHTML, zero native title= attributes, and zero dead upload buttons', () => {
    const composerSrc = readFileSync(
      new URL('../src/components/messenger/message-composer.tsx', import.meta.url),
      'utf8',
    );
    const itemSrc = readFileSync(
      new URL('../src/components/messenger/message-item.tsx', import.meta.url),
      'utf8',
    );
    const mdSrc = readFileSync(new URL('../src/lib/messenger-markdown.ts', import.meta.url), 'utf8');
    for (const src of [composerSrc, itemSrc, mdSrc]) {
      expect(src).not.toContain('dangerouslySetInnerHTML');
      expect(src).not.toContain('innerHTML');
      expect(src).not.toMatch(/\btitle=/);
    }
    expect(composerSrc).not.toContain('vy-btn');
    expect(composerSrc).not.toContain('upload');
    expect(composerSrc).not.toContain('file-input');
    expect(composerSrc).toContain('aria-label=');
  });
});
