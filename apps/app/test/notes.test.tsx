// The notes screens' rules (issue #1671): a note's Markdown renders as React elements only, links open safe addresses
// with rel set, raw HTML stays text; tags parse as the server keeps them; a password line warns; the address parses.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  Markdown,
  formatNoteImageMarkdown,
  insertNoteImageMarkdown,
  insertNoteImageMarkdownBatch,
  parseBlocks,
  parseSafeNoteImageUrl,
  resolveManualImageSelection,
  resolveNoteImageFocusAction,
  resolveNoteImageInsertRange,
  type MarkdownImage,
} from '../src/lib/markdown.tsx';
import { cleanNoteLineText, looksLikePassword, parseNotesSearch, parseTags } from '../src/lib/notes.ts';

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe('note Markdown (#1671)', () => {
  it('renders headings, paragraphs, lists and checklists', () => {
    expect(parseBlocks('# Khách\nGọi sau 15h\nhỏi kế toán\n\n- một\n- [x] xong\n- [ ] chưa\n1. đầu\n2. sau').map((b) => b.kind)).toEqual(['heading', 'paragraph', 'list', 'list']);
    const out = html('**Đậm** và _nghiêng_ và `mã`\n\n- [x] xong\n- [ ] chưa');
    expect(out).toContain('<strong>Đậm</strong>');
    expect(out).toContain('<em>nghiêng</em>');
    expect(out).toContain('mã</code>');
    expect(out).toMatch(/<input type="checkbox"[^>]*checked=""/);
  });

  it('leaves snake_case and arithmetic alone, keeps parentheses in a link, and labels each checklist step', () => {
    const out = html('file_name_v2 và 2 * 3 * 4 [Wiki](https://vi.wikipedia.org/wiki/Thuế_(kinh_tế))\n\n- [x] Gọi khách');
    expect(out).toContain('file_name_v2');
    expect(out).toContain('2 * 3 * 4');
    expect(out).not.toContain('<em>');
    expect(out).toContain('href="https://vi.wikipedia.org/wiki/Thuế_(kinh_tế)"');
    expect(out).toMatch(/<label[^>]*><input type="checkbox"[^>]*\/><span[^>]*>Gọi khách<\/span><\/label>/);
  });

  it('opens only safe links, with rel set, and keeps raw HTML as text', () => {
    const out = html('[Cổng thuế](https://thuedientu.gdt.gov.vn) [x](javascript:alert(1)) <script>alert(1)</script> <img src="https://t.example/p.gif">');
    expect(out).toContain('href="https://thuedientu.gdt.gov.vn"');
    expect(out).toContain('rel="noopener noreferrer nofollow"');
    expect(out).not.toContain('href="javascript');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;script&gt;');
  });

  it('renders tables with horizontal scroll wrapper, scope="col", alignment, and safe inline formatting (#13800)', () => {
    const md = [
      '| Cột 1 | `a \\| b` | Số tiền |',
      '| :--- | :---: | ---: |',
      '| **A** | [Link](https://ludy.vn) | 100 |',
      '| <script>x</script> | `code | pipe` |  |',
    ].join('\n');

    const blocks = parseBlocks(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({
      kind: 'table',
      headers: ['Cột 1', '`a | b`', 'Số tiền'],
      alignments: ['left', 'center', 'right'],
      rows: [
        ['**A**', '[Link](https://ludy.vn)', '100'],
        ['<script>x</script>', '`code | pipe`', ''],
      ],
    });

    const out = html(md);
    expect(out).toContain('data-testid="note-table-wrapper"');
    expect(out).toContain('overflow-x-auto');
    expect(out).toContain('data-testid="note-table"');
    expect(out).toContain('<thead');
    expect(out).toContain('<tbody');
    expect(out).toContain('scope="col"');
    expect(out).toContain('text-left');
    expect(out).toContain('text-center');
    expect(out).toContain('text-right');
    expect(out).toContain('<strong>A</strong>');
    expect(out).toContain('href="https://ludy.vn"');
    expect(out).toContain('code | pipe</code>');
    expect(out).not.toContain('<script');
    expect(out).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('handles slash-menu empty table rows and single-column pipe tables without false positives on dividers (#13800)', () => {
    const slashTable = '| Cột 1 | Cột 2 |\n| --- | --- |\n|  |  |';
    expect(parseBlocks(slashTable)).toEqual([
      {
        kind: 'table',
        headers: ['Cột 1', 'Cột 2'],
        alignments: ['left', 'left'],
        rows: [['', '']],
      },
    ]);

    const oneCol = '| Tên |\n| --- |\n| An |';
    expect(parseBlocks(oneCol).map((b) => b.kind)).toEqual(['table']);

    const loneDash = 'Dòng 1\n---\nDòng 2';
    expect(parseBlocks(loneDash).map((b) => b.kind)).toEqual(['paragraph', 'hr', 'paragraph']);

    const headerOnly = '| A | B |\n| --- | --- |';
    const out = html(headerOnly);
    expect(out).toContain('<thead');
    expect(out).not.toContain('<tbody');
  });

  it('renders horizontal dividers (---, ***, ___) as hr blocks (#13800)', () => {
    const md = 'Trên\n\n---\n\n***\n\n___\n\n- - -\n\nDưới';
    const blocks = parseBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'hr', 'hr', 'hr', 'hr', 'paragraph']);
    const out = html(md);
    expect(out.match(/<hr[^>]*data-testid="note-divider"/g)).toHaveLength(4);
  });

  it('renders plain blockquotes while preserving callouts (#13800)', () => {
    const md = [
      '> Dòng trích dẫn 1',
      '> **Dòng trích dẫn 2**',
      '> [!NOTE]',
      '> Nội dung lưu ý',
      '> [!WARNING]',
      '> Cảnh báo bảo mật',
    ].join('\n');
    const blocks = parseBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(['blockquote', 'callout', 'callout']);
    const out = html(md);
    expect(out).toContain('data-testid="note-blockquote"');
    expect(out).toContain('<blockquote');
    expect(out).toContain('<strong>Dòng trích dẫn 2</strong>');
    expect(out).toContain('data-testid="note-callout"');
    expect(out).toContain('data-callout-variant="note"');
    expect(out).toContain('data-callout-variant="warning"');
  });

  it('renders per-line MakeTodoButton parity inside plain blockquotes while skipping empty lines and callouts (#13881)', () => {
    const md = [
      '> Dòng trích dẫn 1',
      '>',
      '> **Dòng trích dẫn 2**',
      '> [!NOTE]',
      '> Nội dung lưu ý',
    ].join('\n');

    const withoutAction = html(md);
    expect(withoutAction).not.toContain('data-testid="note-line-make-todo"');

    const withAction = renderToStaticMarkup(
      <Markdown
        text={md}
        onMakeTodo={() => undefined}
        makeTodoLabel="Tạo việc"
        makeTodoAriaLabel={(title) => `Tạo việc: ${title}`}
      />,
    );
    expect(withAction).toContain('data-testid="note-blockquote"');
    expect(withAction.match(/data-testid="note-line-make-todo"/g)).toHaveLength(2);
    expect(withAction).toContain('aria-label="Tạo việc: Dòng trích dẫn 1"');
    expect(withAction).toContain('aria-label="Tạo việc: Dòng trích dẫn 2"');
    expect(withAction).not.toContain('aria-label="Tạo việc: Nội dung lưu ý"');
    expect(withAction).toContain('\u00a0');
  });

  it('renders h4, h5, and h6 cleanly while keeping ToC heading anchors aligned with h1-h3 (#13800)', () => {
    const md = '# H1\n## H2\n### H3\n#### H4\n##### H5\n###### H6';
    const blocks = parseBlocks(md);
    expect(blocks.map((b) => (b.kind === 'heading' ? b.level : null))).toEqual([1, 2, 3, 4, 5, 6]);
    const out = renderToStaticMarkup(<Markdown text={md} headingIdPrefix="note-h" />);
    expect(out).not.toContain('####');
    expect(out).toContain('id="note-h-0"');
    expect(out).toContain('id="note-h-1"');
    expect(out).toContain('id="note-h-2"');
    expect(out).not.toContain('id="note-h-3"');
    expect(out).toContain('data-heading-level="4"');
    expect(out).toContain('data-heading-level="5"');
    expect(out).toContain('data-heading-level="6"');
    expect(cleanNoteLineText('#### Đầu mục phụ')).toBe('Đầu mục phụ');
    expect(cleanNoteLineText('###### Nhỏ nhất')).toBe('Nhỏ nhất');
  });

  it('renders only canonical note-attachment images and fails closed on unsafe URLs (#13800)', () => {
    const id = '11111111-1111-4111-8111-11111111111A';
    expect(parseSafeNoteImageUrl(`/api/notes/attachments/${id}`)).toEqual({
      attachmentId: id.toLowerCase(),
    });
    expect(parseSafeNoteImageUrl(`/api/notes/attachments/${id}?x=1`)).toBeNull();
    expect(parseSafeNoteImageUrl(`/api/notes/attachments/${id}/evil.svg`)).toBeNull();
    expect(parseSafeNoteImageUrl(`//evil.com/api/notes/attachments/${id}`)).toBeNull();
    expect(parseSafeNoteImageUrl('/api/notes/attachments/not-a-uuid')).toBeNull();
    expect(parseSafeNoteImageUrl('javascript:alert(1)')).toBeNull();
    expect(parseSafeNoteImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(parseSafeNoteImageUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(parseSafeNoteImageUrl('https://evil.example/tracker.gif')).toBeNull();
    expect(parseSafeNoteImageUrl('http://evil.example/a.png')).toBeNull();
    expect(parseSafeNoteImageUrl('/images/logo.svg')).toBeNull();

    const seen: MarkdownImage[] = [];
    const safeMd = [
      `![Biểu đồ](/api/notes/attachments/${id})`,
      '![js](javascript:alert(1))',
      '![svg](data:image/svg+xml;base64,PHN2Zz4=)',
      '![html](data:text/html,<script>alert(1)</script>)',
      '![svgspace](data:image/svg+xml,<svg onload=alert(1)>)',
      '![pixel](https://evil.example/t.gif)',
      '![traversal](/api/notes/attachments/11111111-1111-4111-8111-111111111111/../secret)',
      `\`![in-code](/api/notes/attachments/${id})\``,
    ].join('\n');

    const withRenderer = renderToStaticMarkup(
      <Markdown
        text={safeMd}
        renderImage={(image) => {
          seen.push(image);
          return <img src={`blob:safe/${image.attachmentId}`} alt={image.alt} data-testid="rendered-img" />;
        }}
      />,
    );
    expect(seen).toEqual([{ attachmentId: id.toLowerCase(), alt: 'Biểu đồ' }]);
    expect(withRenderer.match(/<img\b/g)).toHaveLength(1);
    expect(withRenderer).toContain('data-testid="rendered-img"');
    expect(withRenderer).not.toContain('href="https://evil.example/t.gif"');
    expect(withRenderer).not.toContain('href="javascript');
    expect(withRenderer).toContain('![pixel](https://evil.example/t.gif)');
    expect(withRenderer).toContain('![js](javascript:alert(1))');
    expect(withRenderer).toContain('![svg](data:image/svg+xml;base64,PHN2Zz4=)');

    // Without a resolver (e.g. public note view), even canonical attachment URLs render no <img>.
    const withoutRenderer = html(`![Biểu đồ](/api/notes/attachments/${id})`);
    expect(withoutRenderer).not.toContain('<img');
    expect(withoutRenderer).toContain('data-testid="note-image-fallback"');
  });

  it('formats and inserts note image markdown safely at the cursor position (#13800)', () => {
    const att = { id: '22222222-2222-4222-8222-22222222222B', filename: 'ảnh [báo\ncáo].png' };
    const formatted = formatNoteImageMarkdown(att);
    expect(formatted).toBe('![ảnh báo cáo .png](/api/notes/attachments/22222222-2222-4222-8222-22222222222b)');

    expect(insertNoteImageMarkdown('Trên\n\nDưới', 5, 5, formatted)).toEqual({
      value: `Trên\n${formatted}\nDưới`,
      caret: 5 + formatted.length,
    });
    expect(insertNoteImageMarkdown('Trước sau', 6, 6, formatted)).toEqual({
      value: `Trước \n${formatted}\nsau`,
      caret: 6 + 1 + formatted.length + 1,
    });
  });

  it('keeps headings above separator lines, handles escaped backslashes before pipes, and strips image syntax in cleanNoteLineText (#13800)', () => {
    const headingAndSep = '# A | B\n| --- | --- |';
    expect(parseBlocks(headingAndSep)[0]).toEqual({ kind: 'heading', level: 1, text: 'A | B' });

    const escapedBackslashTable = '| Cột 1 | Cột 2 |\n| --- | --- |\n| path\\\\| value |';
    expect(parseBlocks(escapedBackslashTable)).toEqual([
      {
        kind: 'table',
        headers: ['Cột 1', 'Cột 2'],
        alignments: ['left', 'left'],
        rows: [['path\\\\', 'value']],
      },
    ]);

    expect(cleanNoteLineText('![Biểu đồ](/api/notes/attachments/11111111-1111-4111-8111-111111111111)')).toBe('Biểu đồ');

    const repeatedOpen = '![a'.repeat(500);
    expect(html(repeatedOpen)).toContain('![a');

    // Wiki-links with `|` inside table headers and body rows must not split columns.
    const wikiTable = [
      '| Tài liệu | [[11111111-1111-4111-8111-111111111111|SOP Thuế]] |',
      '| --- | --- |',
      '| [[22222222-2222-4222-8222-222222222222|Kế hoạch]] | 100 |',
    ].join('\n');
    expect(parseBlocks(wikiTable)).toEqual([
      {
        kind: 'table',
        headers: ['Tài liệu', '[[11111111-1111-4111-8111-111111111111|SOP Thuế]]'],
        alignments: ['left', 'left'],
        rows: [['[[22222222-2222-4222-8222-222222222222|Kế hoạch]]', '100']],
      },
    ]);

    // Unmatched backtick must not swallow later pipe separators.
    const unmatchedBacktickTable = '| it`s | 100 |\n| --- | --- |\n| can`t | 200 |';
    expect(parseBlocks(unmatchedBacktickTable)).toEqual([
      {
        kind: 'table',
        headers: ['it`s', '100'],
        alignments: ['left', 'left'],
        rows: [['can`t', '200']],
      },
    ]);

    // Repeated `![a](` without closing parens and oversized image URLs stay linear and never degrade into <a>.
    const repeatedUnclosedUrl = '![a]('.repeat(2_000);
    expect(html(repeatedUnclosedUrl)).toContain('![a](');
    expect(html(repeatedUnclosedUrl)).not.toContain('<img');
    const oversizedExternalImg = `![tracker](https://evil.example/${'x'.repeat(400)}.png)`;
    const oversizedHtml = html(oversizedExternalImg);
    expect(oversizedHtml).not.toContain('<img');
    expect(oversizedHtml).not.toContain('<a ');
  });

  it('never replaces edited or newly selected text when an async image paste finishes (#13800)', () => {
    // Unchanged body and selection: replace the paste-time selection.
    expect(
      resolveNoteImageInsertRange(
        'hello world',
        { start: 6, end: 11, sourceBody: 'hello world' },
        { start: 6, end: 11 },
      ),
    ).toEqual({ start: 6, end: 11 });

    // User selected different text while upload ran: insert at collapsed caret instead of deleting it.
    expect(
      resolveNoteImageInsertRange(
        'hello world',
        { start: 0, end: 0, sourceBody: 'hello world' },
        { start: 6, end: 11 },
      ),
    ).toEqual({ start: 11, end: 11 });

    // User typed and blurred while upload ran: collapse to clamped paste end instead of overwriting new text.
    expect(
      resolveNoteImageInsertRange(
        'hello brave new world',
        { start: 6, end: 11, sourceBody: 'hello world' },
        null,
      ),
    ).toEqual({ start: 11, end: 11 });

    // User typed while focused: insert at live collapsed selection end.
    expect(
      resolveNoteImageInsertRange(
        'hello world!',
        { start: 6, end: 11, sourceBody: 'hello world' },
        { start: 12, end: 12 },
      ),
    ).toEqual({ start: 12, end: 12 });

    // Manual insert with no preferred range uses live selection.
    expect(resolveNoteImageInsertRange('abc def', undefined, { start: 4, end: 7 })).toEqual({ start: 4, end: 7 });
  });

  it('does not steal focus on async paste completion when the editor lost focus mid-upload (#13881)', () => {
    expect(resolveNoteImageFocusAction(true, false)).toBe('skip');
    expect(resolveNoteImageFocusAction(true, true)).toBe('select-only');
    expect(resolveNoteImageFocusAction(false, false)).toBe('focus-and-select');
    expect(resolveNoteImageFocusAction(false, true)).toBe('focus-and-select');

    // Manual insert in Preview mode (no mounted textarea) returns null so inserts append safely.
    expect(resolveManualImageSelection(false, false, null, false)).toBeNull();
    // Manual insert in unfocused Write mode uses the textarea DOM selection rather than stale React state.
    expect(resolveManualImageSelection(true, false, { start: 4, end: 4 }, false)).toEqual({ start: 4, end: 4 });
    // Focused editor uses live DOM selection.
    expect(resolveManualImageSelection(true, true, { start: 1, end: 3 }, false)).toEqual({
      start: 1,
      end: 3,
    });
    // Async paste never uses DOM selection when unfocused.
    expect(resolveManualImageSelection(true, false, { start: 4, end: 8 }, true)).toBeNull();

    const previewInsert = insertNoteImageMarkdownBatch(
      'alpha beta',
      [{ markdown: '![x.png](/api/notes/attachments/11111111-1111-4111-8111-111111111111)' }],
      resolveManualImageSelection(false, false, null, false),
      500,
    );
    expect(previewInsert.value).toBe('alpha beta\n![x.png](/api/notes/attachments/11111111-1111-4111-8111-111111111111)');
  });

  it('drains queued pending image pastes atomically in FIFO order and stops cleanly on overflow (#13881)', () => {
    const firstMd = '![one.png](/api/notes/attachments/11111111-1111-4111-8111-111111111111)';
    const secondMd = '![two.png](/api/notes/attachments/22222222-2222-4222-8222-222222222222)';
    const empty = insertNoteImageMarkdownBatch('hello world', [], { start: 5, end: 5 }, 500);
    expect(empty).toEqual({ value: 'hello world', caret: 5, inserted: false, overflowed: false, history: null });

    const ordered = insertNoteImageMarkdownBatch(
      'hello world',
      [
        { markdown: firstMd, range: { start: 5, end: 5, sourceBody: 'hello world' } },
        { markdown: secondMd, range: { start: 5, end: 5, sourceBody: 'hello world' } },
      ],
      null,
      500,
    );
    expect(ordered.inserted).toBe(true);
    expect(ordered.overflowed).toBe(false);
    expect(ordered.value).toBe(`hello\n${firstMd}\n${secondMd}\n world`);
    expect(ordered.value.indexOf(firstMd)).toBeLessThan(ordered.value.indexOf(secondMd));

    // Distinct non-overlapping offsets shift cleanly past earlier inserts instead of collapsing onto the first caret.
    const distinct = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [
        { markdown: firstMd, range: { start: 5, end: 5, sourceBody: 'alpha beta gamma' } },
        { markdown: secondMd, range: { start: 16, end: 16, sourceBody: 'alpha beta gamma' } },
      ],
      null,
      500,
    );
    expect(distinct.inserted).toBe(true);
    expect(distinct.overflowed).toBe(false);
    expect(distinct.value).toBe(`alpha\n${firstMd}\n beta gamma\n${secondMd}`);

    // Out-of-order distinct offsets (later offset first, earlier offset second) keep both anchors intact.
    const reverseOffsets = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [
        { markdown: firstMd, range: { start: 16, end: 16, sourceBody: 'alpha beta gamma' } },
        { markdown: secondMd, range: { start: 5, end: 5, sourceBody: 'alpha beta gamma' } },
      ],
      null,
      500,
    );
    expect(reverseOffsets.value).toBe(`alpha\n${secondMd}\n beta gamma\n${firstMd}`);

    // Mixed sourceBody values: fallback item's inserted length extends the previous tracked entry so item 3 stays uncorrupted.
    const thirdMd = '![three.png](/api/notes/attachments/33333333-3333-4333-8333-333333333333)';
    const mixedSource = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [
        { markdown: firstMd, range: { start: 5, end: 5, sourceBody: 'alpha' } },
        { markdown: secondMd, range: { start: 5, end: 5, sourceBody: 'alpha' } },
        { markdown: thirdMd, range: { start: 16, end: 16, sourceBody: 'alpha beta gamma' } },
      ],
      null,
      500,
    );
    expect(mixedSource.inserted).toBe(true);
    expect(mixedSource.overflowed).toBe(false);
    expect(mixedSource.value).toBe(`alpha\n${firstMd}\n${secondMd}\n beta gamma\n${thirdMd}`);

    // Overlapping non-collapsed selections only subtract text actually removed (never double-subtract).
    const overlappingSelected = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [
        { markdown: firstMd, range: { start: 0, end: 5, sourceBody: 'alpha beta gamma' } },
        { markdown: secondMd, range: { start: 0, end: 5, sourceBody: 'alpha beta gamma' } },
        { markdown: thirdMd, range: { start: 11, end: 16, sourceBody: 'alpha beta gamma' } },
      ],
      null,
      500,
    );
    expect(overlappingSelected.value).toBe(`${firstMd}\n${secondMd}\n beta \n${thirdMd}`);

    // Two sequential unfocused paste completions at different offsets shift cleanly via history without splitting image 1.
    const seq1 = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [{ markdown: firstMd, range: { start: 5, end: 5, sourceBody: 'alpha beta gamma' } }],
      null,
      500,
    );
    const seq2 = insertNoteImageMarkdownBatch(
      seq1.value,
      [{ markdown: secondMd, range: { start: 16, end: 16, sourceBody: 'alpha beta gamma' } }],
      null,
      500,
      seq1.history,
    );
    expect(seq2.value).toBe(`alpha\n${firstMd}\n beta gamma\n${secondMd}`);

    // Two sequential unfocused paste completions at the same offset preserve FIFO order.
    const seqSame2 = insertNoteImageMarkdownBatch(
      seq1.value,
      [{ markdown: secondMd, range: { start: 5, end: 5, sourceBody: 'alpha beta gamma' } }],
      null,
      500,
      seq1.history,
    );
    expect(seqSame2.value).toBe(`alpha\n${firstMd}\n${secondMd}\n beta gamma`);

    // Paste 2 captured directly against seq1.value at the end must ignore stale priorHistory and insert at the end.
    const seqFresh2 = insertNoteImageMarkdownBatch(
      seq1.value,
      [{ markdown: secondMd, range: { start: seq1.value.length, end: seq1.value.length, sourceBody: seq1.value } }],
      null,
      500,
      seq1.history,
    );
    expect(seqFresh2.value).toBe(`${seq1.value}\n${secondMd}`);

    // Codex review regression: when user selects [0, 5], pastes two images, then moves caret to end before uploads finish,
    // neither completion may delete the old selection range.
    const moved1 = insertNoteImageMarkdownBatch(
      'alpha beta gamma',
      [{ markdown: firstMd, range: { start: 0, end: 5, sourceBody: 'alpha beta gamma' } }],
      { start: 16, end: 16 },
      500,
    );
    expect(moved1.value).toBe(`alpha beta gamma\n${firstMd}`);
    const moved2 = insertNoteImageMarkdownBatch(
      moved1.value,
      [{ markdown: secondMd, range: { start: 0, end: 5, sourceBody: 'alpha beta gamma' } }],
      { start: moved1.caret, end: moved1.caret },
      500,
      moved1.history,
    );
    expect(moved2.value).toBe(`alpha beta gamma\n${firstMd}\n${secondMd}`);

    // If user moves the caret again after moved1, moved2 must insert at the new live caret without deleting [0, 5].
    const movedAgain2 = insertNoteImageMarkdownBatch(
      moved1.value,
      [{ markdown: secondMd, range: { start: 0, end: 5, sourceBody: 'alpha beta gamma' } }],
      { start: 10, end: 10 },
      500,
      moved1.history,
    );
    expect(movedAgain2.value).toBe(`alpha beta\n${secondMd}\n gamma\n${firstMd}`);

    // When the second item exceeds maxLength, the first stays inserted and overflowed is flagged.
    const partial = insertNoteImageMarkdownBatch(
      'hi',
      [
        { markdown: firstMd, range: { start: 2, end: 2, sourceBody: 'hi' } },
        { markdown: secondMd, range: { start: 2, end: 2, sourceBody: 'hi' } },
      ],
      null,
      2 + 1 + firstMd.length,
    );
    expect(partial.inserted).toBe(true);
    expect(partial.overflowed).toBe(true);
    expect(partial.value).toBe(`hi\n${firstMd}`);

    // When the first item itself exceeds maxLength, nothing is inserted.
    const none = insertNoteImageMarkdownBatch(
      'hi',
      [{ markdown: firstMd, range: { start: 2, end: 2, sourceBody: 'hi' } }],
      null,
      10,
    );
    expect(none).toMatchObject({ value: 'hi', caret: 2, inserted: false, overflowed: true });
  });

  it('caps table columns and total padded cells to prevent quadratic expansion (#13800)', () => {
    const wideCols = Array.from({ length: 100 }, (_, i) => `C${i}`).join('|');
    const wideSep = Array.from({ length: 100 }, () => '---').join('|');
    const wideBlocks = parseBlocks(`|${wideCols}|\n|${wideSep}|\n||`);
    expect(wideBlocks.some((b) => b.kind === 'table')).toBe(false);

    const sixtyCols = Array.from({ length: 64 }, (_, i) => `C${i}`).join('|');
    const sixtySep = Array.from({ length: 64 }, () => '---').join('|');
    const manyRows = Array.from({ length: 200 }, () => '||').join('\n');
    const cappedBlocks = parseBlocks(`|${sixtyCols}|\n|${sixtySep}|\n${manyRows}`);
    const tableBlock = cappedBlocks.find((b) => b.kind === 'table');
    expect(tableBlock).toBeDefined();
    if (tableBlock && tableBlock.kind === 'table') {
      // 1 header + 155 body rows = 156 * 64 = 9,984 <= 10,000 total cells.
      expect(tableBlock.rows.length).toBeLessThanOrEqual(155);
    }
  });
});

describe('note helpers (#1671)', () => {
  it('parses tags as the server keeps them', () => {
    expect(parseTags(' Ngân hàng, thuế,, ngân hàng ,')).toEqual(['ngân hàng', 'thuế']);
    expect(parseTags('#ngân hàng, thuế')).toEqual(['#ngân hàng', 'thuế']);
    expect(parseTags('')).toEqual([]);
    expect(parseTags(Array.from({ length: 30 }, (_, i) => `t${i}`).join(','))).toHaveLength(20);
  });

  it('warns on a line that looks like a password', () => {
    for (const text of ['Mật khẩu: abc', 'mat khau = 123', 'Ngân hàng\npassword: x', 'pass:1']) expect(looksLikePassword(text), text).toBe(true);
    for (const text of ['Đổi mật khẩu cổng thuế trước ngày 5', 'passport của giám đốc', '']) expect(looksLikePassword(text), text).toBe(false);
  });

  it('parses the address, dropping what is not a note id or a list', () => {
    const id = '0192f3a4-5b6c-7d8e-9f01-23456789ABCD';
    expect(parseNotesSearch({ note: id, list: 'trash', q: '  hoa don ' })).toEqual({ note: id.toLowerCase(), list: 'trash', q: 'hoa don' });
    expect(parseNotesSearch({ note: 'x', list: 'all', q: ' ' })).toEqual({});
  });
});
