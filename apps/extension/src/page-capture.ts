// SPDX-License-Identifier: AGPL-3.0-only
// Page capture and 1-click Web Clipper (Notes v2 E4, #3560): nothing touches a page or runs content scripts in the
// background. Active tab DOM reading runs only inside an explicit popup click after the user turns Web Clipper on
// (optional permissions: activeTab, scripting). All extracted HTML is sanitized into bounded, safe Markdown.

export const NOTES_SCOPE = 'notes';
export const WEB_CLIPPER_PERMISSIONS = ['activeTab', 'scripting'] as const;
export const CLIP_TITLE_MAX = 200;
export const CLIP_BODY_MAX = 97_000;
export const CLIP_URL_MAX = 2048;
export const CLIP_TAG_MAX = 40;
export const CLIP_TAGS_MAX = 20;
export const CLIP_RAW_HTML_MAX = 300_000;

export interface PageCapture {
  // What the click read: nothing else leaves the page.
  page: { url: string; title: string; selectedText: string };
}

export interface PageCaptureFeature {
  id: string;
  // The extension scope and the kernel command this feature's captures go to: exactly one.
  scope: string;
  command: string;
  // Builds the command's input from the captured page. The result is untrusted text (tainted) on the server.
  toInput(capture: PageCapture): Record<string, unknown>;
}

// A feature may only act on a click: the caller passes the evidence of one, and nothing is read without it.
export function capturePage(feature: PageCaptureFeature, clicked: boolean, read: () => PageCapture['page']): { command: string; input: Record<string, unknown> } | null {
  if (!clicked) return null;
  return { command: feature.command, input: feature.toInput({ page: read() }) };
}

const WHITESPACE_RUN_RE = /[\s\u0085]+/g;
// Strip Unicode format controls (ZWSP/ZWNJ/ZWJ/BOM/bidi), line/paragraph separators, and the full Unicode Tags block.
const UNSAFE_FORMAT_AND_SEPARATORS_RE = /[\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/gu;
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/gu;
const UNSAFE_CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/u;
const UNSAFE_CODE_POINT_RE = /^[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]$/u;

function isUnsafeDecodedCodePoint(code: number): boolean {
  if (code === 0x09 || code === 0x0a || code === 0x0d) return false;
  if (code >= 0x20 && code <= 0x7e) return false;
  if (code < 0 || code > 0x10ffff) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code === 0x2028 || code === 0x2029) return true;
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  return UNSAFE_CODE_POINT_RE.test(String.fromCodePoint(code));
}

function stripLoneSurrogates(value: string): string {
  let out = '';
  let last = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(last, i);
      last = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(last, i);
      last = i + 1;
    }
  }
  if (last === 0) return value;
  return out + value.slice(last);
}

/** Truncates `value` to at most `maxUnits` UTF-16 code units without splitting a surrogate pair. */
function clampUtf16Units(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function clampBodyWithEllipsis(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (maxUnits < 3) return clampUtf16Units(value, maxUnits);
  if (value.length <= maxUnits) return value;
  return `${clampUtf16Units(value, maxUnits - 3).trimEnd()}...`;
}

/**
 * Strips lone surrogates, Unicode format/tag controls, line/paragraph separators, and C0/C1 controls while collapsing
 * inline whitespace.
 */
function sanitizeInlineText(value: string): string {
  return stripLoneSurrogates(value)
    .replace(UNSAFE_FORMAT_AND_SEPARATORS_RE, '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .replace(UNSAFE_TEXT_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips lone surrogates, unsafe C0/C1 controls (preserving tab/LF/CR), Unicode format/tag controls, and
 * line/paragraph separators.
 */
function sanitizeMultilineText(value: string): string {
  return stripLoneSurrogates(value).replace(UNSAFE_TEXT_RE, (ch) =>
    ch === '\t' || ch === '\n' || ch === '\r' ? ch : '',
  );
}

function hasControlChar(value: string): boolean {
  if (UNSAFE_CONTROL_OR_FORMAT_RE.test(value)) return true;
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

/** Validates an http/https tab or link URL, rejecting browser internal, file, data, and javascript URLs. */
export function validateClipUrl(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > CLIP_URL_MAX) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const normalized = parsed.toString();
  if (normalized.length > CLIP_URL_MAX) return null;
  return normalized;
}

/** Parses comma-separated tags from user input into NFC-normalized lowercase deduplicated tags within server UTF-16 limits. */
export function parseTagsInput(raw: string): string[] {
  if (typeof raw !== 'string') return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = sanitizeInlineText(part).normalize('NFC').replace(/^#+/, '').trim().toLowerCase().normalize('NFC');
    if (!clean || clean.length > CLIP_TAG_MAX || seen.has(clean)) continue;
    seen.add(clean);
    tags.push(clean);
    if (tags.length >= CLIP_TAGS_MAX) break;
  }
  return tags;
}

export const NOTES_CLIP_FEATURE: PageCaptureFeature = {
  id: 'notes',
  scope: NOTES_SCOPE,
  command: 'notes.note.clip',
  toInput: ({ page }) => {
    const sourceUrl = validateClipUrl(page.url);
    const rawTitle = typeof page.title === 'string' ? page.title : '';
    const rawBody = typeof page.selectedText === 'string' ? page.selectedText : '';
    return {
      title:
        clampUtf16Units(sanitizeInlineText(rawTitle), CLIP_TITLE_MAX) ||
        (sourceUrl ? clampUtf16Units(sourceUrl, CLIP_TITLE_MAX) : 'Untitled page'),
      body: clampUtf16Units(sanitizeMultilineText(rawBody).replace(/\r\n?/g, '\n').trim(), CLIP_BODY_MAX),
      ...(sourceUrl ? { sourceUrl } : {}),
    };
  },
};

export interface DomClipSnapshot {
  url: string;
  title: string;
  selectedHtml: string;
  selectedText: string;
  contentHtml: string;
  textFallback: string;
}

export interface ClippedPagePayload {
  title: string;
  body: string;
  sourceUrl: string;
}

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'object',
  'embed',
  'svg',
  'canvas',
  'nav',
  'aside',
  'footer',
  'header',
  'form',
  'input',
  'textarea',
  'select',
  'button',
]);

const VOID_SKIP_TAGS = new Set(['input', 'embed']);
const RAW_TEXT_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'iframe']);

const HEADING_LEVEL: ReadonlyMap<string, number> = new Map([
  ['h1', 1],
  ['h2', 2],
  ['h3', 3],
  ['h4', 4],
  ['h5', 5],
  ['h6', 6],
]);
const BLOCK_BREAK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'figure', 'figcaption', 'table', 'tr', 'dt', 'dd']);

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['ndash', '-'],
  ['mdash', '-'],
  ['hellip', '...'],
]);

const ENTITY_RE = /&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,16});/gi;
const HREF_ATTR_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const TAG_PATTERN_RE = /<\/?([a-z][a-z0-9:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/gi;
const MAX_STRIP_DELIMITED_ITERATIONS = 10_000;
const MAX_STRIP_DELIMITED_PASSES = 16;

function decodeNumericEntity(raw: string, radix: 10 | 16, full: string): string {
  const code = Number.parseInt(raw, radix);
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return full;
  if (isUnsafeDecodedCodePoint(code)) return '';
  return String.fromCodePoint(code);
}

function decodeEntities(text: string): string {
  return text.replace(ENTITY_RE, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith('#x')) return decodeNumericEntity(lower.slice(2), 16, full);
    if (lower.startsWith('#')) return decodeNumericEntity(lower.slice(1), 10, full);
    return NAMED_ENTITIES.get(lower) ?? full;
  });
}

function readHrefAttr(attrs: string): string | null {
  const match = HREF_ATTR_RE.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
  return raw === null ? null : decodeEntities(raw);
}

function resolveSafeHref(rawHref: string | null, baseUrl: string | null): string | null {
  if (!rawHref) return null;
  if (hasControlChar(rawHref)) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (baseUrl) {
    try {
      return validateClipUrl(new URL(trimmed, baseUrl).toString());
    } catch {
      return null;
    }
  }
  return validateClipUrl(trimmed);
}

function escapeLinkLabel(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

function escapeLinkHref(url: string): string {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

interface TextSlice {
  text: string;
  end: number;
}

function readTail(chunks: readonly TextSlice[], count: number): string {
  if (count <= 0 || chunks.length === 0) return '';
  let remaining = count;
  const parts: string[] = [];
  for (let i = chunks.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const slice = chunks[i]!;
    if (slice.end <= remaining) {
      parts.push(slice.text.slice(0, slice.end));
      remaining -= slice.end;
    } else {
      parts.push(slice.text.slice(slice.end - remaining, slice.end));
      remaining = 0;
    }
  }
  parts.reverse();
  return parts.join('');
}

function dropTail(chunks: TextSlice[], count: number): void {
  let remaining = count;
  while (remaining > 0 && chunks.length > 0) {
    const top = chunks[chunks.length - 1]!;
    if (top.end <= remaining) {
      chunks.pop();
      remaining -= top.end;
    } else {
      top.end -= remaining;
      remaining = 0;
    }
  }
}

function joinSlices(chunks: readonly TextSlice[]): string {
  if (chunks.length === 0) return '';
  let out = '';
  for (let i = 0; i < chunks.length; i += 1) {
    const slice = chunks[i]!;
    out += slice.end === slice.text.length ? slice.text : slice.text.slice(0, slice.end);
  }
  return out;
}

function stripDelimited(input: string, open: string, close: string): string {
  const openLen = open.length;
  const closeLen = close.length;
  const overlap = openLen - 1;
  const chunks: TextSlice[] = [];
  let pos = 0;
  let iterations = 0;

  while (pos < input.length) {
    const start = input.indexOf(open, pos);
    if (start === -1) {
      const tail = input.slice(pos);
      if (tail.length > 0) chunks.push({ text: tail, end: tail.length });
      break;
    }
    if (start > pos) {
      const kept = input.slice(pos, start);
      chunks.push({ text: kept, end: kept.length });
    }
    iterations += 1;
    if (iterations > MAX_STRIP_DELIMITED_ITERATIONS) {
      break;
    }
    let end = input.indexOf(close, start + openLen);
    if (end === -1) {
      break;
    }
    pos = end + closeLen;

    while (overlap > 0 && pos < input.length) {
      const tail = readTail(chunks, overlap);
      if (tail.length === 0) break;
      const head = input.slice(pos, pos + overlap);
      const junctionIdx = (tail + head).indexOf(open);
      if (junctionIdx === -1) break;
      const fromLeft = tail.length - junctionIdx;
      dropTail(chunks, fromLeft);
      iterations += 1;
      if (iterations > MAX_STRIP_DELIMITED_ITERATIONS) {
        return joinSlices(chunks);
      }
      const fromRight = openLen - fromLeft;
      end = input.indexOf(close, pos + fromRight);
      if (end === -1) {
        return joinSlices(chunks);
      }
      pos = end + closeLen;
    }
  }
  return joinSlices(chunks);
}

/** Converts untrusted HTML into bounded, readable Markdown with only http/https links retained. */
export function htmlToMarkdown(html: string, baseUrl: string | null = null): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let cleaned = stripLoneSurrogates(clampUtf16Units(html, CLIP_RAW_HTML_MAX));
  let prev = '';
  for (let pass = 0; pass < MAX_STRIP_DELIMITED_PASSES && cleaned !== prev; pass += 1) {
    prev = cleaned;
    cleaned = stripDelimited(stripDelimited(cleaned, '<!--', '-->'), '<![CDATA[', ']]>');
  }
  const strayComment = cleaned.indexOf('<!--');
  const strayCdata = cleaned.indexOf('<![CDATA[');
  if (strayComment !== -1 || strayCdata !== -1) {
    const cutAt =
      strayComment === -1 ? strayCdata : strayCdata === -1 ? strayComment : Math.min(strayComment, strayCdata);
    cleaned = cleaned.slice(0, cutAt);
  }
  const parts: string[] = [];
  const skipStack: string[] = [];
  const listStack: Array<{ kind: 'ul' | 'ol'; index: number }> = [];
  const linkStack: Array<{ href: string | null; buf: string[]; lastChar: string }> = [];
  let inPre = false;
  let codeDepth = 0;
  let boldDepth = 0;
  let italicDepth = 0;
  let pendingCloseBold = false;
  let pendingCloseItalic = false;
  let inBlockquote = false;
  let lastIndex = 0;
  let lastChar = '';
  let trailingNewlines = 0;

  const emitOut = (text: string) => {
    if (text === '') return;
    parts.push(text);
    lastChar = text[text.length - 1]!;
    let nl = 0;
    for (let i = text.length - 1; i >= 0 && text[i] === '\n'; i -= 1) nl += 1;
    trailingNewlines = nl === text.length ? trailingNewlines + nl : nl;
  };

  const pushText = (text: string) => {
    if (text === '') return;
    if (linkStack.length > 0) {
      const top = linkStack[linkStack.length - 1]!;
      top.buf.push(text);
      top.lastChar = text[text.length - 1]!;
    } else {
      emitOut(text);
    }
  };

  const ensureLineBreak = (count: number) => {
    if (linkStack.length > 0) {
      const top = linkStack[linkStack.length - 1]!;
      if (top.lastChar !== '' && top.lastChar !== ' ') {
        top.buf.push(' ');
        top.lastChar = ' ';
      }
      return;
    }
    if (lastChar === '') return;
    if (trailingNewlines < count) emitOut('\n'.repeat(count - trailingNewlines));
  };

  for (const match of cleaned.matchAll(TAG_PATTERN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex && skipStack.length === 0) {
      const rawText = sanitizeMultilineText(decodeEntities(cleaned.slice(lastIndex, idx)));
      if (inPre) {
        pushText(rawText.replace(/\r\n?/g, '\n'));
      } else {
        const collapsed = rawText.replace(/\s+/g, ' ');
        if (collapsed !== '') {
          const prevLastChar = linkStack.length > 0 ? linkStack[linkStack.length - 1]!.lastChar : lastChar;
          const atStart = prevLastChar === '' || prevLastChar === '\n' || prevLastChar === ' ';
          pushText(atStart ? collapsed.replace(/^ /, '') : collapsed);
        }
      }
    }
    lastIndex = idx + match[0].length;

    const fullTag = match[0];
    const closing = fullTag.startsWith('</');
    const tag = match[1]!.toLowerCase();
    const attrs = match[2] ?? '';
    const selfClosing = match[3] === '/';

    if (skipStack.length > 0) {
      const top = skipStack[skipStack.length - 1]!;
      if (RAW_TEXT_SKIP_TAGS.has(top)) {
        if (closing && tag === top) skipStack.pop();
        continue;
      }
      if (!closing) {
        if (!selfClosing && SKIP_TAGS.has(tag) && !VOID_SKIP_TAGS.has(tag)) {
          skipStack.push(tag);
        }
      } else {
        const matchIndex = skipStack.lastIndexOf(tag);
        if (matchIndex !== -1) {
          skipStack.length = matchIndex;
        }
      }
      continue;
    }

    if (!closing && SKIP_TAGS.has(tag)) {
      if (!selfClosing && !VOID_SKIP_TAGS.has(tag)) skipStack.push(tag);
      continue;
    }

    if (tag === 'br') {
      ensureLineBreak(1);
      continue;
    }
    if (tag === 'hr') {
      ensureLineBreak(2);
      pushText('---');
      ensureLineBreak(2);
      continue;
    }

    const heading = HEADING_LEVEL.get(tag);
    if (heading !== undefined) {
      if (!closing) {
        ensureLineBreak(2);
        pushText(`${'#'.repeat(heading)} `);
      } else {
        ensureLineBreak(2);
      }
      continue;
    }

    if (tag === 'pre') {
      if (!closing) {
        if (!selfClosing && !inPre && linkStack.length === 0) {
          if (codeDepth > 0) {
            pushText('`');
            codeDepth = 0;
            if (pendingCloseItalic) {
              pushText('*');
              pendingCloseItalic = false;
            }
            if (pendingCloseBold) {
              pushText('**');
              pendingCloseBold = false;
            }
          }
          ensureLineBreak(2);
          pushText('```\n');
          inPre = true;
        }
      } else if (inPre) {
        ensureLineBreak(1);
        pushText('```');
        ensureLineBreak(2);
        inPre = false;
      }
      continue;
    }

    if (tag === 'code' && !inPre) {
      if (!closing) {
        if (!selfClosing) {
          if (codeDepth === 0) pushText('`');
          codeDepth += 1;
        }
      } else if (codeDepth > 0) {
        codeDepth -= 1;
        if (codeDepth === 0) {
          pushText('`');
          if (pendingCloseItalic) {
            pushText('*');
            pendingCloseItalic = false;
          }
          if (pendingCloseBold) {
            pushText('**');
            pendingCloseBold = false;
          }
        }
      }
      continue;
    }

    if (tag === 'strong' || tag === 'b') {
      if (!inPre) {
        if (!closing) {
          if (!selfClosing && codeDepth === 0) {
            if (boldDepth === 0) pushText('**');
            boldDepth += 1;
          }
        } else if (boldDepth > 0) {
          boldDepth -= 1;
          if (boldDepth === 0) {
            if (codeDepth > 0) pendingCloseBold = true;
            else pushText('**');
          }
        }
      }
      continue;
    }
    if (tag === 'em' || tag === 'i') {
      if (!inPre) {
        if (!closing) {
          if (!selfClosing && codeDepth === 0) {
            if (italicDepth === 0) pushText('*');
            italicDepth += 1;
          }
        } else if (italicDepth > 0) {
          italicDepth -= 1;
          if (italicDepth === 0) {
            if (codeDepth > 0) pendingCloseItalic = true;
            else pushText('*');
          }
        }
      }
      continue;
    }

    if (tag === 'blockquote') {
      if (!closing) {
        ensureLineBreak(2);
        pushText('> ');
        inBlockquote = true;
      } else {
        inBlockquote = false;
        ensureLineBreak(2);
      }
      continue;
    }

    if (tag === 'ul' || tag === 'ol') {
      if (!closing) {
        ensureLineBreak(listStack.length === 0 ? 2 : 1);
        listStack.push({ kind: tag, index: 0 });
      } else {
        if (listStack.length > 0 && listStack[listStack.length - 1]!.kind === tag) listStack.pop();
        ensureLineBreak(listStack.length === 0 ? 2 : 1);
      }
      continue;
    }

    if (tag === 'li') {
      if (!closing) {
        ensureLineBreak(1);
        const top = listStack[listStack.length - 1];
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        if (top && top.kind === 'ol') {
          top.index += 1;
          pushText(`${indent}${top.index}. `);
        } else {
          pushText(`${indent}- `);
        }
      } else {
        ensureLineBreak(1);
      }
      continue;
    }

    if (tag === 'a') {
      if (!closing && !selfClosing) {
        const href = resolveSafeHref(readHrefAttr(attrs), baseUrl);
        linkStack.push({ href, buf: [], lastChar: '' });
      } else if (closing && linkStack.length > 0) {
        const popped = linkStack.pop()!;
        const label = popped.buf.join('').replace(/\s+/g, ' ').trim();
        if (label) {
          pushText(popped.href ? `[${escapeLinkLabel(label)}](${escapeLinkHref(popped.href)})` : label);
        }
      }
      continue;
    }

    if (tag === 'td' || tag === 'th') {
      if (closing) {
        const prevChar = linkStack.length > 0 ? linkStack[linkStack.length - 1]!.lastChar : lastChar;
        if (prevChar !== '' && prevChar !== ' ' && prevChar !== '\n') pushText(' ');
      }
      continue;
    }

    if (tag === 'tr') {
      ensureLineBreak(1);
      continue;
    }

    if (BLOCK_BREAK_TAGS.has(tag)) {
      ensureLineBreak(closing ? 2 : 1);
      if (!closing && inBlockquote) pushText('> ');
    }
  }

  if (lastIndex < cleaned.length && skipStack.length === 0) {
    const rawTail = sanitizeMultilineText(decodeEntities(cleaned.slice(lastIndex)));
    if (inPre) {
      const normalizedTail = rawTail.replace(/\r\n?/g, '\n');
      if (normalizedTail !== '') pushText(normalizedTail);
    } else {
      const collapsed = rawTail.replace(/\s+/g, ' ');
      if (collapsed.trim()) {
        const prevLastChar = linkStack.length > 0 ? linkStack[linkStack.length - 1]!.lastChar : lastChar;
        const atStart = prevLastChar === '' || prevLastChar === '\n' || prevLastChar === ' ';
        pushText(atStart ? collapsed.replace(/^ /, '') : collapsed);
      }
    }
  }
  if (codeDepth > 0) {
    pushText('`');
    codeDepth = 0;
  }
  if (italicDepth > 0 || pendingCloseItalic) {
    pushText('*');
    italicDepth = 0;
    pendingCloseItalic = false;
  }
  if (boldDepth > 0 || pendingCloseBold) {
    pushText('**');
    boldDepth = 0;
    pendingCloseBold = false;
  }
  while (linkStack.length > 0) {
    const popped = linkStack.pop()!;
    const label = popped.buf.join('').replace(/\s+/g, ' ').trim();
    if (label) pushText(popped.href ? `[${escapeLinkLabel(label)}](${escapeLinkHref(popped.href)})` : label);
  }
  if (inPre) {
    ensureLineBreak(1);
    pushText('```');
    inPre = false;
  }

  const normalized = parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return clampBodyWithEllipsis(normalized, CLIP_BODY_MAX);
}

/**
 * Self-contained DOM reader injected via `chrome.scripting.executeScript` ONLY when the user clicks Clip.
 * Never imports outer symbols (serialized with `func.toString()`), never modifies the live DOM, and strips all form
 * inputs, scripts, styles, navigation, and hidden nodes.
 */
export function snapshotDomPage(): DomClipSnapshot {
  const MAX_HTML = 300_000;
  const MAX_TEXT = 120_000;
  const HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]';
  const NOISE_SELECTOR =
    `script, style, noscript, template, iframe, object, embed, svg, canvas, nav, aside, footer, header, form, input, textarea, select, button, [role="navigation"], [role="banner"], [role="contentinfo"], ${HIDDEN_SELECTOR}`;
  const SELECTION_NOISE =
    `script, style, noscript, template, iframe, object, embed, svg, canvas, input, textarea, select, ${HIDDEN_SELECTOR}`;

  const safeSlice = (text: string, max: number): string => {
    if (text.length <= max) return text;
    const code = text.charCodeAt(max - 1);
    return code >= 0xd800 && code <= 0xdbff ? text.slice(0, max - 1) : text.slice(0, max);
  };

  const resolveElement = (node: Node | null | undefined): Element | null => {
    if (!node) return null;
    if (typeof Element !== 'undefined' && node instanceof Element) return node;
    if (typeof (node as { closest?: unknown }).closest === 'function') return node as unknown as Element;
    return node.parentElement ?? null;
  };

  const inFormControl = (el: Element | null): boolean => Boolean(el?.closest?.('input, textarea, select'));

  const sanitizeClone = (node: Node, selector: string): { html: string; text: string } => {
    const box = document.createElement('div');
    box.append(node.cloneNode(true));
    for (const el of box.querySelectorAll(selector)) el.remove();
    return {
      html: safeSlice(box.innerHTML, MAX_HTML),
      text: safeSlice((box.textContent ?? '').replace(/\s+/g, ' ').trim(), MAX_TEXT),
    };
  };

  let selectedHtml = '';
  let selectedText = '';
  const sel = window.getSelection();
  const activeTag = document.activeElement?.tagName?.toUpperCase();
  const inFormField = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
  if (sel && !sel.isCollapsed && !inFormField) {
    const anchorEl = resolveElement(sel.anchorNode);
    const focusEl = resolveElement(sel.focusNode);
    if (!inFormControl(anchorEl) && !inFormControl(focusEl)) {
      const wrap = document.createElement('div');
      let touchesFormControl = false;
      for (let i = 0; i < sel.rangeCount; i += 1) {
        const range = sel.getRangeAt(i);
        if (
          inFormControl(resolveElement(range.startContainer)) ||
          inFormControl(resolveElement(range.endContainer))
        ) {
          touchesFormControl = true;
          break;
        }
        wrap.append(range.cloneContents());
      }
      if (!touchesFormControl) {
        for (const el of wrap.querySelectorAll(SELECTION_NOISE)) el.remove();
        const sanitizedSelectionText = (wrap.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (sanitizedSelectionText) {
          selectedText = safeSlice(sanitizedSelectionText, MAX_TEXT);
          selectedHtml = safeSlice(wrap.innerHTML, MAX_HTML);
        }
      }
    }
  }

  let best: Element | null = null;
  let bestLen = 0;
  for (const el of document.querySelectorAll('article, [role="main"], main')) {
    if (el.closest(HIDDEN_SELECTOR)) continue;
    const len = (el.textContent ?? '').trim().length;
    if (len >= 120 && len > bestLen) {
      best = el;
      bestLen = len;
    }
  }
  const sourceEl = best ?? document.body ?? document.documentElement;
  const sanitized = sourceEl ? sanitizeClone(sourceEl, NOISE_SELECTOR) : { html: '', text: '' };

  return {
    url: window.location.href,
    title: document.title ?? '',
    selectedHtml,
    selectedText,
    contentHtml: sanitized.html,
    textFallback: sanitized.text,
  };
}

function hasOwnString(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && typeof record[key] === 'string';
}

function isValidDomClipSnapshot(value: unknown): value is DomClipSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    hasOwnString(candidate, 'url') &&
    hasOwnString(candidate, 'title') &&
    hasOwnString(candidate, 'selectedHtml') &&
    hasOwnString(candidate, 'selectedText') &&
    hasOwnString(candidate, 'contentHtml') &&
    hasOwnString(candidate, 'textFallback')
  );
}

/** Converts a DOM capture snapshot into bounded title + Markdown + validated sourceUrl payload. */
export function snapshotToClip(snapshot: DomClipSnapshot): ClippedPagePayload | null {
  if (!isValidDomClipSnapshot(snapshot)) return null;
  const sourceUrl = validateClipUrl(snapshot.url);
  if (!sourceUrl) return null;
  const cleanTitle = clampUtf16Units(sanitizeInlineText(snapshot.title), CLIP_TITLE_MAX);
  const title = cleanTitle || clampUtf16Units(sanitizeInlineText(new URL(sourceUrl).hostname), CLIP_TITLE_MAX);

  const hasSelection = sanitizeInlineText(snapshot.selectedText).length > 0;
  const rawHtml = hasSelection ? snapshot.selectedHtml : snapshot.contentHtml;
  let body = htmlToMarkdown(rawHtml, sourceUrl);
  if (body === '') {
    const fallback = sanitizeMultilineText(hasSelection ? snapshot.selectedText : snapshot.textFallback)
      .replace(/\r\n?/g, '\n')
      .trim();
    body = clampBodyWithEllipsis(fallback, CLIP_BODY_MAX);
  }
  return { title, body, sourceUrl };
}

export type ActiveTabCaptureResult =
  | { ok: true; clip: ClippedPagePayload }
  | { ok: false; reason: 'notClicked' | 'permission' | 'reopenNeeded' | 'unsupportedUrl' | 'failed' };

export interface ActiveTabCaptureApis {
  permissions: Pick<typeof chrome.permissions, 'contains'>;
  tabs: Pick<typeof chrome.tabs, 'query'>;
  scripting: Pick<typeof chrome.scripting, 'executeScript'>;
  clicked: boolean;
  // True when `activeTab` was just granted inside the currently open popup before a toolbar click activated it.
  activeTabJustGranted?: boolean;
}

/**
 * Captures the active browser tab on explicit click only, verifying opt-in permissions (`activeTab`, `scripting`) and
 * `http`/`https` URL safety before calling `chrome.scripting.executeScript`.
 */
export async function captureActiveTab(apis: ActiveTabCaptureApis): Promise<ActiveTabCaptureResult> {
  if (!apis || typeof apis !== 'object') return { ok: false, reason: 'failed' };
  if (!apis.clicked) return { ok: false, reason: 'notClicked' };
  let granted = false;
  try {
    if (typeof apis.permissions?.contains === 'function') {
      granted = (await apis.permissions.contains({ permissions: [...WEB_CLIPPER_PERMISSIONS] })) === true;
    }
  } catch {
    granted = false;
  }
  if (!granted) return { ok: false, reason: 'permission' };
  if (typeof apis.tabs?.query !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  let tabs: unknown;
  try {
    tabs = await apis.tabs.query({ active: true, currentWindow: true });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  const tab = Array.isArray(tabs) ? (tabs[0] as chrome.tabs.Tab | undefined) : undefined;
  if (!tab || typeof tab !== 'object' || typeof tab.id !== 'number' || !Number.isInteger(tab.id) || tab.id < 0) {
    return { ok: false, reason: 'failed' };
  }
  const pendingUrl = (tab as chrome.tabs.Tab & { pendingUrl?: unknown }).pendingUrl;
  const tabUrl =
    typeof tab.url === 'string' && tab.url.trim().length > 0
      ? tab.url
      : typeof pendingUrl === 'string' && pendingUrl.trim().length > 0
        ? pendingUrl
        : null;
  if (tabUrl !== null && !validateClipUrl(tabUrl)) {
    return { ok: false, reason: 'unsupportedUrl' };
  }
  if (typeof apis.scripting?.executeScript !== 'function') {
    return { ok: false, reason: 'failed' };
  }
  let results: Array<chrome.scripting.InjectionResult<DomClipSnapshot>>;
  try {
    results = await apis.scripting.executeScript({ target: { tabId: tab.id }, func: snapshotDomPage });
  } catch {
    return { ok: false, reason: apis.activeTabJustGranted ? 'reopenNeeded' : 'failed' };
  }
  const snapshot: unknown = Array.isArray(results) ? results[0]?.result : undefined;
  if (!isValidDomClipSnapshot(snapshot)) return { ok: false, reason: 'failed' };
  const clip = snapshotToClip(snapshot);
  return clip ? { ok: true, clip } : { ok: false, reason: 'unsupportedUrl' };
}
