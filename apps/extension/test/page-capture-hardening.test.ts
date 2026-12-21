// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for apps/extension/src/page-capture.ts (#10918): prototype-safe heading/entity lookups,
// full Unicode Cc/Cf/tag/separator scrubbing + Vietnamese NFC tag normalization, bounded HTML/entity parsing,
// surrogate-safe UTF-16 contract bounds, and defensive snapshot/activeTab guards.
import { describe, expect, it, vi } from 'vitest';
import {
  CLIP_BODY_MAX,
  CLIP_RAW_HTML_MAX,
  CLIP_TAG_MAX,
  CLIP_TITLE_MAX,
  NOTES_CLIP_FEATURE,
  captureActiveTab,
  htmlToMarkdown,
  parseTagsInput,
  snapshotToClip,
  validateClipUrl,
  type ActiveTabCaptureApis,
  type DomClipSnapshot,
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

describe('page-capture prototype-safe lookups (#10918)', () => {
  it('ignores Object.prototype tag names in HEADING_LEVEL and entity names in NAMED_ENTITIES', () => {
    const html = [
      '<constructor>Alpha</constructor>',
      '<toString>Beta</toString>',
      '<valueOf>Gamma</valueOf>',
      '<hasOwnProperty>Delta</hasOwnProperty>',
      '<prototype>Epsilon</prototype>',
      '<p>Entities: &constructor; &toString; &valueOf; &amp; &hellip;</p>',
      '<h1>Valid H1</h1><h3>Valid H3</h3><h6>Valid H6</h6>',
    ].join('');

    const md = htmlToMarkdown(html, 'https://example.com/');
    expect(md).toContain('Alpha');
    expect(md).toContain('Beta');
    expect(md).toContain('Gamma');
    expect(md).toContain('Delta');
    expect(md).toContain('Epsilon');
    expect(md).not.toMatch(/function Object|\[native code\]/);
    expect(md).toContain('Entities: &constructor; &toString; &valueOf; & ...');
    expect(md).toContain('# Valid H1');
    expect(md).toContain('### Valid H3');
    expect(md).toContain('###### Valid H6');
  });
});

describe('page-capture Unicode format/tag/separator scrubbing and Vietnamese NFC (#10918)', () => {
  it('strips Cc, Cf, Unicode tag chars (U+E0000..U+E007F), U+2028/U+2029, and lone surrogates from raw text and entities', () => {
    const rawInvisible = [
      '\u0000',
      '\u0007',
      '\u007f',
      '\u0085',
      '\u00ad', // soft hyphen (Cf)
      '\u061c', // ALM (Cf)
      '\u200b', // ZWSP (Cf)
      '\u200c', // ZWNJ (Cf)
      '\u200d', // ZWJ (Cf)
      '\u200e', // LRM (Cf)
      '\u200f', // RLM (Cf)
      '\u2028', // Line Separator
      '\u2029', // Paragraph Separator
      '\u202e', // RLO (Cf)
      '\u2060', // Word Joiner (Cf)
      '\u2066', // LRI (Cf)
      '\ufeff', // BOM (Cf)
      '\u{e0000}', // Unassigned tag block start
      '\u{e0001}', // Language Tag (Cf)
      '\u{e0020}', // Tag Space (Cf)
      '\u{e0061}', // Tag Latin Small Letter A (Cf)
      '\u{e007f}', // Cancel Tag (Cf)
      '\ud800\u200b\udc00', // Lone surrogates separated by ZWSP must not recombine
    ].join('');

    const entityInvisible = [
      '&#x00AD;',
      '&#x200B;',
      '&#x200C;',
      '&#x200D;',
      '&#x2028;',
      '&#x2029;',
      '&#x2060;',
      '&#xFEFF;',
      '&#xE0000;',
      '&#xE0001;',
      '&#917505;', // decimal U+E0001
      '&#xE0061;',
      '&#xE007F;',
      '&#xD800;&#xDC00;',
    ].join('');

    const md = htmlToMarkdown(
      `<p>Start${rawInvisible}Mid${entityInvisible}End&#x1F680;</p><pre>a&#10;b${rawInvisible}c</pre>`,
      'https://example.com/',
    );
    expect(md).toBe('StartMidEnd🚀\n\n```\na\nbc\n```');
    expect(hasLoneSurrogate(md)).toBe(false);
    expect(/[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/u.test(md.replace(/\n/g, ''))).toBe(false);

    const clipped = NOTES_CLIP_FEATURE.toInput({
      page: {
        url: 'https://example.com/clean',
        title: `Tieu${rawInvisible}De`,
        selectedText: `Dong1\nDong2${rawInvisible}End`,
      },
    });
    expect(clipped.title).toBe('TieuDe');
    expect(clipped.body).toBe('Dong1\nDong2End');
  });

  it('rejects Cf, Unicode tag chars, and U+2028/U+2029 in validateClipUrl and HTML link hrefs', () => {
    const badUrls = [
      'https://example.com/\u200bpath',
      'https://example.com/\u200cpath',
      'https://example.com/\u200dpath',
      'https://example.com/\u00adpath',
      'https://example.com/\u2060path',
      'https://example.com/\ufeffpath',
      '\ufeffhttps://example.com/leading-bom',
      'https://example.com/trailing-ls\u2028',
      'https://example.com/\u2028line-sep',
      'https://example.com/\u2029para-sep',
      'https://example.com/\u{e0000}tag0',
      'https://example.com/\u{e0001}tag1',
      'https://example.com/\u{e0061}taga',
      'https://example.com/\u{e007f}tagend',
      'https://example.com/trailing-nl\n',
    ];
    for (const url of badUrls) {
      expect(validateClipUrl(url), url).toBeNull();
    }
    expect(validateClipUrl('  https://example.com/ok  ')).toBe('https://example.com/ok');

    const md = htmlToMarkdown(
      '<p><a href="https://example.com/\u200bevil">ZWSP Link</a> <a href="https://example.com/&#x0a;bad">NL Entity Link</a> <a href="\n  https://example.com/safe  \n">Safe Link</a></p>',
      'https://example.com/',
    );
    expect(md).toContain('ZWSP Link');
    expect(md).not.toContain('evil');
    expect(md).toContain('NL Entity Link');
    expect(md).not.toContain('bad');
    expect(md).toContain('[Safe Link](https://example.com/safe)');
  });

  it('normalizes Vietnamese NFD to NFC in parseTagsInput before deduplicating and drops invisible-only tags', () => {
    const nfcHop = 'Họp';
    const nfdHop = nfcHop.normalize('NFD');
    const nfcViet = 'Tiếng Việt';
    const nfdViet = nfcViet.normalize('NFD');

    expect(nfdHop).not.toBe(nfcHop);
    expect(nfdViet).not.toBe(nfcViet);

    const parsed = parseTagsInput(
      [
        `#${nfdHop}`,
        nfcHop,
        `h\u200bọ\ufeffp\u{e0061}`,
        nfdViet,
        nfcViet.toUpperCase(),
        '\u200b',
        '\u200c\u200d',
        '\ufeff',
        '#\u200b\u202e',
        '\u{e0001}\u{e0061}\u{e007f}',
        '\u2028\u2029',
      ].join(', '),
    );
    expect(parsed).toEqual(['họp', 'tiếng việt']);

    // 30 Vietnamese 'ọ' chars in NFD = 60 UTF-16 units (> CLIP_TAG_MAX=40), but 30 units after NFC normalization.
    const nfdLongValid = 'ọ'.normalize('NFD').repeat(30);
    expect(nfdLongValid.length).toBe(60);
    expect(parseTagsInput(nfdLongValid)).toEqual(['ọ'.repeat(30)]);

    // Exceeds CLIP_TAG_MAX even after NFC normalization.
    const nfdTooLong = 'ọ'.normalize('NFD').repeat(CLIP_TAG_MAX + 1);
    expect(parseTagsInput(nfdTooLong)).toEqual([]);
  });
});

describe('page-capture bounded HTML/entity parsing and precompiled regexes (#10918)', () => {
  it('handles deeply nested comments and alternating comment/CDATA layers in linear time without O(N^2) hang', () => {
    const nestedComments = `<p>Start${'<!'.repeat(20_000)}${'--x-->'.repeat(20_000)}End</p>`;
    const startNested = performance.now();
    const mdNested = htmlToMarkdown(nestedComments, 'https://example.com/');
    const elapsedNested = performance.now() - startNested;
    expect(elapsedNested).toBeLessThan(500);
    expect(mdNested).not.toContain('<!--');
    expect(mdNested).toContain('Start');

    const repeatedOpeners = `<p>Before${'<!--'.repeat(15_000)}${'-->'.repeat(15_000)}After</p>`;
    const startOpeners = performance.now();
    const mdOpeners = htmlToMarkdown(repeatedOpeners, 'https://example.com/');
    const elapsedOpeners = performance.now() - startOpeners;
    expect(elapsedOpeners).toBeLessThan(500);
    expect(mdOpeners).not.toContain('<!--');
    expect(mdOpeners).toContain('Before');

    // Alternating comment inside CDATA deeper than pass limit (> 32 layers = > 16 passes) fails closed.
    let alternating = '<!--inner-->';
    for (let i = 0; i < 40; i += 1) {
      alternating = i % 2 === 0 ? `<![CD${alternating}ATA[y]]>` : `<!${alternating}--x-->`;
    }
    const mdAlt = htmlToMarkdown(`<p>Keep${alternating}Tail</p>`, 'https://example.com/');
    expect(mdAlt).not.toContain('<!--');
    expect(mdAlt).not.toContain('<![CDATA[');
    expect(mdAlt).not.toContain('Tail');
    expect(mdAlt).toContain('Keep');
  });

  it('caps oversized raw HTML before parsing without splitting a surrogate pair at CLIP_RAW_HTML_MAX', () => {
    const oversized = `<p>${'a'.repeat(CLIP_RAW_HTML_MAX - 4)}🚀${'z'.repeat(20_000)}</p>`;
    const md = htmlToMarkdown(oversized, 'https://example.com/');
    expect(md.length).toBeLessThanOrEqual(CLIP_BODY_MAX);
    expect(hasLoneSurrogate(md)).toBe(false);
    expect(md.endsWith('...')).toBe(true);
  });

  it('bounds decodeEntities quantifiers and handles many links with precompiled HREF_ATTR_RE', () => {
    const mdEntities = htmlToMarkdown(
      '<p>&#65; &#x42; &#x0000000043; &#000000068; &aaaaaaaaaaaaaaaaa; &amp;</p>',
      'https://example.com/',
    );
    expect(mdEntities).toBe('A B &#x0000000043; &#000000068; &aaaaaaaaaaaaaaaaa; &');

    const manyLinks = Array.from(
      { length: 400 },
      (_, i) =>
        i % 3 === 0
          ? `<a HREF="/p/${i}">L${i}</a>`
          : i % 3 === 1
            ? `<a href='/p/${i}'>L${i}</a>`
            : `<a href=/p/${i}>L${i}</a>`,
    ).join(' ');
    const mdLinks = htmlToMarkdown(`<p>${manyLinks}</p>`, 'https://example.com/');
    expect(mdLinks).toContain('[L0](https://example.com/p/0)');
    expect(mdLinks).toContain('[L1](https://example.com/p/1)');
    expect(mdLinks).toContain('[L2](https://example.com/p/2)');
    expect(mdLinks).toContain('[L399](https://example.com/p/399)');
  });
});

describe('page-capture defensive snapshot and activeTab guards (#10918)', () => {
  const validSnapshot: DomClipSnapshot = {
    url: 'https://example.com/article',
    title: 'Article',
    selectedHtml: '',
    selectedText: '',
    contentHtml: '<p>Hello</p>',
    textFallback: 'Hello',
  };

  it('rejects array snapshots and prototype-inherited properties in snapshotToClip', () => {
    const arraySnapshot = Object.assign([], validSnapshot) as unknown as DomClipSnapshot;
    expect(snapshotToClip(arraySnapshot)).toBeNull();

    const inheritedAll = Object.create(validSnapshot) as DomClipSnapshot;
    expect(snapshotToClip(inheritedAll)).toBeNull();

    const inheritedUrl = Object.assign(Object.create({ url: 'https://example.com/inherited' }), {
      title: 'Title',
      selectedHtml: '',
      selectedText: '',
      contentHtml: '<p>Hi</p>',
      textFallback: 'Hi',
    }) as DomClipSnapshot;
    expect(snapshotToClip(inheritedUrl)).toBeNull();

    expect(snapshotToClip({ ...validSnapshot })).toEqual({
      title: 'Article',
      body: 'Hello',
      sourceUrl: 'https://example.com/article',
    });
  });

  it('guards null/missing apis, sync throws, non-array tabs, and missing scripting in captureActiveTab', async () => {
    expect(await captureActiveTab(null as unknown as ActiveTabCaptureApis)).toEqual({ ok: false, reason: 'failed' });
    expect(await captureActiveTab(undefined as unknown as ActiveTabCaptureApis)).toEqual({ ok: false, reason: 'failed' });

    const querySpy = vi.fn(async () => [{ id: 1, url: 'https://example.com' }]);
    const execSpy = vi.fn(async () => [{ result: validSnapshot }]);
    const executeScript = execSpy as unknown as typeof chrome.scripting.executeScript;

    // Missing permissions object
    expect(
      await captureActiveTab({
        permissions: null as unknown as ActiveTabCaptureApis['permissions'],
        tabs: { query: querySpy },
        scripting: { executeScript },
        clicked: true,
      }),
    ).toEqual({ ok: false, reason: 'permission' });
    expect(querySpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Synchronous throw from permissions.contains
    expect(
      await captureActiveTab({
        permissions: {
          contains: () => {
            throw new Error('sync permissions error');
          },
        },
        tabs: { query: querySpy },
        scripting: { executeScript },
        clicked: true,
      }),
    ).toEqual({ ok: false, reason: 'permission' });
    expect(querySpy).not.toHaveBeenCalled();

    // Synchronous throw from tabs.query
    expect(
      await captureActiveTab({
        permissions: { contains: vi.fn(async () => true) },
        tabs: {
          query: () => {
            throw new Error('sync tabs error');
          },
        },
        scripting: { executeScript },
        clicked: true,
      }),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(execSpy).not.toHaveBeenCalled();

    // Non-array tabs return value and null tab entry
    for (const badTabs of [null, undefined, {}, 'not-an-array', [null]]) {
      expect(
        await captureActiveTab({
          permissions: { contains: vi.fn(async () => true) },
          tabs: { query: vi.fn(async () => badTabs as unknown as chrome.tabs.Tab[]) },
          scripting: { executeScript },
          clicked: true,
        }),
      ).toEqual({ ok: false, reason: 'failed' });
    }
    expect(execSpy).not.toHaveBeenCalled();

    // Missing scripting API fails cleanly without misclassifying as reopenNeeded
    expect(
      await captureActiveTab({
        permissions: { contains: vi.fn(async () => true) },
        tabs: { query: vi.fn(async () => [{ id: 3, url: 'https://example.com' }]) },
        scripting: null as unknown as ActiveTabCaptureApis['scripting'],
        clicked: true,
        activeTabJustGranted: true,
      }),
    ).toEqual({ ok: false, reason: 'failed' });

    // Array or inherited snapshot from executeScript fails closed
    const inheritedSnap = Object.create(validSnapshot);
    const arraySnap = Object.assign([], validSnapshot);
    for (const badSnap of [inheritedSnap, arraySnap]) {
      expect(
        await captureActiveTab({
          permissions: { contains: vi.fn(async () => true) },
          tabs: { query: vi.fn(async () => [{ id: 4, url: 'https://example.com' }]) },
          scripting: {
            executeScript: vi.fn(async () => [{ result: badSnap }]) as unknown as typeof chrome.scripting.executeScript,
          },
          clicked: true,
        }),
      ).toEqual({ ok: false, reason: 'failed' });
    }
  });

  it('falls back to pendingUrl when tab.url is whitespace-only', async () => {
    const contains = vi.fn(async () => true);
    const execSpy = vi.fn(async () => [{ result: validSnapshot }]);
    const executeScript = execSpy as unknown as typeof chrome.scripting.executeScript;

    // Whitespace-only tab.url + unsupported pendingUrl -> refused before executeScript
    const blocked = await captureActiveTab({
      permissions: { contains },
      tabs: { query: vi.fn(async () => [{ id: 5, url: '   \t ', pendingUrl: 'chrome://settings' } as chrome.tabs.Tab]) },
      scripting: { executeScript },
      clicked: true,
    });
    expect(blocked).toEqual({ ok: false, reason: 'unsupportedUrl' });
    expect(execSpy).not.toHaveBeenCalled();

    // Whitespace-only tab.url + valid https pendingUrl -> succeeds
    const allowed = await captureActiveTab({
      permissions: { contains },
      tabs: {
        query: vi.fn(async () => [{ id: 6, url: '   ', pendingUrl: 'https://example.com/article' } as chrome.tabs.Tab]),
      },
      scripting: { executeScript },
      clicked: true,
    });
    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(allowed).toEqual({
      ok: true,
      clip: {
        title: 'Article',
        body: 'Hello',
        sourceUrl: 'https://example.com/article',
      },
    });
  });

  it('keeps title/body UTF-16 clamping surrogate-pair-safe at exact boundaries', () => {
    const title = `${'a'.repeat(CLIP_TITLE_MAX - 1)}🚀`;
    const clipped = NOTES_CLIP_FEATURE.toInput({
      page: { url: 'https://example.com/t', title, selectedText: '' },
    });
    expect(String(clipped.title).length).toBeLessThanOrEqual(CLIP_TITLE_MAX);
    expect(hasLoneSurrogate(String(clipped.title))).toBe(false);
  });
});
