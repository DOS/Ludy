// SPDX-License-Identifier: AGPL-3.0-only
// Untrusted RFC 5322 MIME parser, deterministic allowlist HTML pre-sanitizer, tracking-pixel neutralizer,
// attachment metadata sanitizer, and Markdown signature sanitizer for Ludy Mail (#13416, docs/plan/ludy-mail.md Section 7).
// Runs strictly inside the apps/extract sandbox (zero network, zero secrets, capped heap/RSS/timeout).
import { createHash } from 'node:crypto';
import PostalMime from 'postal-mime';
import type { Address, Attachment } from 'postal-mime';
import sanitizeHtml from 'sanitize-html';
import {
  EXTRACT_LIMITS,
  type ExtractedMailAddress,
  type ExtractedMailAttachment,
  type ExtractedMailMime,
} from '@ludy/extract-contract';
import { htmlText } from './html-meta.ts';

const MiB = 1024 * 1024;
const MAX_MIME_NESTING_DEPTH = 20;
const MAX_MIME_HEADERS_BYTES = 1 * MiB;
const MAX_MIME_PART_COUNT = 256;
const MAX_RAW_HTML_INPUT_CHARS = 2_000_000;
const MAX_HTML_NESTING_LIMIT = 64;
const MAX_STYLE_LENGTH = 2048;
const MAX_STYLE_DECLARATIONS = 40;
const MAX_TRACKING_PIXEL_DIM_PX = 2;

export class MailMimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailMimeError';
  }
}

export interface SanitizedMailHtmlResult {
  html: string;
  hasRemoteImages: boolean;
  strippedTrackingPixels: number;
}

export interface SanitizedSignatureResult {
  html: string;
  text: string;
}

// BiDi override/isolate/embedding control characters that enable spoofing in filenames, headers, and signatures.
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const HAS_BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
// C0/C1 control characters (excluding \t, \n, \r where text formatting allows them).
// oxlint-disable-next-line no-control-regex
const ALL_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// oxlint-disable-next-line no-control-regex
const HAS_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// oxlint-disable-next-line no-control-regex
const NON_TEXT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

// Truncates a string to at most `max` UTF-16 code units without splitting a surrogate pair.
function cutSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  const code = value.charCodeAt(max - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function cleanSingleLine(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value
    .replace(BIDI_CONTROL_RE, '')
    .replace(ALL_CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cutSafe(cleaned, max).trim() || null;
}

function sanitizePlainText(text: string | undefined, max: number): string | null {
  if (!text || !text.trim()) return null;
  const lines = text
    .replace(/\r\n?/g, '\n')
    .replace(BIDI_CONTROL_RE, '')
    .replace(NON_TEXT_CONTROL_RE, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd());
  const collapsed = lines
    .filter((line, i) => line !== '' || (i > 0 && lines[i - 1] !== ''))
    .join('\n')
    .trim();
  if (!collapsed) return null;
  return cutSafe(collapsed, max).trim() || null;
}

// Strict allowlist of HTML tags suitable for reading business emails.
// Explicitly excludes script, style, iframe, object, embed, applet, form, input, button, select, textarea,
// base, meta, link, svg, math, audio, video, source, canvas, template, noscript, frame, frameset.
const ALLOWED_HTML_TAGS: string[] = [
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'center',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'dfn',
  'dir',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'font',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'tt',
  'u',
  'ul',
  'var',
  'wbr',
];

// Disallowed tags whose entire subtree (including inner text/payloads) must be dropped.
const NON_TEXT_TAGS: string[] = [
  'script',
  'style',
  'textarea',
  'title',
  'option',
  'noscript',
  'iframe',
  'object',
  'embed',
  'applet',
  'form',
  'template',
  'svg',
  'math',
  'head',
  'meta',
  'link',
  'base',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'portal',
  'frame',
  'frameset',
  'noframes',
  'xmp',
];

// Strict attribute allowlist: zero event handlers (on*), zero id/class/name (no DOM clobbering), zero srcdoc/formaction.
const ALLOWED_HTML_ATTRIBUTES: Record<string, string[]> = {
  '*': ['style', 'dir', 'lang', 'title'],
  a: ['href', 'target', 'rel', 'title'],
  img: ['src', 'alt', 'title', 'width', 'height', 'align', 'border'],
  table: ['width', 'height', 'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'bgcolor', 'role'],
  tbody: ['align', 'valign', 'bgcolor'],
  thead: ['align', 'valign', 'bgcolor'],
  tfoot: ['align', 'valign', 'bgcolor'],
  tr: ['align', 'valign', 'bgcolor'],
  td: ['width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'bgcolor', 'scope', 'headers'],
  th: ['width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'bgcolor', 'scope', 'headers'],
  col: ['span', 'width', 'align', 'valign'],
  colgroup: ['span', 'width', 'align', 'valign'],
  font: ['color', 'face', 'size'],
  ol: ['start', 'type', 'reversed'],
  li: ['value'],
  blockquote: ['cite'],
  q: ['cite'],
  time: ['datetime'],
  details: ['open'],
};

// Safe CSS value patterns. Rejects any url(), expression(), @import, backslash escapes, comments, or position overlays.
const CSS_COLOR_RE =
  /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba)\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|[a-z]{3,24})$/i;
const CSS_LENGTH_RE =
  /^(?:auto|inherit|initial|0|-?\d{1,5}(?:\.\d{1,3})?(?:px|em|rem|%|pt|ex|ch))$/i;
const CSS_SPACING_RE =
  /^(?:(?:auto|inherit|initial|0|-?\d{1,5}(?:\.\d{1,3})?(?:px|em|rem|%|pt))(?:\s+(?:auto|inherit|initial|0|-?\d{1,5}(?:\.\d{1,3})?(?:px|em|rem|%|pt))){0,3})$/i;
const CSS_BORDER_STYLE_RE = /^(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i;
const CSS_BORDER_SHORTHAND_RE =
  /^(?:none|0|(?:\d{1,3}(?:\.\d{1,2})?(?:px|pt|em|rem)|thin|medium|thick)(?:\s+(?:none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset))?(?:\s+(?:#[0-9a-f]{3,8}|[a-z]{3,24}|(?:rgb|rgba)\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)))?)$/i;
const CSS_FONT_FAMILY_RE = /^[a-z0-9\s,'"-]{1,120}$/i;
const CSS_FONT_SIZE_RE = /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger|\d{1,4}(?:\.\d{1,2})?(?:px|em|rem|%|pt))$/i;
const CSS_FONT_WEIGHT_RE = /^(?:normal|bold|bolder|lighter|[1-9]00)$/i;
const CSS_FONT_STYLE_RE = /^(?:normal|italic|oblique)$/i;
const CSS_TEXT_ALIGN_RE = /^(?:left|right|center|justify|start|end)$/i;
const CSS_TEXT_DECORATION_RE = /^(?:none|underline|overline|line-through)$/i;
const CSS_TEXT_TRANSFORM_RE = /^(?:none|capitalize|uppercase|lowercase)$/i;
const CSS_LINE_HEIGHT_RE = /^(?:normal|\d{1,4}(?:\.\d{1,3})?(?:px|em|rem|%|pt)?)$/i;
const CSS_WHITE_SPACE_RE = /^(?:normal|nowrap|pre|pre-wrap|pre-line|break-spaces)$/i;
const CSS_WORD_BREAK_RE = /^(?:normal|break-all|keep-all|break-word)$/i;
const CSS_OVERFLOW_WRAP_RE = /^(?:normal|break-word|anywhere)$/i;
const CSS_VERTICAL_ALIGN_RE = /^(?:baseline|sub|super|top|text-top|middle|bottom|text-bottom)$/i;
const CSS_DISPLAY_RE = /^(?:block|inline|inline-block|table|table-row|table-cell|list-item|flex|none)$/i;
const CSS_LIST_STYLE_TYPE_RE = /^(?:none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman)$/i;
const CSS_BORDER_COLLAPSE_RE = /^(?:collapse|separate)$/i;
const CSS_TABLE_LAYOUT_RE = /^(?:auto|fixed)$/i;
const CSS_BOX_SIZING_RE = /^(?:content-box|border-box)$/i;
const CSS_DIRECTION_RE = /^(?:ltr|rtl)$/i;
const CSS_UNICODE_BIDI_RE = /^(?:normal|embed|isolate)$/i;

const ALLOWED_CSS_PROPERTIES: Record<string, RegExp> = {
  color: CSS_COLOR_RE,
  'background-color': CSS_COLOR_RE,
  'border-color': CSS_COLOR_RE,
  'border-top-color': CSS_COLOR_RE,
  'border-right-color': CSS_COLOR_RE,
  'border-bottom-color': CSS_COLOR_RE,
  'border-left-color': CSS_COLOR_RE,
  'font-family': CSS_FONT_FAMILY_RE,
  'font-size': CSS_FONT_SIZE_RE,
  'font-weight': CSS_FONT_WEIGHT_RE,
  'font-style': CSS_FONT_STYLE_RE,
  'text-align': CSS_TEXT_ALIGN_RE,
  'text-decoration': CSS_TEXT_DECORATION_RE,
  'text-transform': CSS_TEXT_TRANSFORM_RE,
  'text-indent': CSS_LENGTH_RE,
  'line-height': CSS_LINE_HEIGHT_RE,
  'letter-spacing': CSS_LENGTH_RE,
  'white-space': CSS_WHITE_SPACE_RE,
  'word-break': CSS_WORD_BREAK_RE,
  'overflow-wrap': CSS_OVERFLOW_WRAP_RE,
  'vertical-align': CSS_VERTICAL_ALIGN_RE,
  margin: CSS_SPACING_RE,
  'margin-top': CSS_LENGTH_RE,
  'margin-right': CSS_LENGTH_RE,
  'margin-bottom': CSS_LENGTH_RE,
  'margin-left': CSS_LENGTH_RE,
  padding: CSS_SPACING_RE,
  'padding-top': CSS_LENGTH_RE,
  'padding-right': CSS_LENGTH_RE,
  'padding-bottom': CSS_LENGTH_RE,
  'padding-left': CSS_LENGTH_RE,
  border: CSS_BORDER_SHORTHAND_RE,
  'border-top': CSS_BORDER_SHORTHAND_RE,
  'border-right': CSS_BORDER_SHORTHAND_RE,
  'border-bottom': CSS_BORDER_SHORTHAND_RE,
  'border-left': CSS_BORDER_SHORTHAND_RE,
  'border-width': CSS_SPACING_RE,
  'border-style': CSS_BORDER_STYLE_RE,
  'border-radius': CSS_SPACING_RE,
  'border-collapse': CSS_BORDER_COLLAPSE_RE,
  'border-spacing': CSS_SPACING_RE,
  width: CSS_LENGTH_RE,
  'max-width': CSS_LENGTH_RE,
  'min-width': CSS_LENGTH_RE,
  height: CSS_LENGTH_RE,
  'max-height': CSS_LENGTH_RE,
  'min-height': CSS_LENGTH_RE,
  display: CSS_DISPLAY_RE,
  'list-style-type': CSS_LIST_STYLE_TYPE_RE,
  'table-layout': CSS_TABLE_LAYOUT_RE,
  'box-sizing': CSS_BOX_SIZING_RE,
  direction: CSS_DIRECTION_RE,
  'unicode-bidi': CSS_UNICODE_BIDI_RE,
};

// Also mirror ALLOWED_CSS_PROPERTIES into sanitize-html's own allowedStyles map for double defense-in-depth.
const SANITIZE_HTML_ALLOWED_STYLES: Record<string, Record<string, RegExp[]>> = {
  '*': Object.fromEntries(Object.entries(ALLOWED_CSS_PROPERTIES).map(([prop, re]) => [prop, [re]])),
};

// Any forbidden CSS construct (url, expression, @import, backslash escape, comments, legacy IE/Mozilla bindings).
const FORBIDDEN_CSS_RE = /(?:url\s*\(|expression\s*\(|image-set\s*\(|cross-fade\s*\(|element\s*\(|@import|behavior\s*:|-moz-binding|javascript|vbscript|\\|\/\*|\*\/)/i;

function sanitizeInlineStyle(rawStyle: string | undefined): string | null {
  if (!rawStyle) return null;
  const bounded = rawStyle.slice(0, MAX_STYLE_LENGTH);
  const kept: string[] = [];
  for (const part of bounded.split(';')) {
    if (kept.length >= MAX_STYLE_DECLARATIONS) break;
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const rawVal = part.slice(colon + 1).trim();
    if (!prop || !rawVal) continue;
    // Strip optional trailing !important before allowlist matching; never emit !important.
    const val = rawVal.replace(/\s*!important\s*$/i, '').trim();
    if (!val || HAS_CONTROL_RE.test(val) || FORBIDDEN_CSS_RE.test(prop) || FORBIDDEN_CSS_RE.test(val)) {
      continue;
    }
    const pattern = ALLOWED_CSS_PROPERTIES[prop];
    if (!pattern || !pattern.test(val)) continue;
    kept.push(`${prop}: ${val}`);
  }
  return kept.length > 0 ? kept.join('; ') : null;
}

// Strict URL validation for clickable email links: https:, http:, or mailto: only.
// Rejects control chars, protocol-relative URLs (//evil.test), javascript:, vbscript:, data:, file:, etc.
function sanitizeLinkHref(rawHref: string | undefined): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  if (HAS_CONTROL_RE.test(trimmed) || HAS_BIDI_CONTROL_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'mailto:') return null;
  if ((protocol === 'https:' || protocol === 'http:') && !parsed.hostname) return null;
  return parsed.href;
}

// Strict raster-only data URI allowlist for inline images (matches docs/plan/ludy-mail.md Section 7: never SVG).
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]{1,2000000}$/i;
// Strict cid: URI pattern for inline MIME Content-ID references resolved by Slice 2b.
const SAFE_CID_URI_RE = /^cid:[A-Za-z0-9._@+%=-]{1,255}$/i;

type ClassifiedImageSrc =
  | { kind: 'https'; src: string }
  | { kind: 'http'; src: string }
  | { kind: 'cid'; src: string }
  | { kind: 'data'; src: string }
  | { kind: 'invalid' };

function classifyImageSrc(rawSrc: string | undefined): ClassifiedImageSrc {
  if (!rawSrc) return { kind: 'invalid' };
  const trimmed = rawSrc.trim();
  if (!trimmed || HAS_CONTROL_RE.test(trimmed) || HAS_BIDI_CONTROL_RE.test(trimmed)) return { kind: 'invalid' };
  if (trimmed.startsWith('//')) return { kind: 'invalid' };
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    const comma = trimmed.indexOf(',');
    const header = trimmed.slice(0, comma).toLowerCase();
    const payload = trimmed.slice(comma + 1).replace(/\s+/g, '');
    return payload.length > 0 ? { kind: 'data', src: `${header},${payload}` } : { kind: 'invalid' };
  }
  if (SAFE_CID_URI_RE.test(trimmed)) {
    return { kind: 'cid', src: trimmed };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: 'invalid' };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'https:' && parsed.hostname) return { kind: 'https', src: parsed.href };
  if (protocol === 'http:' && parsed.hostname) return { kind: 'http', src: parsed.href };
  return { kind: 'invalid' };
}

function parseTinyPixelDimension(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(?:px|pt)?$/.exec(trimmed);
  if (!match || !match[1]) return false;
  const value = Number.parseFloat(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= MAX_TRACKING_PIXEL_DIM_PX;
}

function isTrackingPixelImg(attribs: Record<string, string>): boolean {
  if (parseTinyPixelDimension(attribs.width) || parseTinyPixelDimension(attribs.height)) {
    return true;
  }
  const rawStyle = attribs.style;
  if (!rawStyle) return false;
  for (const part of rawStyle.slice(0, MAX_STYLE_LENGTH).split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part
      .slice(colon + 1)
      .replace(/\s*!important\s*$/i, '')
      .trim()
      .toLowerCase();
    if (prop === 'display' && val === 'none') return true;
    if (prop === 'visibility' && val === 'hidden') return true;
    if (prop === 'opacity' && /^0(?:\.0+)?$/.test(val)) return true;
    if (
      (prop === 'width' || prop === 'height' || prop === 'max-width' || prop === 'max-height') &&
      parseTinyPixelDimension(val)
    ) {
      return true;
    }
  }
  return false;
}

const SAFE_DIMENSION_ATTR_RE = /^\d{1,4}(?:px|%)?$/i;
const SAFE_COLOR_ATTR_RE = /^(?:#[0-9a-f]{3,6}|[a-z]{3,24})$/i;

function sanitizeColorAttr(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_COLOR_ATTR_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeDimensionAttr(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_DIMENSION_ATTR_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Deterministically pre-sanitizes untrusted email HTML using a strict allowlist.
 * Strips all scripts, frames, forms, meta/base tags, event handlers, unsafe URI schemes,
 * CSS url()/expression() tracking vectors, and remote tracking pixels; rewrites safe links
 * with target="_blank" rel="noopener noreferrer".
 */
export function sanitizeMailHtml(rawHtml: string): SanitizedMailHtmlResult {
  const boundedInput = cutSafe(rawHtml, MAX_RAW_HTML_INPUT_CHARS);
  let hasRemoteImages = false;
  let strippedTrackingPixels = 0;

  const buildOptions = (trackMetrics: boolean): sanitizeHtml.IOptions => ({
    allowedTags: ALLOWED_HTML_TAGS,
    nonTextTags: NON_TEXT_TAGS,
    allowedAttributes: ALLOWED_HTML_ATTRIBUTES,
    allowedStyles: SANITIZE_HTML_ALLOWED_STYLES,
    allowedSchemes: ['https', 'http', 'mailto'],
    allowedSchemesByTag: {
      a: ['https', 'http', 'mailto'],
      img: ['https', 'cid', 'data'],
      blockquote: ['https', 'http'],
      q: ['https', 'http'],
    },
    allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    enforceHtmlBoundary: false,
    nestingLimit: MAX_HTML_NESTING_LIMIT,
    parseStyleAttributes: true,
    transformTags: {
      a: (_tagName, attribs) => {
        const next: Record<string, string> = {};
        const href = sanitizeLinkHref(attribs.href);
        if (href) {
          next.href = href;
          next.target = '_blank';
          next.rel = 'noopener noreferrer';
        }
        if (attribs.title) next.title = attribs.title;
        if (attribs.style) next.style = attribs.style;
        if (attribs.dir) next.dir = attribs.dir;
        if (attribs.lang) next.lang = attribs.lang;
        return { tagName: 'a', attribs: next };
      },
      img: (_tagName, attribs) => {
        const classified = classifyImageSrc(attribs.src);
        if (classified.kind === 'http' || classified.kind === 'https') {
          if (isTrackingPixelImg(attribs)) {
            if (trackMetrics) strippedTrackingPixels = Math.min(strippedTrackingPixels + 1, 10_000);
            return { tagName: 'img', attribs: {} };
          }
          // Cleartext http: images cannot load under relaxed CSP (img-src https: data:), so drop them.
          if (classified.kind === 'http') {
            return { tagName: 'img', attribs: {} };
          }
          if (trackMetrics) hasRemoteImages = true;
        } else if (classified.kind === 'invalid') {
          return { tagName: 'img', attribs: {} };
        }
        const next: Record<string, string> = { src: classified.src };
        if (attribs.alt !== undefined) next.alt = attribs.alt;
        if (attribs.title !== undefined) next.title = attribs.title;
        const width = sanitizeDimensionAttr(attribs.width);
        if (width) next.width = width;
        const height = sanitizeDimensionAttr(attribs.height);
        if (height) next.height = height;
        if (attribs.align && /^(?:left|right|middle|top|bottom)$/i.test(attribs.align.trim())) {
          next.align = attribs.align.trim().toLowerCase();
        }
        if (attribs.border && /^\d{1,2}$/.test(attribs.border.trim())) {
          next.border = attribs.border.trim();
        }
        if (attribs.style) next.style = attribs.style;
        return { tagName: 'img', attribs: next };
      },
      blockquote: (_tagName, attribs) => {
        const next = { ...attribs };
        const cite = sanitizeLinkHref(attribs.cite);
        if (cite && (cite.startsWith('https://') || cite.startsWith('http://'))) {
          next.cite = cite;
        } else {
          delete next.cite;
        }
        return { tagName: 'blockquote', attribs: next };
      },
      q: (_tagName, attribs) => {
        const next = { ...attribs };
        const cite = sanitizeLinkHref(attribs.cite);
        if (cite && (cite.startsWith('https://') || cite.startsWith('http://'))) {
          next.cite = cite;
        } else {
          delete next.cite;
        }
        return { tagName: 'q', attribs: next };
      },
      '*': (tagName, attribs) => {
        const next = { ...attribs };
        if (next.style !== undefined) {
          const safeStyle = sanitizeInlineStyle(next.style);
          if (safeStyle) next.style = safeStyle;
          else delete next.style;
        }
        if (next.bgcolor !== undefined) {
          const safeBg = sanitizeColorAttr(next.bgcolor);
          if (safeBg) next.bgcolor = safeBg;
          else delete next.bgcolor;
        }
        if (tagName === 'font' && next.color !== undefined) {
          const safeColor = sanitizeColorAttr(next.color);
          if (safeColor) next.color = safeColor;
          else delete next.color;
        }
        if (next.width !== undefined && tagName !== 'img') {
          const safeW = sanitizeDimensionAttr(next.width);
          if (safeW) next.width = safeW;
          else delete next.width;
        }
        if (next.height !== undefined && tagName !== 'img') {
          const safeH = sanitizeDimensionAttr(next.height);
          if (safeH) next.height = safeH;
          else delete next.height;
        }
        return { tagName, attribs: next };
      },
    },
    exclusiveFilter: (frame) => {
      // Remove any <img> whose src was stripped (tracking pixel, http:, svg data URI, or invalid scheme).
      if (frame.tag === 'img' && !frame.attribs.src) return true;
      return false;
    },
  });

  const cleaned = sanitizeHtml(boundedInput, buildOptions(true));

  // Never exceed the contract's sanitized HTML cap; re-sanitize after cutting so truncated tags close cleanly.
  const trimmed = cleaned.trim();
  const capped =
    trimmed.length <= EXTRACT_LIMITS.maxMailHtmlChars
      ? trimmed
      : sanitizeHtml(cutSafe(trimmed, EXTRACT_LIMITS.maxMailHtmlChars), buildOptions(false))
          .slice(0, EXTRACT_LIMITS.maxMailHtmlChars)
          .trim();

  return {
    html: capped,
    hasRemoteImages,
    strippedTrackingPixels,
  };
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Linear paren-balanced scanner for Markdown links [label](url) and images ![alt](url).
// Strips images completely (keeping escaped alt text) and allows only https:/http:/mailto: links.
function renderMarkdownLinksAndImages(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const isImage = line[i] === '!' && line[i + 1] === '[';
    const bracketStart = isImage ? i + 1 : line[i] === '[' ? i : -1;
    if (bracketStart < 0) {
      out += line[i] as string;
      i += 1;
      continue;
    }
    const bracketEnd = line.indexOf(']', bracketStart + 1);
    if (bracketEnd < 0 || line[bracketEnd + 1] !== '(') {
      out += line[i] as string;
      i += 1;
      continue;
    }
    // Scan balanced parentheses for URL target up to 2048 chars.
    let depth = 1;
    let j = bracketEnd + 2;
    const limit = Math.min(line.length, bracketEnd + 2 + 2048);
    while (j < limit && depth > 0) {
      const ch = line[j];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      j += 1;
    }
    if (depth !== 0) {
      out += line[i] as string;
      i += 1;
      continue;
    }
    const label = line.slice(bracketStart + 1, bracketEnd);
    const rawUrl = line.slice(bracketEnd + 2, j - 1);
    if (isImage) {
      // Never emit remote <img> tags in Markdown signatures (blocks tracking pixels).
      out += label;
    } else {
      const unescapedUrl = rawUrl
        .replaceAll('&amp;', '&')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'");
      const safeHref = sanitizeLinkHref(unescapedUrl);
      out += safeHref
        ? `<a href="${escapeHtmlText(safeHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : label;
    }
    i = j;
  }
  return out;
}

// Renders bounded inline Markdown safely on already HTML-stripped/escaped text.
function renderSafeSignatureInline(escapedLine: string): string {
  let text = renderMarkdownLinksAndImages(escapedLine);
  // Inline code, bold, italic (linear non-backtracking patterns).
  text = text.replace(/`([^`]{1,200})`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*]{1,300})\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*]{1,300})\*(?!\*)/g, '$1<em>$2</em>');
  return text;
}

/**
 * Deterministically sanitizes and renders a bounded Markdown mailbox signature into safe HTML + plain text.
 * Strips all raw HTML tags and dangerous tag subtrees first, allows only safe Markdown formatting and
 * https:/http:/mailto: links, blocks Markdown remote images, and runs the result through sanitizeMailHtml
 * as defense-in-depth.
 */
export function sanitizeMailSignatureMarkdown(rawMarkdown: string): SanitizedSignatureResult {
  const bounded = cutSafe(rawMarkdown, EXTRACT_LIMITS.maxMailSignatureMarkdownChars)
    .replace(/\r\n?/g, '\n')
    .replace(BIDI_CONTROL_RE, '')
    .replace(NON_TEXT_CONTROL_RE, '');

  // Pass 1: strip all raw HTML tags (and dangerous subtrees like <script>, <style>, <svg>, <iframe>)
  // while HTML-escaping stray <, >, and & characters.
  const stripped = sanitizeHtml(bounded, {
    allowedTags: [],
    nonTextTags: NON_TEXT_TAGS,
    disallowedTagsMode: 'discard',
    nestingLimit: MAX_HTML_NESTING_LIMIT,
  }).trim();

  if (!stripped) return { html: '', text: '' };

  const lines = stripped.split('\n');
  const blocks: string[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push(`<p>${paragraphLines.map(renderSafeSignatureInline).join('<br />')}</p>`);
    paragraphLines = [];
  };
  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push(`<ul>${listItems.map((item) => `<li>${renderSafeSignatureInline(item)}</li>`).join('')}</ul>`);
    listItems = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '') {
      flushParagraph();
      flushList();
      continue;
    }
    if (/^-{3,}$/.test(trimmed)) {
      flushParagraph();
      flushList();
      blocks.push('<hr />');
      continue;
    }
    const listMatch = /^[-*]\s+(.+)$/.exec(trimmed);
    if (listMatch && listMatch[1]) {
      flushParagraph();
      listItems.push(listMatch[1]);
      continue;
    }
    flushList();
    paragraphLines.push(trimmed);
  }
  flushParagraph();
  flushList();

  const { html } = sanitizeMailHtml(blocks.join('\n'));
  const text = htmlText(html, EXTRACT_LIMITS.maxMailSignatureMarkdownChars) ?? '';
  return { html, text };
}

const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]{1,63}\/[a-z0-9!#$&^_.+-]{1,63}$/;
const MIME_EXT_MAP: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};

function sanitizeContentType(raw: string | undefined): string {
  if (!raw) return 'application/octet-stream';
  const base = raw
    .split(';')[0]
    ?.replace(ALL_CONTROL_RE, '')
    .trim()
    .toLowerCase();
  if (!base || base.length > EXTRACT_LIMITS.maxMailContentTypeChars || !MIME_TYPE_RE.test(base)) {
    return 'application/octet-stream';
  }
  return base;
}

/**
 * Sanitizes an untrusted MIME attachment filename: strips path traversal segments, Windows drive letters,
 * null bytes, C0/C1 control characters, Unicode BiDi override/isolate spoofing characters, and reserved chars.
 */
export function sanitizeAttachmentFilename(
  raw: string | undefined | null,
  contentType: string,
  index: number,
): string {
  const fallbackExt = MIME_EXT_MAP[contentType] ?? '.bin';
  const fallback = `attachment-${index + 1}${fallbackExt}`;
  if (!raw) return fallback;

  // Remove BiDi overrides and control characters first.
  const stripped = raw
    .replace(BIDI_CONTROL_RE, '')
    .replace(ALL_CONTROL_RE, '')
    .replaceAll('\\', '/');

  // Take only the last non-empty path segment to prevent directory traversal.
  const segments = stripped.split('/').filter((segment) => segment !== '' && segment !== '.' && segment !== '..');
  let name = segments.at(-1) ?? '';

  // Remove Windows drive prefix (e.g. C:) and reserved filesystem characters.
  name = name
    .replace(/^[a-zA-Z]:/, '')
    .replace(/[<>:"/|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading/trailing dots and spaces so hidden files (".env", "..") or trailing-dot tricks cannot slip through.
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) return fallback;

  const maxLen = EXTRACT_LIMITS.maxMailFilenameChars;
  if (name.length > maxLen) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    const stemMax = Math.max(1, maxLen - ext.length);
    name = `${cutSafe(name.slice(0, dot > 0 ? dot : name.length), stemMax)}${ext}`;
  }
  return name || fallback;
}

function sanitizeContentId(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^<+/, '')
    .replace(/>+$/, '')
    .replace(BIDI_CONTROL_RE, '')
    .replace(ALL_CONTROL_RE, '')
    .replace(/\s+/g, '');
  if (!cleaned) return null;
  return cutSafe(cleaned, EXTRACT_LIMITS.maxMailContentIdChars);
}

function toBuffer(content: Attachment['content']): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  return Buffer.from(new Uint8Array(content));
}

function normalizeAddress(addr: Address | undefined): ExtractedMailAddress | null {
  if (!addr || typeof addr.address !== 'string') return null;
  const address = cleanSingleLine(addr.address, EXTRACT_LIMITS.maxStringChars)?.toLowerCase() ?? null;
  if (!address || !address.includes('@')) return null;
  const name = cleanSingleLine(addr.name, EXTRACT_LIMITS.maxStringChars);
  return { address, name };
}

function normalizeAddressList(list: Address[] | undefined): ExtractedMailAddress[] {
  if (!list || list.length === 0) return [];
  const out: ExtractedMailAddress[] = [];
  for (const item of list) {
    if (out.length >= EXTRACT_LIMITS.maxRecipients) break;
    if ('group' in item && Array.isArray(item.group)) {
      for (const member of item.group) {
        if (out.length >= EXTRACT_LIMITS.maxRecipients) break;
        const normalized = normalizeAddress(member);
        if (normalized) out.push(normalized);
      }
      continue;
    }
    const normalized = normalizeAddress(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function extractMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const found = value.match(/<[^<>\s]{1,300}>/g) ?? [];
  return [...new Set(found)].slice(-EXTRACT_LIMITS.maxMailRefs);
}

function isAutomatedMail(headers: ReadonlyArray<{ key: string; value: string }>): boolean {
  const values = (name: string): string[] =>
    headers.filter((h) => h.key.toLowerCase() === name).map((h) => h.value.trim().toLowerCase());
  if (values('auto-submitted').some((value) => value !== 'no')) return true;
  if (values('precedence').some((value) => ['bulk', 'junk', 'list', 'auto_reply'].includes(value.replace(/\([^()]*\)/g, '').trim()))) {
    return true;
  }
  return ['list-id', 'list-unsubscribe', 'x-autoreply', 'x-autorespond'].some((name) => values(name).length > 0);
}

function hasMultipleFrom(headers: ReadonlyArray<{ key: string; value: string }>): boolean {
  const from = headers.filter((h) => h.key.toLowerCase() === 'from');
  if (from.length > 1) return true;
  const value = from[0]?.value ?? '';
  let quoted = false;
  let angle = false;
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === '\\') i++;
    else if (depth > 0) depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
    else if (quoted) quoted = ch !== '"';
    else if (ch === '"') quoted = true;
    else if (ch === '(') depth = 1;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    else if ((ch === ',' || ch === ';') && !angle) return true;
  }
  return false;
}

function extractAuthResults(headers: ReadonlyArray<{ key: string; value: string }>): string[] {
  return headers
    .filter((h) => h.key.toLowerCase() === 'authentication-results')
    .slice(0, EXTRACT_LIMITS.maxAuthResults)
    .map((h) => {
      const value = h.value.replace(/\s+/g, ' ').trim();
      if (value.length <= EXTRACT_LIMITS.maxAuthResultChars) return value;
      return `${(value.split(/[;\s]/)[0] ?? '').slice(0, 255)}; none`;
    });
}

function parseSentAt(date: string | undefined): string | null {
  if (!date) return null;
  const time = Date.parse(date);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * Parses a raw RFC 5322 MIME payload inside the apps/extract sandbox with strict depth, part,
 * size, HTML allowlist, tracking-pixel, and attachment metadata/content caps.
 */
export async function readMailMime(bytes: Uint8Array): Promise<ExtractedMailMime> {
  if (bytes.byteLength === 0) {
    throw new MailMimeError('Thư rỗng');
  }
  if (bytes.byteLength > EXTRACT_LIMITS.maxEmailBytes) {
    throw new MailMimeError('Thư vượt quá dung lượng cho phép');
  }

  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    email = await PostalMime.parse(bytes, {
      attachmentEncoding: 'arraybuffer',
      maxNestingDepth: MAX_MIME_NESTING_DEPTH,
      maxHeadersSize: MAX_MIME_HEADERS_BYTES,
      maxPartCount: MAX_MIME_PART_COUNT,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '';
    if (/nesting|depth/i.test(msg)) {
      throw new MailMimeError('Cấu trúc MIME lồng nhau vượt quá giới hạn cho phép');
    }
    if (/part|header|size|limit/i.test(msg)) {
      throw new MailMimeError('Thư vượt quá giới hạn số phần hoặc kích thước tiêu đề MIME');
    }
    throw new MailMimeError('Không đọc được nội dung MIME của thư');
  }

  let sanitizedHtml: string | null = null;
  let hasRemoteImages = false;
  let strippedTrackingPixels = 0;

  if (typeof email.html === 'string' && email.html.trim().length > 0) {
    const sanitized = sanitizeMailHtml(email.html);
    sanitizedHtml = sanitized.html.length > 0 ? sanitized.html : null;
    hasRemoteImages = sanitized.hasRemoteImages;
    strippedTrackingPixels = sanitized.strippedTrackingPixels;
  }

  const plainFromPart = sanitizePlainText(email.text, EXTRACT_LIMITS.maxMailPlainTextChars);
  const bodyText =
    plainFromPart ??
    (sanitizedHtml ? htmlText(sanitizedHtml, EXTRACT_LIMITS.maxMailPlainTextChars) : null) ??
    (typeof email.html === 'string' ? htmlText(email.html, EXTRACT_LIMITS.maxMailPlainTextChars) : null);

  const allAttachments = email.attachments ?? [];
  const keptCount = Math.min(allAttachments.length, EXTRACT_LIMITS.maxMailAttachments);
  const truncatedAttachments = Math.min(Math.max(0, allAttachments.length - keptCount), 10_000);

  const attachments: ExtractedMailAttachment[] = [];
  let cumulativeBytes = 0;
  for (let i = 0; i < keptCount; i++) {
    const rawAttachment = allAttachments[i];
    if (!rawAttachment) continue;
    const contentType = sanitizeContentType(rawAttachment.mimeType);
    const filename = sanitizeAttachmentFilename(rawAttachment.filename, contentType, i);
    const contentId = sanitizeContentId(rawAttachment.contentId);
    const isInline = rawAttachment.disposition === 'inline' || contentId !== null;
    const rawBuf = toBuffer(rawAttachment.content);
    const sizeBytes = Math.min(rawBuf.byteLength, EXTRACT_LIMITS.maxEmailBytes);
    const sha256 = createHash('sha256').update(rawBuf).digest('hex');

    const withinIndividualCap = rawBuf.byteLength <= EXTRACT_LIMITS.maxMailAttachmentBytes;
    const withinTotalCap = cumulativeBytes + rawBuf.byteLength <= EXTRACT_LIMITS.maxMailTotalAttachmentBytes;
    const includeBytes = withinIndividualCap && withinTotalCap;
    if (includeBytes) cumulativeBytes += rawBuf.byteLength;

    attachments.push({
      filename,
      contentType,
      sizeBytes,
      sha256,
      isInline,
      contentId,
      contentBase64: includeBytes ? rawBuf.toString('base64') : null,
      truncated: !includeBytes,
    });
  }

  return {
    messageId: cleanSingleLine(email.messageId, EXTRACT_LIMITS.maxStringChars),
    inReplyTo: cleanSingleLine(extractMessageIds(email.inReplyTo)[0] ?? null, EXTRACT_LIMITS.maxStringChars),
    references: extractMessageIds(`${email.references ?? ''} ${email.inReplyTo ?? ''}`),
    from: normalizeAddress(email.from),
    to: normalizeAddressList(email.to),
    cc: normalizeAddressList(email.cc),
    bcc: normalizeAddressList(email.bcc),
    replyTo: normalizeAddressList(email.replyTo),
    subject: cleanSingleLine(email.subject, EXTRACT_LIMITS.maxStringChars),
    sentAt: parseSentAt(email.date),
    bodyText,
    sanitizedHtml,
    hasRemoteImages,
    strippedTrackingPixels,
    attachments,
    truncatedAttachments,
    automated: isAutomatedMail(email.headers),
    multipleFrom: hasMultipleFrom(email.headers),
    authResults: extractAuthResults(email.headers),
  };
}
