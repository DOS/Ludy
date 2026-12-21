// SPDX-License-Identifier: AGPL-3.0-only
// Quick Capture & 1-click Web Clipper unit tests (#3560): zero extra permissions for Quick Capture, explicit opt-in
// permissions ('activeTab', 'scripting') gated behind user click, URL scheme validation, and safe HTML-to-Markdown.
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../src/api.ts';
import { FEATURES } from '../src/features.ts';
import {
  CLIP_BODY_MAX,
  CLIP_TAG_MAX,
  CLIP_TITLE_MAX,
  NOTES_CLIP_FEATURE,
  WEB_CLIPPER_PERMISSIONS,
  captureActiveTab,
  capturePage,
  htmlToMarkdown,
  parseTagsInput,
  snapshotDomPage,
  snapshotToClip,
  validateClipUrl,
} from '../src/page-capture.ts';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('Quick Capture permissions and API client', () => {
  it('needs zero optional browser permissions for Notes Quick Capture', () => {
    const notesFeature = FEATURES.find((f) => f.id === 'notes');
    expect(notesFeature).toEqual({ id: 'notes', scope: 'notes', permissions: [] });
    expect([...WEB_CLIPPER_PERMISSIONS]).toEqual(['activeTab', 'scripting']);
  });

  it('sends Quick Capture notes and to-dos only to write-only routes with bearer auth and no credentials', async () => {
    const noteId = '11111111-1111-4111-8111-111111111111';
    const todoId = '22222222-2222-4222-8222-222222222222';
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = createClient('https://ludy.example', 'crx_notes_1', async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/rpc/notes/clip')) {
        return new Response(JSON.stringify({ json: { noteId, revision: 1 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ json: { todoId, revision: 1 } }), { status: 200 });
    });

    const clipped = await client.clipNote({
      title: '  Ghi chú nhanh  ',
      body: 'Nội dung mẫu',
      tags: ['họp', 'giao-ban'],
      sourceUrl: 'https://example.com/bai-viet?id=42',
    });
    expect(clipped).toEqual({ noteId, revision: 1 });

    const todo = await client.quickCaptureTodo({
      title: '  Gọi lại khách hàng  ',
      details: 'Trao đổi báo giá',
      dueOn: '2027-02-15',
    });
    expect(todo).toEqual({ todoId, revision: 1 });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://ludy.example/api/rpc/notes/clip');
    expect(calls[1]!.url).toBe('https://ludy.example/api/rpc/notes/todos/quickCapture');
    for (const c of calls) {
      expect(c.init?.method).toBe('POST');
      expect(c.init?.credentials).toBe('omit');
      expect(new Headers(c.init?.headers).get('authorization')).toBe('Bearer crx_notes_1');
    }
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      json: {
        title: 'Ghi chú nhanh',
        body: 'Nội dung mẫu',
        tags: ['họp', 'giao-ban'],
        sourceUrl: 'https://example.com/bai-viet?id=42',
      },
    });
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({
      json: {
        title: 'Gọi lại khách hàng',
        details: 'Trao đổi báo giá',
        dueOn: '2027-02-15',
      },
    });
  });

  it('parses and deduplicates tags cleanly within length caps', () => {
    expect(parseTagsInput(' #Hop, khach-hang , hop , ,  ')).toEqual(['hop', 'khach-hang']);
    expect(parseTagsInput('a'.repeat(50) + ', ok')).toEqual(['ok']);
    expect(parseTagsInput(Array.from({ length: 25 }, (_, i) => `t${i}`).join(','))).toHaveLength(20);
  });

  it('sanitizes control, bidi, newline, and lone-surrogate chars in tags within server UTF-16 limits (#10231)', () => {
    const maxEmojiTag = '🚀'.repeat(CLIP_TAG_MAX / 2);
    const overEmojiTag = '🚀'.repeat(CLIP_TAG_MAX / 2 + 1);
    expect(parseTagsInput(`${maxEmojiTag}, ${overEmojiTag}`)).toEqual([maxEmojiTag]);
    expect(parseTagsInput(' #tag\nwith\ttabs , \u202ehop\u0007\u0085 , \u2066\u0007\ud800 , ok\udfff , \ud800\u0007\udc00 ')).toEqual([
      'tag with tabs',
      'hop',
      'ok',
    ]);
  });
});

describe('URL validation', () => {
  it('accepts normal http/https URLs and refuses unsafe schemes or embedded credentials', () => {
    expect(validateClipUrl('https://example.com/a/b?q=1#sec')).toBe('https://example.com/a/b?q=1#sec');
    expect(validateClipUrl('http://localhost:8080/page')).toBe('http://localhost:8080/page');
    expect(validateClipUrl('https://example.com/🚀')).toBe('https://example.com/%F0%9F%9A%80');
    for (const bad of [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'chrome://settings',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html',
      'about:blank',
      'file:///etc/passwd',
      'https://user:secret@example.com/private',
      'https://user@example.com/',
      'https://example.com/\ninjected',
      'https://example.com/\u0080c1',
      'https://example.com/\u0085nel',
      'https://example.com/\u009fc1',
      'https://example.com/\u202ebidi',
      'https://example.com/\u2066isolate',
      'https://example.com/\u200frlm',
      'https://example.com/\u061calm',
      'https://example.com/\ud800surrogate',
      'https://example.com/\udfffsurrogate',
      `https://example.com/${'🚀'.repeat(200)}`,
      `https://example.com/${'a'.repeat(2100)}`,
    ]) {
      expect(validateClipUrl(bad), bad).toBeNull();
    }
  });
});

describe('HTML to Markdown conversion and escaping', () => {
  it('converts semantic HTML cleanly while stripping scripts, styles, forms, and nav chrome', () => {
    const html = `
      <nav><a href="/home">Trang chủ</a></nav>
      <article>
        <h1>Báo cáo quý 1 &amp; kế hoạch</h1>
        <p>Đoạn văn với <strong>in đậm</strong>, <em>nghiêng</em> và <code>npm test</code>.</p>
        <blockquote>Trích dẫn quan trọng</blockquote>
        <ul><li>Mục một</li><li>Mục hai với <a href="/docs/1">tài liệu</a></li></ul>
        <ol><li>Bước A</li><li>Bước B</li></ol>
        <pre><code>const total = 100;</code></pre>
        <script>alert('xss')</script>
        <style>body { display: none; }</style>
        <form><input type="password" value="secret"/></form>
      </article>
      <footer>Bản quyền 2027</footer>
    `;
    const md = htmlToMarkdown(html, 'https://example.com/posts/1');
    expect(md).toContain('# Báo cáo quý 1 & kế hoạch');
    expect(md).toContain('Đoạn văn với **in đậm**, *nghiêng* và `npm test`.');
    expect(md).toContain('> Trích dẫn quan trọng');
    expect(md).toContain('- Mục một');
    expect(md).toContain('- Mục hai với [tài liệu](https://example.com/docs/1)');
    expect(md).toContain('1. Bước A');
    expect(md).toContain('2. Bước B');
    expect(md).toContain('```\nconst total = 100;\n```');
    expect(md).not.toContain('alert');
    expect(md).not.toContain('display: none');
    expect(md).not.toContain('secret');
    expect(md).not.toContain('Trang chủ');
    expect(md).not.toContain('Bản quyền 2027');
  });

  it('drops dangerous link schemes, escapes bracket/paren injection, preserves table cells, and handles attr quotes', () => {
    const html = `
      <p>
        <a href="javascript:alert(1)">Click JS</a>
        <a href="data:text/html,hi">Click Data</a>
        <a data-href="https://evil.example/track" href="https://example.com/a(1)/b)">Safe [Label]</a>
      </p>
      <table><tr><td>12</td><td>34</td></tr><tr><td>56</td><td>78</td></tr></table>
      <div title="1 > 0">Visible</div>
    `;
    const md = htmlToMarkdown(html, 'https://example.com/');
    expect(md).toContain('Click JS');
    expect(md).not.toContain('javascript:');
    expect(md).toContain('Click Data');
    expect(md).not.toContain('data:');
    expect(md).not.toContain('evil.example');
    expect(md).toContain('[Safe \\[Label\\]](https://example.com/a%281%29/b%29)');
    expect(md).toContain('12 34\n56 78');
    expect(md).toContain('Visible');
  });

  it('completely strips nested, overlapping, and unclosed HTML comment or CDATA openers', () => {
    for (const html of ['<p>Start<<!--x-->!--y-->End</p>', '<p>Start<!--<!-- -->End</p>', '<p>Start<![CDATA[payload]]>End</p>']) {
      const md = htmlToMarkdown(html, 'https://example.com/');
      expect(md).not.toContain('<!--');
      expect(md).not.toContain('<![CDATA[');
      expect(md).toContain('StartEnd');
    }
    for (const html of [
      '<p>Start<!<!--->End</p>',
      '<p>Start<!--<!-->End</p>',
      '<p>Start<!--<script>alert(1)</script>End',
      '<p>Start<!<![CDATA[openEnd</p>',
    ]) {
      const md = htmlToMarkdown(html, 'https://example.com/');
      expect(md).not.toContain('<!--');
      expect(md).not.toContain('<![CDATA[');
      expect(md).not.toContain('alert(1)');
      expect(md).toContain('Start');
    }
  });

  it('converts large multi-thousand-block HTML in linear time without quadratic slowdown', () => {
    const html = '<p>Sample paragraph content line.</p>'.repeat(5_000);
    const start = performance.now();
    const md = htmlToMarkdown(html, 'https://example.com/');
    const elapsedMs = performance.now() - start;
    expect(md.length).toBeGreaterThan(50_000);
    expect(md.length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('prefers selected HTML when present, falls back to plain text when needed, and respects CLIP_BODY_MAX', () => {
    const selectionClip = snapshotToClip({
      url: 'https://example.com/article',
      title: '  Bài viết   rất dài  ',
      selectedHtml: '<p>Đoạn được chọn</p>',
      selectedText: 'Đoạn được chọn',
      contentHtml: '<p>Toàn bộ trang</p>',
      textFallback: 'Toàn bộ trang',
    });
    expect(selectionClip).toEqual({
      title: 'Bài viết rất dài',
      body: 'Đoạn được chọn',
      sourceUrl: 'https://example.com/article',
    });

    const fallbackClip = snapshotToClip({
      url: 'https://example.com/plain',
      title: '',
      selectedHtml: '',
      selectedText: '',
      contentHtml: '<script>ignored()</script>',
      textFallback: 'x'.repeat(CLIP_BODY_MAX + 500),
    });
    expect(fallbackClip?.title).toBe('example.com');
    expect(fallbackClip?.body.length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(fallbackClip?.body.endsWith('...')).toBe(true);
  });

  it('does not swallow remaining content after void <input>/<embed>, mismatched skip tags, or raw-text blocks (#10231)', () => {
    const html = `
      <p>Before input</p>
      <input type="text" value="ignored">
      <h2>After input heading</h2>
      <embed src="https://example.com/widget.swf">
      <p>After embed paragraph with <a href="/ok">link</a></p>
      <form><input type="email"><p>Inside form</p></form>
      <p>After form</p>
      <nav><header>Nested unclosed header</nav>
      <p>After mismatched nav</p>
      <nav><header><nav>Inner nav</nav>Still in header</header></nav>
      <p>After properly nested nav</p>
      <script>const html = "<nav><form><script>";</script>
      <p>After script with fake tags</p>
      <style>.x::after { content: "<header></nav>"; }</style>
      <p>After style with fake tags</p>
      <noscript><iframe src="https://example.com"><nav>No JS</noscript>
      <p>After noscript with fake tags</p>
      <textarea><script>const hidden = 1;</textarea>
      <p>After textarea with script tag</p>
      <iframe><script>const frameHidden = 1;</iframe>
      <p>After iframe with script tag</p>
      <nav><script>const closeNav = "</nav>";</script>Still in nav</nav>
      <p>After nav wrapping script</p>
    `;
    const md = htmlToMarkdown(html, 'https://example.com/');
    expect(md).toContain('Before input');
    expect(md).toContain('## After input heading');
    expect(md).toContain('After embed paragraph with [link](https://example.com/ok)');
    expect(md).not.toContain('Inside form');
    expect(md).toContain('After form');
    expect(md).not.toContain('Nested unclosed header');
    expect(md).toContain('After mismatched nav');
    expect(md).not.toContain('Inner nav');
    expect(md).not.toContain('Still in header');
    expect(md).toContain('After properly nested nav');
    expect(md).not.toContain('const html');
    expect(md).toContain('After script with fake tags');
    expect(md).toContain('After style with fake tags');
    expect(md).not.toContain('No JS');
    expect(md).toContain('After noscript with fake tags');
    expect(md).not.toContain('hidden');
    expect(md).toContain('After textarea with script tag');
    expect(md).not.toContain('frameHidden');
    expect(md).toContain('After iframe with script tag');
    expect(md).not.toContain('Still in nav');
    expect(md).toContain('After nav wrapping script');
  });

  it('strips lone surrogates, C0/C1 controls, and bidi overrides from decoded entities and raw text (#10231)', () => {
    const html =
      '<p>A&#55296;&#xD800;&#xDFFF;&#57343;&#0;&#x07;&#11;&#x1f;&#x7f;&#x85;&#159;&#x202A;&#x202E;&#x2066;&#x2069;&#x200E;&#x200F;&#x061C;B&#x1F680;\u202e\u0085\u0007\ud800\u0007\udc00\ud800&#x07;\udc00C</p>' +
      '<pre>line1&#10;line2</pre>';
    const md = htmlToMarkdown(html, 'https://example.com/');
    expect(md).toContain('AB🚀C');
    expect(md).toContain('```\nline1\nline2\n```');
    expect(hasLoneSurrogate(md)).toBe(false);
    const hasUnsafeControlOrBidi = Array.from(md).some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return (
        (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0x200e ||
        code === 0x200f ||
        code === 0x061c
      );
    });
    expect(hasUnsafeControlOrBidi).toBe(false);
  });

  it('clamps astral Unicode titles and bodies within server UTF-16 caps without splitting surrogate pairs (#10231)', () => {
    const straddlingTitle = `${'a'.repeat(CLIP_TITLE_MAX - 1)}🚀trailing\u202e\u0007`;
    const exactFitTitle = `${'a'.repeat(CLIP_TITLE_MAX - 2)}🚀trailing\u202e\u0007`;
    const straddlingBody = `${'a'.repeat(CLIP_BODY_MAX - 4)}🚀zzzzz`;
    const exactFitBody = `${'a'.repeat(CLIP_BODY_MAX - 5)}🚀zzzzz`;

    const featureStraddling = NOTES_CLIP_FEATURE.toInput({
      page: {
        url: 'https://example.com/astral',
        title: straddlingTitle,
        selectedText: `${'b'.repeat(CLIP_BODY_MAX - 1)}🚀extra\u202e`,
      },
    });
    expect(featureStraddling.title).toBe('a'.repeat(CLIP_TITLE_MAX - 1));
    expect(String(featureStraddling.title).length).toBeLessThanOrEqual(CLIP_TITLE_MAX);
    expect(hasLoneSurrogate(String(featureStraddling.title))).toBe(false);
    expect(featureStraddling.body).toBe('b'.repeat(CLIP_BODY_MAX - 1));
    expect(String(featureStraddling.body).length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(String(featureStraddling.body))).toBe(false);

    const featureExact = NOTES_CLIP_FEATURE.toInput({
      page: {
        url: 'https://example.com/astral',
        title: exactFitTitle,
        selectedText: `${'b'.repeat(CLIP_BODY_MAX - 2)}🚀extra`,
      },
    });
    expect(featureExact.title).toBe(`${'a'.repeat(CLIP_TITLE_MAX - 2)}🚀`);
    expect(String(featureExact.title).length).toBe(CLIP_TITLE_MAX);
    expect(hasLoneSurrogate(String(featureExact.title))).toBe(false);
    expect(featureExact.body).toBe(`${'b'.repeat(CLIP_BODY_MAX - 2)}🚀`);
    expect(String(featureExact.body).length).toBe(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(String(featureExact.body))).toBe(false);

    const mdStraddling = htmlToMarkdown(`<p>${straddlingBody}</p>`, 'https://example.com/');
    expect(mdStraddling).toBe(`${'a'.repeat(CLIP_BODY_MAX - 4)}...`);
    expect(mdStraddling.length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(mdStraddling)).toBe(false);

    const mdExact = htmlToMarkdown(`<p>${exactFitBody}</p>`, 'https://example.com/');
    expect(mdExact.endsWith('🚀...')).toBe(true);
    expect(mdExact.length).toBe(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(mdExact)).toBe(false);

    const clip = snapshotToClip({
      url: 'https://example.com/astral',
      title: exactFitTitle,
      selectedHtml: '',
      selectedText: '\u202e\u0007   ',
      contentHtml: '',
      textFallback: straddlingBody,
    });
    expect(clip).not.toBeNull();
    expect(clip?.title).toBe(`${'a'.repeat(CLIP_TITLE_MAX - 2)}🚀`);
    expect(clip?.title.length).toBeLessThanOrEqual(CLIP_TITLE_MAX);
    expect(hasLoneSurrogate(clip?.title ?? '')).toBe(false);
    expect(clip?.body).toBe(`${'a'.repeat(CLIP_BODY_MAX - 4)}...`);
    expect(clip?.body.length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(clip?.body ?? '')).toBe(false);
  });

  it('closes unclosed <pre> and <code> fences at EOF and balances emphasis tags (#10231)', () => {
    expect(htmlToMarkdown('<pre>const x = 1;\n  const y = 2;', 'https://example.com/')).toBe('```\nconst x = 1;\n  const y = 2;\n```');
    expect(htmlToMarkdown('<pre><code>const a = 1;', 'https://example.com/')).toBe('```\nconst a = 1;\n```');
    expect(htmlToMarkdown('<p>Run <code>npm test', 'https://example.com/')).toBe('Run `npm test`');
    expect(htmlToMarkdown('<a href="https://example.com/cli">Run <code>npm', 'https://example.com/')).toBe(
      '[Run `npm`](https://example.com/cli)',
    );
    expect(htmlToMarkdown('<a href="https://example.com/pre"><pre>inline link code', 'https://example.com/')).toBe(
      '[inline link code](https://example.com/pre)',
    );
    expect(htmlToMarkdown('<p>Clean <b/><strong/><i/><em/><code/><pre/>text</b></strong></i></em></code></pre></p>')).toBe(
      'Clean text',
    );
    expect(htmlToMarkdown('<p><strong><b>Deep</b></strong> and <em><i>Tilt</i></em></p>')).toBe('**Deep** and *Tilt*');
    expect(htmlToMarkdown('<p><b>a <code>b</b> c</code> d</p>')).toBe('**a `b c`** d');
    expect(htmlToMarkdown('<p>Unclosed <strong>bold and <em>italic')).toBe('Unclosed **bold and *italic***');
  });
});

describe('Web Clipper opt-in execution boundary', () => {
  it('refuses when not clicked or optional permissions were not granted, without touching tabs or scripting', async () => {
    const contains = vi.fn(async () => false);
    const query = vi.fn(async () => [{ id: 1, url: 'https://example.com' }]);
    const executeSpy = vi.fn(async () => []);
    const executeScript = executeSpy as unknown as typeof chrome.scripting.executeScript;

    expect(await captureActiveTab({ permissions: { contains }, tabs: { query }, scripting: { executeScript }, clicked: false })).toEqual({
      ok: false,
      reason: 'notClicked',
    });
    expect(contains).not.toHaveBeenCalled();

    expect(await captureActiveTab({ permissions: { contains }, tabs: { query }, scripting: { executeScript }, clicked: true })).toEqual({
      ok: false,
      reason: 'permission',
    });
    expect(contains).toHaveBeenCalledWith({ permissions: ['activeTab', 'scripting'] });
    expect(query).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('refuses internal browser URLs before injecting scripts, and injects snapshotDomPage on click when allowed', async () => {
    const contains = vi.fn(async () => true);
    const executeSpy = vi.fn(async () => [
      {
        result: {
          url: 'https://example.com/doc',
          title: 'Tài liệu',
          selectedHtml: '',
          selectedText: '',
          contentHtml: '<h2>Tổng quan</h2><p>Nội dung sạch</p>',
          textFallback: 'Tổng quan Nội dung sạch',
        },
      },
    ]);
    const executeScript = executeSpy as unknown as typeof chrome.scripting.executeScript;

    const refused = await captureActiveTab({
      permissions: { contains },
      tabs: { query: vi.fn(async () => [{ id: 7, url: 'chrome://extensions' }]) },
      scripting: { executeScript },
      clicked: true,
    });
    expect(refused).toEqual({ ok: false, reason: 'unsupportedUrl' });
    expect(executeSpy).not.toHaveBeenCalled();

    const captured = await captureActiveTab({
      permissions: { contains },
      tabs: { query: vi.fn(async () => [{ id: 9, url: 'https://example.com/doc' }]) },
      scripting: { executeScript },
      clicked: true,
    });
    expect(executeSpy).toHaveBeenCalledWith({ target: { tabId: 9 }, func: snapshotDomPage });
    expect(captured).toEqual({
      ok: true,
      clip: {
        title: 'Tài liệu',
        body: '## Tổng quan\n\nNội dung sạch',
        sourceUrl: 'https://example.com/doc',
      },
    });
  });

  it('maps PageCaptureFeature to notes.note.clip and drops invalid URLs', () => {
    expect(capturePage(NOTES_CLIP_FEATURE, true, () => ({ url: 'javascript:alert(1)', title: '  Demo  ', selectedText: 'Body' }))).toEqual({
      command: 'notes.note.clip',
      input: { title: 'Demo', body: 'Body' },
    });
  });

  it('surfaces reopenNeeded when executeScript fails immediately after activeTab grant inside an open popup (#3742)', async () => {
    const contains = vi.fn(async () => true);
    const query = vi.fn(async () => [{ id: 12 }]);
    const executeScript = vi.fn(async () => {
      throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
    }) as unknown as typeof chrome.scripting.executeScript;

    expect(
      await captureActiveTab({
        permissions: { contains },
        tabs: { query },
        scripting: { executeScript },
        clicked: true,
        activeTabJustGranted: true,
      }),
    ).toEqual({ ok: false, reason: 'reopenNeeded' });

    expect(
      await captureActiveTab({
        permissions: { contains },
        tabs: { query },
        scripting: { executeScript },
        clicked: true,
        activeTabJustGranted: false,
      }),
    ).toEqual({ ok: false, reason: 'failed' });

    const succeedScript = vi.fn(async () => [
      {
        result: {
          url: 'https://example.com/ok',
          title: 'OK',
          selectedHtml: '',
          selectedText: '',
          contentHtml: '<p>Done</p>',
          textFallback: 'Done',
        },
      },
    ]) as unknown as typeof chrome.scripting.executeScript;

    expect(
      await captureActiveTab({
        permissions: { contains },
        tabs: { query },
        scripting: { executeScript: succeedScript },
        clicked: true,
        activeTabJustGranted: true,
      }),
    ).toEqual({
      ok: true,
      clip: { title: 'OK', body: 'Done', sourceUrl: 'https://example.com/ok' },
    });
  });

  it('aborts /api/config cleanly when AbortSignal.timeout fires (#3742)', async () => {
    const client = createClient('https://ludy.example', null, (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
      }),
    );
    await expect(client.config({ signal: AbortSignal.timeout(15) })).rejects.toThrow();
  });

  it('skips <article> and <main> candidates inside hidden ancestors in snapshotDomPage (#3742)', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;

    interface FakeEl {
      html: string;
      textContent: string;
      closestSelector: string | null;
      closest: (sel: string) => FakeEl | null;
      cloneNode: () => FakeEl;
      querySelectorAll: () => FakeEl[];
      remove: () => void;
    }

    const makeEl = (text: string, html: string, hiddenAncestorSelector: string | null): FakeEl => {
      const el: FakeEl = {
        html,
        textContent: text,
        closestSelector: hiddenAncestorSelector,
        closest(sel: string) {
          return this.closestSelector && sel.includes(this.closestSelector) ? this : null;
        },
        cloneNode() {
          return { ...this, innerHTML: this.html } as FakeEl;
        },
        querySelectorAll() {
          return [];
        },
        remove() {},
      };
      return el;
    };

    const hiddenArticle = makeEl('HIDDEN_ANCESTOR_ARTICLE '.repeat(12), '<p>HIDDEN_ANCESTOR_ARTICLE</p>', '[hidden]');
    const ariaHiddenMain = makeEl('ARIA_HIDDEN_MAIN '.repeat(12), '<p>ARIA_HIDDEN_MAIN</p>', '[aria-hidden="true"]');
    const displayNoneArticle = makeEl('DISPLAY_NONE_ARTICLE '.repeat(12), '<p>DISPLAY_NONE_ARTICLE</p>', '[style*="display: none"]');
    const visibleArticle = makeEl('VISIBLE_ARTICLE_CONTENT '.repeat(8), '<p>VISIBLE_ARTICLE_CONTENT</p>', null);
    const bodyEl = makeEl('VISIBLE_BODY', '<p>VISIBLE_BODY</p>', null);

    (globalThis as { window: unknown }).window = {
      location: { href: 'https://example.com/post' },
      getSelection: () => null,
    };
    (globalThis as { document: unknown }).document = {
      title: 'Post',
      activeElement: null,
      body: bodyEl,
      documentElement: bodyEl,
      createElement: () => {
        let held: { innerHTML?: string; textContent?: string } | null = null;
        return {
          append(node: { innerHTML?: string; textContent?: string }) {
            held = node;
          },
          querySelectorAll: () => [],
          get innerHTML() {
            return held?.innerHTML ?? '';
          },
          get textContent() {
            return held?.textContent ?? '';
          },
        };
      },
      querySelectorAll: (selector: string) =>
        selector.includes('article') ? [hiddenArticle, ariaHiddenMain, displayNoneArticle, visibleArticle] : [],
    };

    try {
      const snap = snapshotDomPage();
      expect(snap.contentHtml).toBe('<p>VISIBLE_ARTICLE_CONTENT</p>');
      expect(snap.textFallback).toContain('VISIBLE_ARTICLE_CONTENT');
      expect(snap.contentHtml).not.toContain('HIDDEN_ANCESTOR_ARTICLE');
      expect(snap.contentHtml).not.toContain('ARIA_HIDDEN_MAIN');
      expect(snap.contentHtml).not.toContain('DISPLAY_NONE_ARTICLE');
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
    }
  });

  it('validates tab.id, tab.pendingUrl, and malformed snapshots without throwing or misclassifying reopenNeeded (#10231)', async () => {
    const contains = vi.fn(async () => true);
    const executeSpy = vi.fn(async () => []);
    const executeScript = executeSpy as unknown as typeof chrome.scripting.executeScript;

    const badTabs: chrome.tabs.Tab[] = [
      { id: -1, url: 'https://example.com' },
      { id: 1.5, url: 'https://example.com' },
      { id: Number.NaN },
    ];
    for (const badTab of badTabs) {
      expect(
        await captureActiveTab({
          permissions: { contains },
          tabs: { query: vi.fn(async () => [badTab]) },
          scripting: { executeScript },
          clicked: true,
          activeTabJustGranted: true,
        }),
      ).toEqual({ ok: false, reason: 'failed' });
    }
    expect(executeSpy).not.toHaveBeenCalled();

    const pendingInternal = await captureActiveTab({
      permissions: { contains },
      tabs: { query: vi.fn(async () => [{ id: 5, url: '', pendingUrl: 'chrome://settings' } as chrome.tabs.Tab]) },
      scripting: { executeScript },
      clicked: true,
    });
    expect(pendingInternal).toEqual({ ok: false, reason: 'unsupportedUrl' });
    expect(executeSpy).not.toHaveBeenCalled();

    expect(snapshotToClip(null as unknown as Parameters<typeof snapshotToClip>[0])).toBeNull();
    expect(
      snapshotToClip({
        url: 'https://example.com',
        title: 123,
        selectedHtml: '',
        selectedText: '',
        contentHtml: '',
        textFallback: '',
      } as unknown as Parameters<typeof snapshotToClip>[0]),
    ).toBeNull();

    const malformedScript = vi.fn(async () => [
      { result: { url: 'https://example.com', title: 123 } },
    ]) as unknown as typeof chrome.scripting.executeScript;
    expect(
      await captureActiveTab({
        permissions: { contains },
        tabs: { query: vi.fn(async () => [{ id: 8, url: 'https://example.com' }]) },
        scripting: { executeScript: malformedScript },
        clicked: true,
        activeTabJustGranted: true,
      }),
    ).toEqual({ ok: false, reason: 'failed' });

    const internalSnapScript = vi.fn(async () => [
      {
        result: {
          url: 'chrome://settings',
          title: 'Settings',
          selectedHtml: '',
          selectedText: '',
          contentHtml: '<p>Internal</p>',
          textFallback: 'Internal',
        },
      },
    ]) as unknown as typeof chrome.scripting.executeScript;
    expect(
      await captureActiveTab({
        permissions: { contains },
        tabs: { query: vi.fn(async () => [{ id: 8 }]) },
        scripting: { executeScript: internalSnapScript },
        clicked: true,
        activeTabJustGranted: true,
      }),
    ).toEqual({ ok: false, reason: 'unsupportedUrl' });
  });

  it('excludes selections whose focusNode drags into form fields and keeps snapshotDomPage self-contained (#10231)', () => {
    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevWin = (globalThis as { window?: unknown }).window;

    const makeFormAwareNode = (formTag: string | null) => ({
      parentElement: null,
      closest: (sel: string) => (formTag && sel.includes(formTag) ? {} : null),
    });

    const bodyNode = {
      cloneNode: () => ({ innerHTML: '<p>Page body</p>', textContent: 'Page body' }),
      closest: () => null,
    };

    const runWithSelection = (anchorFormTag: string | null, focusFormTag: string | null) => {
      (globalThis as { window: unknown }).window = {
        location: { href: 'https://example.com/form' },
        getSelection: () => ({
          isCollapsed: false,
          anchorNode: makeFormAwareNode(anchorFormTag),
          focusNode: makeFormAwareNode(focusFormTag),
          rangeCount: 1,
          getRangeAt: () => ({
            startContainer: makeFormAwareNode(anchorFormTag),
            endContainer: makeFormAwareNode(focusFormTag),
            cloneContents: () => ({ innerHTML: '<p>Selected secret</p>', textContent: 'Selected secret' }),
          }),
        }),
      };
      (globalThis as { document: unknown }).document = {
        title: 'Form Page',
        activeElement: null,
        body: bodyNode,
        documentElement: bodyNode,
        createElement: () => {
          let held: { innerHTML?: string; textContent?: string } | null = null;
          return {
            append(node: { innerHTML?: string; textContent?: string }) {
              held = node;
            },
            querySelectorAll: () => [],
            get innerHTML() {
              return held?.innerHTML ?? '';
            },
            get textContent() {
              return held?.textContent ?? '';
            },
          };
        },
        querySelectorAll: () => [],
      };
      // Invoke via serialized function body to verify zero outer closures or module imports.
      const serialized = new Function(`return (${snapshotDomPage.toString()})();`) as () => ReturnType<typeof snapshotDomPage>;
      return serialized();
    };

    try {
      const draggedIntoInput = runWithSelection(null, 'input');
      expect(draggedIntoInput.selectedText).toBe('');
      expect(draggedIntoInput.selectedHtml).toBe('');

      const draggedIntoTextarea = runWithSelection(null, 'textarea');
      expect(draggedIntoTextarea.selectedText).toBe('');
      expect(draggedIntoTextarea.selectedHtml).toBe('');

      const safeSelection = runWithSelection(null, null);
      expect(safeSelection.selectedText).toBe('Selected secret');
      expect(safeSelection.selectedHtml).toBe('<p>Selected secret</p>');
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { window?: unknown }).window = prevWin;
    }
  });
});
