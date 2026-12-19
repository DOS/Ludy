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
const UNSAFE_TEXT_RE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function isBidiControlCodePoint(code: number): boolean {
  return (
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x200e ||
    code === 0x200f ||
    code === 0x061c
  );
}

function isUnsafeDecodedCodePoint(code: number): boolean {
  if (code === 0) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
  if (code >= 0x7f && code <= 0x9f) return true;
  return isBidiControlCodePoint(code);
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

function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** Truncates `value` to at most `max` Unicode code points in linear time without splitting surrogate pairs. */
function clampCodePoints(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  if (value.length <= max) return value;
  let count = 0;
  let i = 0;
  while (i < value.length && count < max) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  return i >= value.length ? value : value.slice(0, i);
}

function clampBodyWithEllipsis(value: string, max: number): string {
  if (max <= 0 || value.length === 0) return '';
  if (max < 3) return clampCodePoints(value, max);
  if (value.length <= max) return value;
  const limit = max - 3;
  let count = 0;
  let i = 0;
  let prefixEnd = 0;
  while (i < value.length && count <= max) {
    if (count === limit) prefixEnd = i;
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  if (count <= max) return value;
  return `${value.slice(0, prefixEnd).trimEnd()}...`;
}

/** Strips control characters, bidi override/isolate controls, and lone surrogates while collapsing inline whitespace. */
function sanitizeInlineText(value: string): string {
  return stripLoneSurrogates(
    value.replace(WHITESPACE_RUN_RE, ' ').replace(UNSAFE_TEXT_RE, '').replace(/\s+/g, ' ').trim(),
  );
}

/** Strips unsafe C0/C1 controls (preserving tab/LF/CR), bidi override/isolate controls, and lone surrogates. */
function sanitizeMultilineText(value: string): string {
  return stripLoneSurrogates(
    value.replace(UNSAFE_TEXT_RE, (ch) => (ch === '\t' || ch === '\n' || ch === '\r' ? ch : '')),
  );
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || isBidiControlCodePoint(code)) return true;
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
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > CLIP_URL_MAX) return null;
  if (hasControlChar(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.toString();
}

/** Parses comma-separated tags from user input into lowercase deduplicated tags within server limits. */
export function parseTagsInput(raw: string): string[] {
  if (typeof raw !== 'string') return [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const clean = sanitizeInlineText(part).replace(/^#+/, '').trim().toLowerCase();
    if (!clean || countCodePoints(clean) > CLIP_TAG_MAX || seen.has(clean)) continue;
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
        clampCodePoints(sanitizeInlineText(rawTitle), CLIP_TITLE_MAX) ||
        (sourceUrl ? clampCodePoints(sourceUrl, CLIP_TITLE_MAX) : 'Untitled page'),
      body: clampCodePoints(sanitizeMultilineText(rawBody).replace(/\r\n?/g, '\n').trim(), CLIP_BODY_MAX),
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
const RAW_TEXT_SKIP_TAGS = new Set(['script', 'style', 'noscript']);

const HEADING_LEVEL: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };
const BLOCK_BREAK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'figure', 'figcaption', 'table', 'tr', 'dt', 'dd']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: '...',
};

function decodeNumericEntity(raw: string, radix: 10 | 16, full: string): string {
  const code = Number.parseInt(raw, radix);
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return full;
  if (isUnsafeDecodedCodePoint(code)) return '';
  return String.fromCodePoint(code);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, body: string) => {
    const lower = body.toLowerCase();
    if (lower.startsWith('#x')) return decodeNumericEntity(lower.slice(2), 16, full);
    if (lower.startsWith('#')) return decodeNumericEntity(lower.slice(1), 10, full);
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower]! : full;
  });
}

function readAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\\`]+))`, 'i');
  const match = re.exec(attrs);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
  return raw === null ? null : decodeEntities(raw).trim();
}

function resolveSafeHref(rawHref: string | null, baseUrl: string | null): string | null {
  if (!rawHref) return null;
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

function stripDelimited(input: string, open: string, close: string): string {
  let out = input;
  let searchFrom = 0;
  let start = out.indexOf(open, searchFrom);
  while (start !== -1) {
    const end = out.indexOf(close, start + open.length);
    if (end === -1) {
      out = out.slice(0, start);
      break;
    }
    out = out.slice(0, start) + out.slice(end + close.length);
    searchFrom = Math.max(0, start - (open.length - 1));
    start = out.indexOf(open, searchFrom);
  }
  return out;
}

/** Converts untrusted HTML into bounded, readable Markdown with only http/https links retained. */
export function htmlToMarkdown(html: string, baseUrl: string | null = null): string {
  if (typeof html !== 'string' || html.trim() === '') return '';
  let cleaned = html;
  let prev: string;
  do {
    prev = cleaned;
    cleaned = stripDelimited(stripDelimited(cleaned, '<!--', '-->'), '<![CDATA[', ']]>');
  } while (cleaned !== prev);
  const parts: string[] = [];
  const skipStack: string[] = [];
  const listStack: Array<{ kind: 'ul' | 'ol'; index: number }> = [];
  const linkStack: Array<{ href: string | null; buf: string[]; lastChar: string }> = [];
  let inPre = false;
  let codeDepth = 0;
  let boldDepth = 0;
  let italicDepth = 0;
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

  const tagPattern = /<\/?([a-z][a-z0-9:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/gi;
  for (const match of cleaned.matchAll(tagPattern)) {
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

    const heading = HEADING_LEVEL[tag];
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
        if (!selfClosing && !inPre) {
          if (codeDepth > 0) {
            pushText('`');
            codeDepth = 0;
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
        if (codeDepth === 0) pushText('`');
      }
      continue;
    }

    if (tag === 'strong' || tag === 'b') {
      if (!inPre && codeDepth === 0) {
        if (!closing) {
          if (!selfClosing) {
            if (boldDepth === 0) pushText('**');
            boldDepth += 1;
          }
        } else if (boldDepth > 0) {
          boldDepth -= 1;
          if (boldDepth === 0) pushText('**');
        }
      }
      continue;
    }
    if (tag === 'em' || tag === 'i') {
      if (!inPre && codeDepth === 0) {
        if (!closing) {
          if (!selfClosing) {
            if (italicDepth === 0) pushText('*');
            italicDepth += 1;
          }
        } else if (italicDepth > 0) {
          italicDepth -= 1;
          if (italicDepth === 0) pushText('*');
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
        const href = resolveSafeHref(readAttr(attrs, 'href'), baseUrl);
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
  if (italicDepth > 0) {
    pushText('*');
    italicDepth = 0;
  }
  if (boldDepth > 0) {
    pushText('**');
    boldDepth = 0;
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

function isValidDomClipSnapshot(value: unknown): value is DomClipSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.url === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.selectedHtml === 'string' &&
    typeof candidate.selectedText === 'string' &&
    typeof candidate.contentHtml === 'string' &&
    typeof candidate.textFallback === 'string'
  );
}

/** Converts a DOM capture snapshot into bounded title + Markdown + validated sourceUrl payload. */
export function snapshotToClip(snapshot: DomClipSnapshot): ClippedPagePayload | null {
  if (!isValidDomClipSnapshot(snapshot)) return null;
  const sourceUrl = validateClipUrl(snapshot.url);
  if (!sourceUrl) return null;
  const cleanTitle = clampCodePoints(sanitizeInlineText(snapshot.title), CLIP_TITLE_MAX);
  const title = cleanTitle || clampCodePoints(sanitizeInlineText(new URL(sourceUrl).hostname), CLIP_TITLE_MAX);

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
  if (!apis.clicked) return { ok: false, reason: 'notClicked' };
  const granted = await apis.permissions.contains({ permissions: [...WEB_CLIPPER_PERMISSIONS] }).catch(() => false);
  if (!granted) return { ok: false, reason: 'permission' };
  const tabs = await apis.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const tab = tabs[0];
  if (typeof tab?.id !== 'number' || !Number.isInteger(tab.id) || tab.id < 0) {
    return { ok: false, reason: 'failed' };
  }
  const pendingUrl = (tab as chrome.tabs.Tab & { pendingUrl?: unknown }).pendingUrl;
  const tabUrl =
    typeof tab.url === 'string' && tab.url.length > 0
      ? tab.url
      : typeof pendingUrl === 'string' && pendingUrl.length > 0
        ? pendingUrl
        : null;
  if (tabUrl !== null && !validateClipUrl(tabUrl)) {
    return { ok: false, reason: 'unsupportedUrl' };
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
