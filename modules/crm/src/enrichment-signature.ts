// SPDX-License-Identifier: AGPL-3.0-only
// First-party Vietnamese/English email signature, confirmed quote, and confirmed booking extractor (#9547):
// - 100% deterministic, zero LLM dependency, works with AI completely off.
// - Reads strictly org-owned single-tenant records under caller RLS: inbound email signatures
//   (ludy_kernel.conversation_message + conversation with party_linked_by = 'person', direction = 'in',
//   platform_removed_at IS NULL, hidden_at IS NULL, body <> ''), confirmed ludy_crm.booking notes/metadata,
//   and ludy_crm.quote buyer metadata/remarks.
// - Provides bounded source query (crm.enrichment.signature_ai_source) and counts-only audit command
//   (crm.enrichment.signature_audit) for optional Dy LLM disambiguation outside DB transactions.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ENRICHMENT_AI_STATES,
  PARTY_JOB_TITLE_MAX_LENGTH,
  normalizePartyJobTitle,
  normalizePartyWebsite,
  normalizeTaxCode,
  phoneKey,
  zCrmEnrichmentSignatureInput,
  zId,
  type EnrichmentField,
  type EnrichmentSource,
} from '@ludy/kernel-contract';
import { isEnterpriseTaxCode, mailAddressHashes } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { emailDomainOf, taxCodesIn } from './company-suggest.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';
const SIGNATURE_AI_MAX_PARTIES = 5;
const SIGNATURE_AI_MAX_SNIPPETS = 2;
const SIGNATURE_AI_SNIPPET_CHARS = 1_500;
const EMAIL_MAX_LENGTH = 254;
const ADDRESS_MAX_LENGTH = 500;
const COMPANY_NAME_MAX_LENGTH = 200;

const EMAIL_STRICT_RE =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;
const PHONE_DIGITS_IN_TEXT =
  /(?<![\d+])(?<!\d[ .-])(?:\(\s*\+84\s*\)|(?:\+|00)?84|0)(?:[ .()-]{0,2}\d){8,10}(?!\d)/g;
const VN_MOBILE_PREFIX = /^0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9\d)/;
const YEAR_GROUP_RE = /(?:^|[ .-])(?:19|20)\d{2}(?:[ .-]|$)/;
const TAX_CUE_BEFORE = /(?:mst|mã\s*số\s*thuế|ma\s*so\s*thue|tax\s*(?:code|id)|tin)\s*(?:[:#-]\s*)?\(?\s*$/i;
const PHONE_CUE_BEFORE =
  /(?:sđt|sdt|đt|tel|telephone|phone|hotline|zalo|mobile|cell|di\s*động|didong|call|lh|liên\s*hệ)\s*(?:[:#-]\s*)?\(?\s*$/i;
const FAX_CUE_BEFORE = /(?:^|[\s|/,;])fax\s*(?:[:#-]\s*)?\(?\s*$/i;

export const SIGNATURE_EXCLUDED_WEB_HOSTS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.com.vn',
  'ymail.com',
  'outlook.com',
  'outlook.com.vn',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'zoho.com',
  'mail.com',
  'yandex.com',
  'meet.google.com',
  'calendar.google.com',
  'docs.google.com',
  'drive.google.com',
  'zoom.us',
  'us02web.zoom.us',
  'us04web.zoom.us',
  'us05web.zoom.us',
  'us06web.zoom.us',
  'teams.microsoft.com',
  'teams.live.com',
  'facebook.com',
  'fb.com',
  'm.me',
  'instagram.com',
  'linkedin.com',
  'youtube.com',
  'youtu.be',
  'tiktok.com',
  'zalo.me',
  'oa.zalo.me',
  't.me',
  'telegram.me',
  'wa.me',
  'twitter.com',
  'x.com',
  'calendly.com',
  'cal.com',
]);

export interface SignaturePartyInput {
  id: string;
  kind: 'person' | 'organization';
  name: string;
  email: string | null;
  phone: string | null;
  taxCode: string | null;
  jobTitle: string | null;
  address: string | null;
  website: string | null;
  companyId: string | null;
}

export interface SignatureMessageInput {
  id: string;
  conversationId: string;
  conversationKind: string;
  senderUnverified: boolean;
  externalUserId: string | null;
  body: string;
}

export interface SignatureQuoteInput {
  id: string;
  number: string | null;
  status: string;
  buyerName: string | null;
  buyerTaxCode: string | null;
  buyerAddress: string | null;
  buyerEmail: string | null;
  remarks: string | null;
}

export interface SignatureBookingInput {
  id: string;
  title: string;
  visitorName: string | null;
  email: string | null;
  phone: string | null;
  note: string | null;
}

export interface SignatureOrgCompanyRef {
  id: string;
  name: string;
  email: string | null;
  website: string | null;
  taxCode: string | null;
}

export interface SignatureCandidateDraft {
  field: EnrichmentField;
  source: Extract<EnrichmentSource, 'email_signature' | 'quote' | 'booking'>;
  sourceLabel: string;
  proposedValue: string;
  proposedLabel?: string | undefined;
  createCompany?: boolean | undefined;
}

export interface ExtractSignatureCandidatesInput {
  party: SignaturePartyInput;
  messages: readonly SignatureMessageInput[];
  quotes: readonly SignatureQuoteInput[];
  bookings: readonly SignatureBookingInput[];
  orgCompanies: readonly SignatureOrgCompanyRef[];
  takenTaxCodes: ReadonlySet<string>;
  excludedEmails: readonly string[];
  excludedDomains: readonly string[];
  excludedLocalTokens: readonly string[];
}

export interface SignatureAiSnippetSource {
  id: string;
  sourceKind: 'email_signature' | 'quote' | 'booking';
  label: string;
  text: string;
}

export interface SignatureAiPartySource {
  partyId: string;
  partyKind: 'person' | 'organization';
  partyName: string;
  partyVersion: number;
  currentValues: {
    email: string | null;
    phone: string | null;
    companyId: string | null;
    jobTitle: string | null;
    taxCode: string | null;
    address: string | null;
    website: string | null;
  };
  isFieldHumanVerified: {
    email: boolean;
    phone: boolean;
    company: boolean;
    job_title: boolean;
    tax_code: boolean;
    address: boolean;
    website: boolean;
  };
  missing: {
    email: boolean;
    phone: boolean;
    company: boolean;
    jobTitle: boolean;
    taxCode: boolean;
    address: boolean;
    website: boolean;
  };
  verifiedDomains: string[];
  snippets: SignatureAiSnippetSource[];
}

export interface EnrichmentSignatureAiSourceOutput {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  wordsAllowed: boolean;
  partiesScanned: number;
  parties: SignatureAiPartySource[];
  orgCompanies: SignatureOrgCompanyRef[];
  takenTaxCodes: string[];
  excludedEmails: string[];
  excludedDomains: string[];
  excludedLocalTokens: string[];
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  tab: ' ',
  newline: '\n',
  nbsp: ' ',
  excl: '!',
  quot: '"',
  num: '#',
  dollar: '$',
  percnt: '%',
  amp: '&',
  apos: "'",
  lpar: '(',
  rpar: ')',
  ast: '*',
  midast: '*',
  plus: '+',
  comma: ',',
  hyphen: '-',
  dash: '-',
  period: '.',
  sol: '/',
  colon: ':',
  semi: ';',
  lt: '<',
  equals: '=',
  gt: '>',
  quest: '?',
  commat: '@',
  lsqb: '[',
  lbrack: '[',
  bsol: '\\',
  rsqb: ']',
  rbrack: ']',
  circ: '^',
  hat: '^',
  lowbar: '_',
  underbar: '_',
  grave: '`',
  diacriticalgrave: '`',
  lcub: '{',
  lbrace: '{',
  verbar: '|',
  vert: '|',
  verticalline: '|',
  rcub: '}',
  rbrace: '}',
  tilde: '~',
  ndash: '-',
  mdash: '-',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  hellip: '...',
  shy: '',
  zwj: '',
  zwnj: '',
  lrm: '',
  rlm: '',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:(#[xX][0-9a-fA-F]+|#[0-9]+);?|([a-zA-Z][a-zA-Z0-9]{1,23});)/g, (whole, numBody: string | undefined, namedBody: string | undefined) => {
    const body = numBody ?? namedBody;
    if (!body) return whole;
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_HTML_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

const HIDDEN_RAW_HTML_TAGS = new Set(['script', 'style', 'noscript', 'iframe', 'object', 'title']);
const HIDDEN_NESTED_HTML_TAGS = new Set(['template', 'svg', 'head', 'blockquote']);

const BLOCK_LINE_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'br',
  'caption',
  'center',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'html',
  'legend',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

const TABLE_CELL_TAGS = new Set(['td', 'th']);

type HtmlTagBoundary = {
  end: number;
  isClosing: boolean;
  isDecl: boolean;
  tagName: string;
  selfClosing: boolean;
};

type TagBoundaryState =
  | 'beforeAttrName'
  | 'attrName'
  | 'afterAttrName'
  | 'beforeAttrValue'
  | 'doubleQuoted'
  | 'singleQuoted'
  | 'unquoted'
  | 'afterAttrValueQuoted'
  | 'selfClosingStart';

function isAsciiAlpha(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isHtmlSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function advancePastHtmlComment(input: string, lt: number): number {
  // Support HTML5 empty comment shortcuts <!--> and <!---> as well as --> and --!>.
  if (input.startsWith('<!-->', lt)) return lt + 5;
  if (input.startsWith('<!--->', lt)) return lt + 6;
  const endStd = input.indexOf('-->', lt + 4);
  const endAbrupt = input.indexOf('--!>', lt + 4);
  if (endStd >= 0 && (endAbrupt < 0 || endStd <= endAbrupt)) return endStd + 3;
  if (endAbrupt >= 0) return endAbrupt + 4;
  return input.length;
}

// WHATWG HTML5 quote-aware tag boundary & attribute scanner.
function findHtmlTagBoundary(input: string, lt: number): HtmlTagBoundary | 'not-a-tag' | null {
  const next = input[lt + 1] ?? '';
  if (next === '!' || next === '?') {
    const gt = input.indexOf('>', lt + 2);
    if (gt < 0) return null;
    return { end: gt, isClosing: false, isDecl: true, tagName: '', selfClosing: true };
  }

  let isClosing = false;
  let i = lt + 1;
  if (next === '/') {
    const afterSlash = input[lt + 2] ?? '';
    if (!isAsciiAlpha(afterSlash)) {
      const gt = input.indexOf('>', lt + 2);
      if (gt < 0) return null;
      return { end: gt, isClosing: true, isDecl: true, tagName: '', selfClosing: false };
    }
    isClosing = true;
    i = lt + 2;
  } else if (!isAsciiAlpha(next)) {
    return 'not-a-tag';
  }

  const nameStart = i;
  let tagName = '';
  let state: TagBoundaryState = 'beforeAttrName';
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '>') {
      return {
        end: i,
        isClosing,
        isDecl: false,
        tagName: input.slice(nameStart, i).toLowerCase(),
        selfClosing: false,
      };
    }
    if (ch === '/') {
      tagName = input.slice(nameStart, i).toLowerCase();
      state = 'selfClosingStart';
      i += 1;
      break;
    }
    if (isHtmlSpace(ch)) {
      tagName = input.slice(nameStart, i).toLowerCase();
      state = 'beforeAttrName';
      i += 1;
      break;
    }
    i += 1;
  }
  if (!tagName) return null;

  while (i < input.length) {
    const ch = input[i]!;
    if (state === 'beforeAttrName') {
      if (isHtmlSpace(ch)) {
        i += 1;
      } else if (ch === '/') {
        state = 'selfClosingStart';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        state = 'attrName';
        i += 1;
      }
    } else if (state === 'selfClosingStart') {
      if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: true };
      }
      state = 'beforeAttrName';
    } else if (state === 'attrName') {
      if (isHtmlSpace(ch)) {
        state = 'afterAttrName';
        i += 1;
      } else if (ch === '/') {
        state = 'selfClosingStart';
        i += 1;
      } else if (ch === '=') {
        state = 'beforeAttrValue';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        i += 1;
      }
    } else if (state === 'afterAttrName') {
      if (isHtmlSpace(ch)) {
        i += 1;
      } else if (ch === '/') {
        state = 'selfClosingStart';
        i += 1;
      } else if (ch === '=') {
        state = 'beforeAttrValue';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        state = 'attrName';
      }
    } else if (state === 'beforeAttrValue') {
      if (isHtmlSpace(ch)) {
        i += 1;
      } else if (ch === '"') {
        state = 'doubleQuoted';
        i += 1;
      } else if (ch === "'") {
        state = 'singleQuoted';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        state = 'unquoted';
        i += 1;
      }
    } else if (state === 'doubleQuoted') {
      if (ch === '"') {
        state = 'afterAttrValueQuoted';
      }
      i += 1;
    } else if (state === 'singleQuoted') {
      if (ch === "'") {
        state = 'afterAttrValueQuoted';
      }
      i += 1;
    } else if (state === 'unquoted') {
      if (isHtmlSpace(ch)) {
        state = 'beforeAttrName';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        i += 1;
      }
    } else {
      if (isHtmlSpace(ch)) {
        state = 'beforeAttrName';
        i += 1;
      } else if (ch === '/') {
        state = 'selfClosingStart';
        i += 1;
      } else if (ch === '>') {
        return { end: i, isClosing, isDecl: false, tagName, selfClosing: false };
      } else {
        state = 'beforeAttrName';
      }
    }
  }
  return null;
}

function advancePastRawTextEndTag(input: string, fromPos: number, tagName: string): number {
  let scan = fromPos;
  while (scan < input.length) {
    const closeIdx = input.indexOf('</', scan);
    if (closeIdx < 0) return input.length;
    const candidate = input.slice(closeIdx + 2, closeIdx + 2 + tagName.length).toLowerCase();
    const after = input[closeIdx + 2 + tagName.length] ?? '';
    if (candidate === tagName && (after === '>' || after === '/' || isHtmlSpace(after))) {
      const token = findHtmlTagBoundary(input, closeIdx);
      if (token && token !== 'not-a-tag') return token.end + 1;
      return input.length;
    }
    scan = closeIdx + 2;
  }
  return input.length;
}

function stripHtmlTagsLinear(input: string): string {
  let out = '';
  let pos = 0;
  const skipStack: string[] = [];

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt < 0) {
      if (skipStack.length === 0) out += input.slice(pos);
      break;
    }
    if (lt > pos && skipStack.length === 0) {
      out += input.slice(pos, lt);
    }

    if (input.startsWith('<!--', lt)) {
      pos = advancePastHtmlComment(input, lt);
      continue;
    }

    const token = findHtmlTagBoundary(input, lt);
    if (token === 'not-a-tag') {
      if (skipStack.length === 0) out += '<';
      pos = lt + 1;
      continue;
    }
    if (token === null) {
      if (skipStack.length === 0) out += input.slice(lt);
      break;
    }

    const nextPos = token.end + 1;

    if (!token.isDecl && !token.isClosing && !token.selfClosing && HIDDEN_RAW_HTML_TAGS.has(token.tagName)) {
      if (skipStack.length === 0) out += ' ';
      pos = advancePastRawTextEndTag(input, nextPos, token.tagName);
      continue;
    }

    if (!token.isDecl && HIDDEN_NESTED_HTML_TAGS.has(token.tagName)) {
      if (token.isClosing) {
        const stackIdx = skipStack.lastIndexOf(token.tagName);
        if (stackIdx >= 0) {
          skipStack.length = stackIdx;
          if (skipStack.length === 0) out += ' ';
        }
        pos = nextPos;
        continue;
      }
      if (!token.selfClosing) {
        if (skipStack.length === 0) out += ' ';
        skipStack.push(token.tagName);
        pos = nextPos;
        continue;
      }
      if (skipStack.length === 0) out += ' ';
      pos = nextPos;
      continue;
    }

    if (!token.isDecl && !token.isClosing && token.tagName === 'body' && skipStack.length > 0) {
      const headIdx = skipStack.lastIndexOf('head');
      if (headIdx >= 0) {
        skipStack.length = headIdx;
        if (skipStack.length === 0) out += ' ';
      }
    }

    if (skipStack.length === 0 && !token.isDecl) {
      if (BLOCK_LINE_TAGS.has(token.tagName)) {
        out += '\n';
      } else if (TABLE_CELL_TAGS.has(token.tagName)) {
        out += ' ';
      }
    }
    pos = nextPos;
  }
  return out;
}

export function foldAsciiLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

/** Strips HTML comments, hidden blocks, and quoted `<blockquote>` sections while preserving line boundaries. */
export function stripSignatureHtml(rawBody: string): string {
  const withoutTags = stripHtmlTagsLinear(rawBody);
  const decoded = decodeHtmlEntities(withoutTags)
    .replace(/[\p{Cc}\p{Cf}]/gu, (ch) => (ch === '\n' || ch === '\r' || ch === '\t' ? ch : ''))
    .replace(/\r\n?/g, '\n');
  return decoded
    .split('\n')
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n')
    .trim();
}

/** Strips quoted email thread tails (e.g. `On ... wrote:`, `Vào ... đã viết:`, `From:/Sent:`, `>` quotes). */
export function stripEmailQuotedTail(plainText: string): string {
  const lines = plainText.split('\n');
  let cutIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '') continue;
    if (
      /^-{3,}\s*(?:Original Message|Forwarded message)\s*-{3,}$/i.test(trimmed) ||
      /^_{10,}$/.test(trimmed)
    ) {
      cutIndex = i;
      break;
    }
    const folded = foldAsciiLower(trimmed).replace(/\s+/g, ' ');
    if (
      trimmed.length <= 240 &&
      ((folded.startsWith('on ') && (folded.endsWith('wrote:') || folded.endsWith('wrote'))) ||
        (folded.startsWith('vao ') && (folded.endsWith('da viet:') || folded.endsWith('viet:'))))
    ) {
      cutIndex = i;
      break;
    }
    if (
      i + 1 < lines.length &&
      trimmed.length <= 200 &&
      (folded.startsWith('on ') || folded.startsWith('vao ')) &&
      foldAsciiLower(lines[i + 1]!.trim()).endsWith('wrote:')
    ) {
      cutIndex = i;
      break;
    }
    if (trimmed.length <= 200 && /^(?:from|từ|tu)\s*:/i.test(trimmed)) {
      const lookahead = lines
        .slice(i + 1, i + 4)
        .map((line) => foldAsciiLower(line.trim()))
        .join('\n');
      if (/^(?:sent|date|to|subject|cc|gui|da gui|gui luc|ngay|den|toi|chu de)\s*:/m.test(lookahead)) {
        cutIndex = i;
        break;
      }
    }
    if (i > 0 && trimmed.startsWith('>') && !trimmed.startsWith('>>>')) {
      const nextTrimmed = lines[i + 1]?.trim() ?? '';
      if ((nextTrimmed.startsWith('>') && !nextTrimmed.startsWith('>>>')) || nextTrimmed === '') {
        cutIndex = i;
        break;
      }
    }
  }
  const kept = cutIndex >= 0 ? lines.slice(0, cutIndex) : lines;
  return kept
    .filter((line) => {
      const t = line.trim();
      return t.startsWith('>>>') || !t.startsWith('>');
    })
    .join('\n')
    .trim();
}

function cleanOneLine(raw: string, maxLen: number): string | null {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen).trim() || null;
}

const CLOSING_SALUTATION_RE =
  /^(?:tran trong(?: cam on)?|kinh thu|than men|than ai|xin cam on|cam on|best regards?|kind regards?|warm regards?|regards|sincerely|yours sincerely|thanks(?: &| and)? regards?|thank you|cheers|best)[,!.: ]*$/i;

const SIGNATURE_DELIMITER_RE = /^(?:-{2,40}|_{3,40}|={3,40})$/;

const SIGNATURE_CUE_LINE_RE =
  /(?:@|https?:\/\/|www\.|(?<![\d+])(?:\+?84|0)(?:[ .()-]?\d){8,10}\b|\bmst\b|mã\s*số\s*thuế|ma\s*so\s*thue|\b(?:sđt|sdt|đt|tel|phone|hotline|zalo|mobile|fax|email|web|website|địa\s*chỉ|dia\s*chi|đ\/c|chức\s*danh|chức\s*vụ|title|position|công\s*ty|cong\s*ty|tnhh|cổ\s*phần|co\s*phan|co\.,?\s*ltd|jsc|ltd|inc\.?|llc)\b|\|)/i;

const GREETING_OR_PROSE_START_RE =
  /^(?:chào|kính\s*gửi|hi\b|hello\b|dear\b|em\b|anh\b|chị\b|tôi\b|vui\s*lòng|nhờ\b|xin\b)/i;

/** Isolates trailing signature lines from an email or direct message body after HTML & quote stripping. */
export function extractSignatureLines(plainText: string): string[] {
  const lines = plainText
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const tailWindow = lines.slice(-25);

  // 1. Standard signature delimiter near the bottom (`--`, `---`, `___`).
  for (let i = tailWindow.length - 1; i >= 0; i -= 1) {
    if (SIGNATURE_DELIMITER_RE.test(tailWindow[i]!)) {
      const after = tailWindow.slice(i + 1);
      if (after.length > 0 && after.length <= 15) {
        return after;
      }
    }
  }

  // 2. Closing salutation line (`Trân trọng`, `Best regards`, `Regards`, etc.) followed by signature lines.
  for (let i = tailWindow.length - 2; i >= 0; i -= 1) {
    const folded = foldAsciiLower(tailWindow[i]!).replace(/\s+/g, ' ');
    if (folded.length <= 45 && CLOSING_SALUTATION_RE.test(folded)) {
      const after = tailWindow.slice(i + 1);
      if (after.length > 0 && after.length <= 15) {
        return after;
      }
    }
  }

  // 3. Trailing run of signature-like contact-card lines (must contain >= 2 cue lines or 1 labeled line).
  const collected: string[] = [];
  for (let i = tailWindow.length - 1; i >= 0 && collected.length < 10; i -= 1) {
    const line = tailWindow[i]!;
    if (line.length > 180) break;
    if (SIGNATURE_CUE_LINE_RE.test(line)) {
      collected.unshift(line);
      continue;
    }
    // Allow 1 short preceding line (person name or unlabeled title) immediately above collected signature lines.
    if (
      collected.length > 0 &&
      line.length <= 60 &&
      !/[.!?]$/.test(line) &&
      !GREETING_OR_PROSE_START_RE.test(line)
    ) {
      collected.unshift(line);
      break;
    }
    break;
  }
  return collected.length >= 2 ? collected : [];
}

function splitMultiFieldSegments(line: string): string[] {
  // Split on `|`, `•`, `·`, `¦`, and spaced ` // ` without breaking `https://`.
  const primary = line
    .replace(/ • | · /g, ' | ')
    .replace(/[\u2022\u00B7\u00A6]/g, '|')
    .replace(/\s+\/\/\s+/g, '|')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const part of primary) {
    // Split `"Tel: ... / Fax: ..."` or `"Mobile: ... / Email: ..."` when right side starts with a known field label.
    const slashSplit = part.split(/\s+\/\s+(?=(?:tel|phone|hotline|fax|email|e-mail|web|website|sđt|sdt|đt|mst|địa\s*chỉ|đ\/c|zalo|mobile|di\s*động)\s*[:#-])/i);
    for (const seg of slashSplit) {
      const cleaned = seg.trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function isEmailValid(
  raw: string | null | undefined,
  excludedEmails: ReadonlySet<string>,
  excludedDomains: ReadonlySet<string>,
  excludedLocalTokens: readonly string[],
): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().toLowerCase();
  while (trimmed.endsWith('.')) trimmed = trimmed.slice(0, -1);
  if (!trimmed || trimmed.startsWith('erased:') || trimmed.length > EMAIL_MAX_LENGTH || trimmed.includes('..')) return null;
  if (!EMAIL_STRICT_RE.test(trimmed)) return null;
  const at = trimmed.lastIndexOf('@');
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (!/\.[a-z]{2,}$/.test(domain)) return null;
  if (!z.email().safeParse(trimmed).success) return null;
  if (excludedEmails.has(trimmed) || excludedDomains.has(domain)) return null;
  if (excludedLocalTokens.some((tok) => local === tok || local.startsWith(`${tok}+`))) return null;
  return trimmed;
}

function isExcludedWebHost(url: string, excludedDomains: ReadonlySet<string>): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const bare = host.startsWith('www.') ? host.slice(4) : host;
    if (excludedDomains.has(host) || excludedDomains.has(bare)) return true;
    if (SIGNATURE_EXCLUDED_WEB_HOSTS.has(host) || SIGNATURE_EXCLUDED_WEB_HOSTS.has(bare)) return true;
    if (bare.endsWith('.zoom.us') || bare.endsWith('.teams.microsoft.com')) return true;
    return false;
  } catch {
    return true;
  }
}

function extractFirstEmail(
  text: string,
  excludedEmails: ReadonlySet<string>,
  excludedDomains: ReadonlySet<string>,
  excludedLocalTokens: readonly string[],
): string | null {
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at < 0) break;
    let start = at;
    while (start > 0 && /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]/.test(text[start - 1]!)) start -= 1;
    let end = at + 1;
    while (end < text.length && /[A-Za-z0-9.-]/.test(text[end]!)) end += 1;
    cursor = Math.max(at + 1, end);
    if (start === at || end <= at + 1) continue;
    const candidate = isEmailValid(text.slice(start, end), excludedEmails, excludedDomains, excludedLocalTokens);
    if (candidate) return candidate;
  }
  return null;
}

const LABELED_PHONE_RE =
  /(?:sđt|sdt|đt|tel|telephone|phone|hotline|zalo|mobile|cell|di\s*động|didong|call|lh|liên\s*hệ)\s*(?:[:#-]\s*)?\(?\s*(\+?[0-9][0-9 ().-]{6,22}\d)/gi;

function extractFirstPhone(lines: readonly string[]): { value: string; excerpt: string } | null {
  for (const line of lines) {
    for (const seg of splitMultiFieldSegments(line)) {
      for (const match of seg.matchAll(PHONE_DIGITS_IN_TEXT)) {
        const raw = match[0];
        const idx = match.index ?? 0;
        const end = idx + raw.length;
        if (/^-\d{3}(?!\d)/.test(seg.slice(end, end + 5))) continue;
        const before = seg.slice(Math.max(0, idx - 32), idx);
        if (FAX_CUE_BEFORE.test(before)) continue;
        if (TAX_CUE_BEFORE.test(before) && !PHONE_CUE_BEFORE.test(before)) continue;
        if (YEAR_GROUP_RE.test(raw)) continue;
        const key = phoneKey(raw);
        if (key && PHONE_PATTERN.test(key) && key.length >= 9 && key.length <= 15 && !/^\d{12}$/.test(key)) {
          const hasPhoneCue = PHONE_CUE_BEFORE.test(before);
          // Without an explicit phone label, reject retired 01x / 030 / 031 / 04x / 06x patterns (often bare MST numbers).
          if (!hasPhoneCue && !(VN_MOBILE_PREFIX.test(key) && key.length === 10) && !/^02\d{9}$/.test(key)) {
            continue;
          }
          return { value: key, excerpt: cleanOneLine(seg, 120) ?? key };
        }
      }
      // Labeled landline / international phone (e.g. `Tel: (028) 3822 1111` or `Phone: +65 6123 4567`).
      for (const m of seg.matchAll(LABELED_PHONE_RE)) {
        const raw = m[1] ?? '';
        const idx = m.index ?? 0;
        const before = seg.slice(Math.max(0, idx - 20), idx);
        if (FAX_CUE_BEFORE.test(before) || YEAR_GROUP_RE.test(raw)) continue;
        const key = phoneKey(raw);
        if (key && PHONE_PATTERN.test(key) && key.length >= 8 && key.length <= 15 && !/^\d{12}$/.test(key)) {
          return { value: key, excerpt: cleanOneLine(seg, 120) ?? key };
        }
      }
    }
  }
  return null;
}

const HTTP_URL_RE = /\bhttps?:\/\/[^\s<>"{}|\\^`[\]]+/gi;
const WWW_OR_LABELED_WEB_RE =
  /(?:(?:web(?:site)?|url|homepage|trang\s*chủ)\s*[:#-]\s*(?:https?:\/\/)?|(?<![@\w.-])www\.)([a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"{}|\\^`[\]]*)?)/gi;

function extractFirstWebsite(
  lines: readonly string[],
  excludedDomains: ReadonlySet<string>,
): { value: string; excerpt: string } | null {
  for (const line of lines) {
    for (const seg of splitMultiFieldSegments(line)) {
      for (const m of seg.matchAll(HTTP_URL_RE)) {
        let rawUrl = m[0];
        while (rawUrl.length > 8 && /[.,;:!?)'"\]]/.test(rawUrl[rawUrl.length - 1]!)) {
          rawUrl = rawUrl.slice(0, -1);
        }
        const normalized = normalizePartyWebsite(rawUrl);
        if (normalized && !isExcludedWebHost(normalized, excludedDomains)) {
          return { value: normalized, excerpt: cleanOneLine(seg, 120) ?? normalized };
        }
      }
      for (const m of seg.matchAll(WWW_OR_LABELED_WEB_RE)) {
        let hostAndPath = (m[1] ?? '').trim();
        while (hostAndPath.length > 4 && /[.,;:!?)'"\]]/.test(hostAndPath[hostAndPath.length - 1]!)) {
          hostAndPath = hostAndPath.slice(0, -1);
        }
        if (!hostAndPath || hostAndPath.includes('@')) continue;
        const candidateUrl = m[0].toLowerCase().includes('www.') && !hostAndPath.startsWith('www.')
          ? `https://www.${hostAndPath}`
          : `https://${hostAndPath}`;
        const normalized = normalizePartyWebsite(candidateUrl);
        if (normalized && !isExcludedWebHost(normalized, excludedDomains)) {
          return { value: normalized, excerpt: cleanOneLine(seg, 120) ?? normalized };
        }
      }
    }
  }
  return null;
}

const LABELED_TITLE_RE =
  /^(?:chức\s*danh|chuc\s*danh|chức\s*vụ|chuc\s*vu|vị\s*trí|vi\s*tri|job\s*title|title|position|role)\s*[:#-]\s*(.+)$/i;

const TITLE_KEYWORDS_FOLDED_RE =
  /\b(?:tong giam doc|pho tong giam doc|pho giam doc|giam doc|truong phong|pho phong|truong nhom|pho nhom|truong ban|quan ly|chuyen vien|ke toan truong|ke toan|nhan vien|ky su|tu van vien|thu ky|tro ly|dieu hanh|sang lap|dong sang lap|chu tich|pho chu tich|ceo|cfo|cto|coo|cmo|vp|vice president|president|managing director|executive director|director|head of|manager|team lead|lead|supervisor|specialist|coordinator|consultant|engineer|accountant|executive|officer|representative|assistant|founder|co-founder)\b/i;

const COMPANY_KEYWORDS_FOLDED_RE =
  /\b(?:cong ty|cty|tnhh|co phan|doanh nghiep tu nhan|hop tac xa|tap doan|co\.,?\s*ltd|limited|jsc|inc\.?|corp\.?|corporation|llc|pte\.?\s*ltd|gmbh)\b/i;

function normalizeJobTitleCandidate(raw: string, partyName: string): string | null {
  const cleaned = cleanOneLine(raw, PARTY_JOB_TITLE_MAX_LENGTH);
  if (!cleaned || cleaned.length < 2) return null;
  if (cleaned.includes('@') || /https?:\/\/|www\./i.test(cleaned)) return null;
  if (/\d{7,}/.test(cleaned)) return null;
  if (TAX_CUE_BEFORE.test(cleaned) || PHONE_CUE_BEFORE.test(cleaned)) return null;
  const folded = foldAsciiLower(cleaned);
  if (folded === foldAsciiLower(partyName)) return null;
  if (CLOSING_SALUTATION_RE.test(folded)) return null;
  if (COMPANY_KEYWORDS_FOLDED_RE.test(folded) && !TITLE_KEYWORDS_FOLDED_RE.test(folded)) return null;
  const normalized = normalizePartyJobTitle(cleaned);
  return normalized ?? null;
}

const LABELED_COMPANY_RE =
  /^(?:công\s*ty|cong\s*ty|đơn\s*vị|don\s*vi|doanh\s*nghiệp|doanh\s*nghiep|tổ\s*chức|to\s*chuc|organization|organisation|company|firm)\s*[:#-]\s*(.+)$/i;

function cleanCompanyCandidate(raw: string, partyName: string): string | null {
  let cleaned = cleanOneLine(raw, COMPANY_NAME_MAX_LENGTH);
  if (!cleaned || cleaned.length < 2) return null;
  // Strip trailing inline MST / Phone suffixes when present on same segment.
  cleaned = cleaned
    .replace(/\s*[,;-]\s*(?:mst|mã\s*số\s*thuế|tax\s*(?:code|id)|sđt|tel|phone|hotline|web|website)\b.*$/i, '')
    .trim();
  if (!cleaned || cleaned.length < 2) return null;
  if (cleaned.includes('@') || /https?:\/\/|www\./i.test(cleaned)) return null;
  if (/^\+?\d[\d .-]{6,}$/.test(cleaned)) return null;
  const folded = foldAsciiLower(cleaned);
  if (folded === foldAsciiLower(partyName)) return null;
  if (CLOSING_SALUTATION_RE.test(folded)) return null;
  return cleaned;
}

/** Returns true when a company candidate carries explicit Vietnamese or English enterprise legal/structure cues. */
export function hasCorporateNameCue(name: string): boolean {
  return COMPANY_KEYWORDS_FOLDED_RE.test(foldAsciiLower(name));
}

function splitTitleCompanyPair(seg: string): { titlePart: string | null; companyPart: string | null } {
  const dashParts = seg.split(/\s+[-\u2013]\s+/);
  if (dashParts.length !== 2) return { titlePart: null, companyPart: null };
  const left = dashParts[0]!.trim();
  const right = dashParts[1]!.trim();
  const leftFold = foldAsciiLower(left);
  const rightFold = foldAsciiLower(right);
  if (TITLE_KEYWORDS_FOLDED_RE.test(leftFold) && !COMPANY_KEYWORDS_FOLDED_RE.test(leftFold) && COMPANY_KEYWORDS_FOLDED_RE.test(rightFold)) {
    return { titlePart: left, companyPart: right };
  }
  if (COMPANY_KEYWORDS_FOLDED_RE.test(leftFold) && TITLE_KEYWORDS_FOLDED_RE.test(rightFold) && !COMPANY_KEYWORDS_FOLDED_RE.test(rightFold)) {
    return { titlePart: right, companyPart: left };
  }
  if (TITLE_KEYWORDS_FOLDED_RE.test(rightFold) && !COMPANY_KEYWORDS_FOLDED_RE.test(rightFold) && left.length <= 50) {
    return { titlePart: right, companyPart: null };
  }
  return { titlePart: null, companyPart: null };
}

function extractJobTitleFromSignature(lines: readonly string[], partyName: string): { value: string; excerpt: string } | null {
  for (const line of lines) {
    for (const seg of splitMultiFieldSegments(line)) {
      const labeled = LABELED_TITLE_RE.exec(seg);
      if (labeled) {
        const val = normalizeJobTitleCandidate(labeled[1]!, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
      const pair = splitTitleCompanyPair(seg);
      if (pair.titlePart) {
        const val = normalizeJobTitleCandidate(pair.titlePart, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
      const folded = foldAsciiLower(seg);
      if (TITLE_KEYWORDS_FOLDED_RE.test(folded) && !COMPANY_KEYWORDS_FOLDED_RE.test(folded)) {
        const val = normalizeJobTitleCandidate(seg, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
    }
  }
  return null;
}

function extractCompanyNameFromLines(
  lines: readonly string[],
  partyName: string,
  requireLabel: boolean,
): { value: string; excerpt: string } | null {
  for (const line of lines) {
    for (const seg of splitMultiFieldSegments(line)) {
      const labeled = LABELED_COMPANY_RE.exec(seg);
      if (labeled) {
        const val = cleanCompanyCandidate(labeled[1]!, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
      const pair = splitTitleCompanyPair(seg);
      if (pair.companyPart) {
        const val = cleanCompanyCandidate(pair.companyPart, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
      if (!requireLabel && COMPANY_KEYWORDS_FOLDED_RE.test(foldAsciiLower(seg))) {
        const val = cleanCompanyCandidate(seg, partyName);
        if (val) return { value: val, excerpt: cleanOneLine(seg, 120) ?? val };
      }
    }
  }
  return null;
}

const LABELED_ADDRESS_RE =
  /^(?:địa\s*chỉ|dia\s*chi|đ\/c|d\/c|trụ\s*sở(?:\s*chính)?|tru\s*so(?:\s*chinh)?|văn\s*phòng|van\s*phong|vpgd|address|addr|office(?:\s*address)?|location)\s*[:#-]\s*(.+)$/i;

const ADDRESS_ADMIN_MARKERS_RE =
  /\b(?:phuong|xa|thi tran|quan|huyen|thanh pho|tinh|viet nam|vietnam|ha noi|hanoi|ho chi minh|tphcm|tp\.?hcm|da nang|hai phong|can tho|binh duong|dong nai|ward|district|city|street|road|avenue|tower|building|floor|tang|lau|toa nha|duong|pho|so nha)\b/i;

const ADDRESS_CONTINUATION_STOP_RE =
  /(?:@|https?:\/\/|www\.|^\+?\d[\d .-]{7,}$|^(?:sđt|sdt|đt|tel|phone|hotline|fax|email|web|website|mst|mã\s*số\s*thuế)\s*[:#-])/i;

function cleanAddressCandidate(raw: string): string | null {
  const cleaned = cleanOneLine(raw, ADDRESS_MAX_LENGTH);
  if (!cleaned || cleaned.length < 8) return null;
  if (cleaned.includes('@') || /https?:\/\/|www\./i.test(cleaned)) return null;
  return cleaned;
}

function extractAddressFromLines(
  lines: readonly string[],
  allowUnlabeled: boolean,
): { value: string; excerpt: string } | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (const seg of splitMultiFieldSegments(line)) {
      const labeled = LABELED_ADDRESS_RE.exec(seg);
      if (labeled) {
        let candidate = labeled[1]!.trim();
        // Append immediate next line if it continues a multi-line signature address.
        if (splitMultiFieldSegments(line).length === 1 && i + 1 < lines.length) {
          const nextLine = lines[i + 1]!;
          if (
            !ADDRESS_CONTINUATION_STOP_RE.test(nextLine) &&
            nextLine.length <= 120 &&
            ADDRESS_ADMIN_MARKERS_RE.test(foldAsciiLower(nextLine))
          ) {
            candidate = `${candidate}, ${nextLine}`;
          }
        }
        const cleaned = cleanAddressCandidate(candidate);
        if (cleaned) return { value: cleaned, excerpt: cleanOneLine(cleaned, 120) ?? cleaned };
      }
    }
    if (allowUnlabeled) {
      for (const seg of splitMultiFieldSegments(line)) {
        if (LABELED_TITLE_RE.test(seg) || LABELED_COMPANY_RE.test(seg)) continue;
        if (ADDRESS_CONTINUATION_STOP_RE.test(seg)) continue;
        const folded = foldAsciiLower(seg);
        if (
          /\d/.test(folded) &&
          ADDRESS_ADMIN_MARKERS_RE.test(folded) &&
          (/(?:,\s*[^,]+){1,}/.test(seg) || /\b(?:tang|lau|so|duong|phuong|quan|ward|district|floor|street)\b/i.test(folded))
        ) {
          const cleaned = cleanAddressCandidate(seg);
          if (cleaned) return { value: cleaned, excerpt: cleanOneLine(cleaned, 120) ?? cleaned };
        }
      }
    }
  }
  return null;
}

function extractEnterpriseOrLabeledTaxCode(
  lines: readonly string[],
  takenTaxCodes: ReadonlySet<string>,
  ownTaxCode: string | null,
): { hintTaxCode: string | null; candidate: { value: string; excerpt: string } | null } {
  let hintTaxCode: string | null = null;
  for (const line of lines) {
    for (const seg of splitMultiFieldSegments(line)) {
      for (const code of taxCodesIn(seg)) {
        if (code.length !== 10 && !code.includes('-')) continue;
        const pattern = new RegExp(`(?<![\\w.-])${code.replace('-', '-?')}(?!\\w|\\.\\d)`);
        const match = pattern.exec(seg);
        const idx = match?.index ?? 0;
        const before = seg.slice(Math.max(0, idx - 32), idx);
        const hasBranch = code.includes('-');
        const hasTaxCue = TAX_CUE_BEFORE.test(before);
        const hasPhoneCue = PHONE_CUE_BEFORE.test(before);
        if (!hasBranch && (!hasTaxCue || (hasPhoneCue && !hasTaxCue))) continue;
        if (!hasBranch && VN_MOBILE_PREFIX.test(code) && !hasTaxCue) continue;
        hintTaxCode ??= code;
        if (code === ownTaxCode || takenTaxCodes.has(code)) continue;
        return {
          hintTaxCode,
          candidate: { value: code, excerpt: cleanOneLine(seg, 120) ?? `MST ${code}` },
        };
      }
    }
  }
  return { hintTaxCode, candidate: null };
}

export function foldCompanyKey(name: string): string {
  return foldAsciiLower(name)
    .replace(/[.,;:'"&()/\\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function coreCompanyKey(name: string): string {
  return foldCompanyKey(name)
    .replace(
      /\b(?:cong ty|cty|trach nhiem huu han|tnhh|mot thanh vien|mtv|co phan|cp|thuong mai|dich vu|tm|dv|co|ltd|limited|jsc|inc|corp|corporation|llc)\b/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Matches an extracted company name, website domain, or enterprise MST unambiguously against org companies. */
export function matchOrgCompanyRef(
  params: {
    companyName?: string | null;
    taxCode?: string | null;
    website?: string | null;
    email?: string | null;
    excludedDomains: ReadonlySet<string>;
  },
  orgCompanies: readonly SignatureOrgCompanyRef[],
): SignatureOrgCompanyRef | null {
  if (params.taxCode && isEnterpriseTaxCode(params.taxCode)) {
    const base = params.taxCode.slice(0, 10);
    const byTax = orgCompanies.filter((c) => {
      const cTax = c.taxCode ? normalizeTaxCode(c.taxCode) : null;
      return isEnterpriseTaxCode(cTax) && cTax.slice(0, 10) === base;
    });
    if (byTax.length === 1) return byTax[0]!;
  }

  const candidateDomains = new Set<string>();
  if (params.website) {
    try {
      const host = new URL(params.website).hostname.toLowerCase().replace(/^www\./, '');
      if (host && !params.excludedDomains.has(host) && !SIGNATURE_EXCLUDED_WEB_HOSTS.has(host)) {
        candidateDomains.add(host);
      }
    } catch {
      // ignore invalid URL
    }
  }
  const eDomain = domainOfEmail(params.email ?? null, params.excludedDomains);
  if (eDomain) {
    candidateDomains.add(eDomain);
  }
  if (candidateDomains.size > 0) {
    const byDomain = orgCompanies.filter((c) => {
      const ce = domainOfEmail(c.email, params.excludedDomains);
      let cw: string | null = null;
      if (c.website) {
        try {
          const host = new URL(c.website).hostname.toLowerCase().replace(/^www\./, '');
          if (host && !params.excludedDomains.has(host) && !SIGNATURE_EXCLUDED_WEB_HOSTS.has(host)) {
            cw = host;
          }
        } catch {
          cw = null;
        }
      }
      return (ce !== null && candidateDomains.has(ce)) || (cw !== null && candidateDomains.has(cw));
    });
    if (byDomain.length === 1) return byDomain[0]!;
  }

  if (params.companyName) {
    const targetFold = foldCompanyKey(params.companyName);
    if (targetFold.length >= 3) {
      const exact = orgCompanies.filter((c) => foldCompanyKey(c.name) === targetFold);
      if (exact.length === 1) return exact[0]!;
    }
    const targetCore = coreCompanyKey(params.companyName);
    if (targetCore.length >= 4) {
      const byCore = orgCompanies.filter((c) => coreCompanyKey(c.name) === targetCore);
      if (byCore.length === 1) return byCore[0]!;
    }
  }

  return null;
}

function domainOfEmail(email: string | null | undefined, excludedDomains: ReadonlySet<string>): string | null {
  const domain = emailDomainOf(email ?? null);
  if (!domain || excludedDomains.has(domain) || SIGNATURE_EXCLUDED_WEB_HOSTS.has(domain)) return null;
  return domain;
}

/** Pure deterministic extractor across email signatures, confirmed quotes, and confirmed bookings (#9547). */
export function extractDeterministicSignatureCandidates(
  input: ExtractSignatureCandidatesInput,
): SignatureCandidateDraft[] {
  const { party } = input;
  const need = {
    email: !party.email || party.email.trim() === '',
    phone: !party.phone || party.phone.trim() === '',
    company: party.kind === 'person' && party.companyId === null,
    job_title: party.kind === 'person' && (!party.jobTitle || party.jobTitle.trim() === ''),
    tax_code: !party.taxCode || party.taxCode.trim() === '',
    address: !party.address || party.address.trim() === '',
    website: !party.website || party.website.trim() === '',
  };

  const excludedEmails = new Set(input.excludedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const excludedDomains = new Set(input.excludedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean));
  const excludedLocalTokens = input.excludedLocalTokens.map((t) => t.trim().toLowerCase()).filter(Boolean);

  const byField = new Map<EnrichmentField, SignatureCandidateDraft>();
  const record = (draft: SignatureCandidateDraft) => {
    if (!need[draft.field]) return;
    if (byField.has(draft.field)) return;
    byField.set(draft.field, draft);
  };

  // Track company signals found even when company matched or unlinked so we can match against orgCompanies.
  let extractedCompanyHint: {
    name: string;
    source: 'quote' | 'booking' | 'email_signature';
    label: string;
    allowCreate: boolean;
  } | null = null;
  let extractedTaxHint: string | null = party.taxCode;
  let extractedWebsiteHint: string | null = party.website;
  // Separate document/signature emails (for website derivation) from stored party.email (company match only).
  let docOrSigEmailHint: { email: string; source: 'quote' | 'booking' | 'email_signature' } | null = null;
  let companyMatchEmailHint: string | null = party.email;

  // 1. Confirmed / active quotes (highest structured document signal).
  for (const quote of input.quotes) {
    const labelBase = quote.number ? `BG ${quote.number}` : 'Báo giá';

    const buyerEmail = isEmailValid(quote.buyerEmail, excludedEmails, excludedDomains, excludedLocalTokens);
    if (buyerEmail) {
      docOrSigEmailHint ??= { email: buyerEmail, source: 'quote' };
      companyMatchEmailHint ??= buyerEmail;
      record({
        field: 'email',
        source: 'quote',
        sourceLabel: `${labelBase}: ${buyerEmail}`,
        proposedValue: buyerEmail,
      });
    }

    const buyerTax = quote.buyerTaxCode ? normalizeTaxCode(quote.buyerTaxCode) : null;
    if (buyerTax && !input.takenTaxCodes.has(buyerTax)) {
      extractedTaxHint ??= buyerTax;
      record({
        field: 'tax_code',
        source: 'quote',
        sourceLabel: `${labelBase} · MST ${buyerTax}`,
        proposedValue: buyerTax,
      });
    } else if (buyerTax) {
      extractedTaxHint ??= buyerTax;
    }

    if (quote.buyerAddress) {
      const addr = cleanAddressCandidate(quote.buyerAddress);
      if (addr) {
        record({
          field: 'address',
          source: 'quote',
          sourceLabel: `${labelBase}: ${cleanOneLine(addr, 100) ?? addr}`,
          proposedValue: addr,
        });
      }
    }

    if (party.kind === 'person' && quote.buyerName) {
      const buyerCo = cleanCompanyCandidate(quote.buyerName, party.name);
      if (buyerCo && !extractedCompanyHint) {
        const hasCue = hasCorporateNameCue(buyerCo);
        const targetFold = foldCompanyKey(buyerCo);
        const matchesExistingByName =
          !hasCue && targetFold.length >= 3 && input.orgCompanies.some((c) => foldCompanyKey(c.name) === targetFold);
        if (hasCue || matchesExistingByName) {
          extractedCompanyHint = {
            name: buyerCo,
            source: 'quote',
            label: `${labelBase}: ${buyerCo}`,
            allowCreate: hasCue,
          };
        }
      }
    }

    if (quote.remarks) {
      const remarkLines = stripSignatureHtml(quote.remarks)
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (remarkLines.length > 0) {
        const remarkEmail = extractFirstEmail(remarkLines.join('\n'), excludedEmails, excludedDomains, excludedLocalTokens);
        if (remarkEmail) {
          docOrSigEmailHint ??= { email: remarkEmail, source: 'quote' };
          companyMatchEmailHint ??= remarkEmail;
          record({ field: 'email', source: 'quote', sourceLabel: `${labelBase}: ${remarkEmail}`, proposedValue: remarkEmail });
        }
        const remarkPhone = extractFirstPhone(remarkLines);
        if (remarkPhone) {
          record({ field: 'phone', source: 'quote', sourceLabel: `${labelBase}: ${remarkPhone.excerpt}`, proposedValue: remarkPhone.value });
        }
        const remarkSite = extractFirstWebsite(remarkLines, excludedDomains);
        if (remarkSite) {
          extractedWebsiteHint ??= remarkSite.value;
          record({ field: 'website', source: 'quote', sourceLabel: `${labelBase}: ${remarkSite.excerpt}`, proposedValue: remarkSite.value });
        }
        const remarkTax = extractEnterpriseOrLabeledTaxCode(remarkLines, input.takenTaxCodes, party.taxCode);
        if (remarkTax.hintTaxCode) extractedTaxHint ??= remarkTax.hintTaxCode;
        if (remarkTax.candidate) {
          record({ field: 'tax_code', source: 'quote', sourceLabel: `${labelBase}: ${remarkTax.candidate.excerpt}`, proposedValue: remarkTax.candidate.value });
        }
        const remarkAddr = extractAddressFromLines(remarkLines, false);
        if (remarkAddr) {
          record({ field: 'address', source: 'quote', sourceLabel: `${labelBase}: ${remarkAddr.excerpt}`, proposedValue: remarkAddr.value });
        }
        const remarkCo = extractCompanyNameFromLines(remarkLines, party.name, true);
        if (remarkCo && !extractedCompanyHint) {
          extractedCompanyHint = {
            name: remarkCo.value,
            source: 'quote',
            label: `${labelBase}: ${remarkCo.excerpt}`,
            allowCreate: true,
          };
        }
      }
    }
  }

  // 2. Confirmed bookings + structured fields in booking.note.
  for (const booking of input.bookings) {
    const bPrefix = cleanOneLine(booking.title, 60) || 'Lịch hẹn';
    const bEmail = isEmailValid(booking.email, excludedEmails, excludedDomains, excludedLocalTokens);
    if (bEmail) {
      docOrSigEmailHint ??= { email: bEmail, source: 'booking' };
      companyMatchEmailHint ??= bEmail;
      record({
        field: 'email',
        source: 'booking',
        sourceLabel: `${bPrefix}: ${bEmail}`,
        proposedValue: bEmail,
      });
    }
    if (booking.phone) {
      const bPhone = phoneKey(booking.phone);
      if (bPhone && PHONE_PATTERN.test(bPhone) && bPhone.length >= 7 && bPhone.length <= 30) {
        record({
          field: 'phone',
          source: 'booking',
          sourceLabel: `${bPrefix}: ${booking.phone.trim()}`,
          proposedValue: bPhone,
        });
      }
    }
    if (booking.note) {
      const noteLines = stripSignatureHtml(booking.note)
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (noteLines.length > 0) {
        const nEmail = extractFirstEmail(noteLines.join('\n'), excludedEmails, excludedDomains, excludedLocalTokens);
        if (nEmail) {
          docOrSigEmailHint ??= { email: nEmail, source: 'booking' };
          companyMatchEmailHint ??= nEmail;
          record({ field: 'email', source: 'booking', sourceLabel: nEmail, proposedValue: nEmail });
        }
        const nPhone = extractFirstPhone(noteLines);
        if (nPhone) {
          record({ field: 'phone', source: 'booking', sourceLabel: nPhone.excerpt, proposedValue: nPhone.value });
        }
        const nTitle = extractJobTitleFromSignature(noteLines, party.name);
        if (nTitle) {
          record({ field: 'job_title', source: 'booking', sourceLabel: nTitle.excerpt, proposedValue: nTitle.value });
        }
        const nSite = extractFirstWebsite(noteLines, excludedDomains);
        if (nSite) {
          extractedWebsiteHint ??= nSite.value;
          record({ field: 'website', source: 'booking', sourceLabel: nSite.excerpt, proposedValue: nSite.value });
        }
        const nTax = extractEnterpriseOrLabeledTaxCode(noteLines, input.takenTaxCodes, party.taxCode);
        if (nTax.hintTaxCode) extractedTaxHint ??= nTax.hintTaxCode;
        if (nTax.candidate) {
          record({ field: 'tax_code', source: 'booking', sourceLabel: nTax.candidate.excerpt, proposedValue: nTax.candidate.value });
        }
        const nAddr = extractAddressFromLines(noteLines, false);
        if (nAddr) {
          record({ field: 'address', source: 'booking', sourceLabel: nAddr.excerpt, proposedValue: nAddr.value });
        }
        const nCo = extractCompanyNameFromLines(noteLines, party.name, true);
        if (nCo && !extractedCompanyHint) {
          extractedCompanyHint = { name: nCo.value, source: 'booking', label: nCo.excerpt, allowCreate: true };
        }
      }
    }
  }

  // 3. Inbound email signatures (and explicit signature blocks in inbound messages).
  for (const msg of input.messages) {
    const plain = stripEmailQuotedTail(stripSignatureHtml(msg.body));
    if (!plain) continue;
    const sigLines = extractSignatureLines(plain);
    const isEmailMsg = msg.conversationKind === 'email';
    const sourceKind = 'email_signature' as const;

    // When an email has verified sender domain, derive corporate website if still missing after explicit URLs.
    if (isEmailMsg && !msg.senderUnverified && msg.externalUserId) {
      const senderDomain = domainOfEmail(msg.externalUserId, excludedDomains);
      if (senderDomain) {
        const senderUrl = normalizePartyWebsite(`https://${senderDomain}`);
        if (senderUrl) extractedWebsiteHint ??= senderUrl;
      }
    }

    if (sigLines.length > 0) {
      const sEmail = extractFirstEmail(sigLines.join('\n'), excludedEmails, excludedDomains, excludedLocalTokens);
      if (sEmail) {
        docOrSigEmailHint ??= { email: sEmail, source: sourceKind };
        companyMatchEmailHint ??= sEmail;
        record({ field: 'email', source: sourceKind, sourceLabel: sEmail, proposedValue: sEmail });
      }
      const sPhone = extractFirstPhone(sigLines);
      if (sPhone) {
        record({ field: 'phone', source: sourceKind, sourceLabel: sPhone.excerpt, proposedValue: sPhone.value });
      }
      const sTitle = extractJobTitleFromSignature(sigLines, party.name);
      if (sTitle) {
        record({ field: 'job_title', source: sourceKind, sourceLabel: sTitle.excerpt, proposedValue: sTitle.value });
      }
      const sSite = extractFirstWebsite(sigLines, excludedDomains);
      if (sSite) {
        extractedWebsiteHint ??= sSite.value;
        record({ field: 'website', source: sourceKind, sourceLabel: sSite.excerpt, proposedValue: sSite.value });
      }
      const sTax = extractEnterpriseOrLabeledTaxCode(sigLines, input.takenTaxCodes, party.taxCode);
      if (sTax.hintTaxCode) extractedTaxHint ??= sTax.hintTaxCode;
      if (sTax.candidate) {
        record({ field: 'tax_code', source: sourceKind, sourceLabel: sTax.candidate.excerpt, proposedValue: sTax.candidate.value });
      }
      const sAddr = extractAddressFromLines(sigLines, true);
      if (sAddr) {
        record({ field: 'address', source: sourceKind, sourceLabel: sAddr.excerpt, proposedValue: sAddr.value });
      }
      const sCo = extractCompanyNameFromLines(sigLines, party.name, false);
      if (sCo && !extractedCompanyHint) {
        extractedCompanyHint = { name: sCo.value, source: sourceKind, label: sCo.excerpt, allowCreate: true };
      }
    } else if (isEmailMsg) {
      // Fall back to strictly labeled lines anywhere in an inbound email body (never unlabeled guesses).
      const allLines = plain
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const lTitle = extractJobTitleFromSignature(
        allLines.filter((l) => LABELED_TITLE_RE.test(l)),
        party.name,
      );
      if (lTitle) {
        record({ field: 'job_title', source: sourceKind, sourceLabel: lTitle.excerpt, proposedValue: lTitle.value });
      }
      const lAddr = extractAddressFromLines(allLines, false);
      if (lAddr) {
        record({ field: 'address', source: sourceKind, sourceLabel: lAddr.excerpt, proposedValue: lAddr.value });
      }
      const lCo = extractCompanyNameFromLines(allLines, party.name, true);
      if (lCo && !extractedCompanyHint) {
        extractedCompanyHint = { name: lCo.value, source: sourceKind, label: lCo.excerpt, allowCreate: true };
      }
      const lSite = extractFirstWebsite(allLines, excludedDomains);
      if (lSite) {
        extractedWebsiteHint ??= lSite.value;
        record({ field: 'website', source: sourceKind, sourceLabel: lSite.excerpt, proposedValue: lSite.value });
      }
      const lTax = extractEnterpriseOrLabeledTaxCode(allLines, input.takenTaxCodes, party.taxCode);
      if (lTax.hintTaxCode) extractedTaxHint ??= lTax.hintTaxCode;
      if (lTax.candidate) {
        record({ field: 'tax_code', source: sourceKind, sourceLabel: lTax.candidate.excerpt, proposedValue: lTax.candidate.value });
      }
    }
  }

  // 4. Corporate email domain fallback for website when a corporate (non-free) email came from a quote, booking, or email signature.
  if (need.website && !byField.has('website') && docOrSigEmailHint) {
    const mailDomain = domainOfEmail(docOrSigEmailHint.email, excludedDomains);
    if (mailDomain) {
      const site = normalizePartyWebsite(`https://${mailDomain}`);
      if (site) {
        record({
          field: 'website',
          source: byField.get('email')?.source ?? docOrSigEmailHint.source,
          sourceLabel: mailDomain,
          proposedValue: site,
        });
      }
    }
  }

  // 5. Resolve company match or new company proposal for persons missing company_id.
  if (need.company && !byField.has('company') && extractedCompanyHint) {
    const matched = matchOrgCompanyRef(
      {
        companyName: extractedCompanyHint.name,
        taxCode: extractedTaxHint,
        website: extractedWebsiteHint,
        email: companyMatchEmailHint,
        excludedDomains,
      },
      input.orgCompanies,
    );
    if (matched) {
      record({
        field: 'company',
        source: extractedCompanyHint.source,
        sourceLabel: extractedCompanyHint.label,
        proposedValue: matched.id,
        proposedLabel: matched.name,
      });
    } else if (
      extractedCompanyHint.allowCreate &&
      extractedCompanyHint.name.length >= 3 &&
      (/\s/.test(extractedCompanyHint.name) || hasCorporateNameCue(extractedCompanyHint.name))
    ) {
      record({
        field: 'company',
        source: extractedCompanyHint.source,
        sourceLabel: extractedCompanyHint.label,
        proposedValue: extractedCompanyHint.name,
        proposedLabel: extractedCompanyHint.name,
        createCompany: true,
      });
    }
  }

  return [...byField.values()];
}

function boundSnippetText(text: string, mode: 'head' | 'tail'): string {
  const codePoints = Array.from(text.trim());
  if (codePoints.length <= SIGNATURE_AI_SNIPPET_CHARS) return codePoints.join('');
  return mode === 'tail'
    ? codePoints.slice(-SIGNATURE_AI_SNIPPET_CHARS).join('').trim()
    : codePoints.slice(0, SIGNATURE_AI_SNIPPET_CHARS).join('').trim();
}

export function buildPartySignatureAiSnippets(params: {
  messages: readonly SignatureMessageInput[];
  quotes: readonly SignatureQuoteInput[];
  bookings: readonly SignatureBookingInput[];
  excludedEmails?: readonly string[];
  excludedDomains?: readonly string[];
  excludedLocalTokens?: readonly string[];
}): SignatureAiSnippetSource[] {
  const excludedEmailSet = new Set((params.excludedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean));
  const excludedDomainSet = new Set((params.excludedDomains ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean));
  const excludedLocalTokens = (params.excludedLocalTokens ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const redactExcluded = (text: string): string => {
    if (excludedEmailSet.size === 0 && excludedDomainSet.size === 0 && excludedLocalTokens.length === 0) return text;
    return text.replace(SOURCE_EMAIL_RE, (matched) => {
      const normalized = matched.trim().toLowerCase();
      const atIdx = normalized.lastIndexOf('@');
      if (atIdx <= 0) return matched;
      const local = normalized.slice(0, atIdx);
      const domain = normalized.slice(atIdx + 1);
      if (
        excludedEmailSet.has(normalized) ||
        excludedDomainSet.has(domain) ||
        excludedLocalTokens.some((tok) => local === tok || local.startsWith(`${tok}+`))
      ) {
        return '[redacted-email]';
      }
      return matched;
    });
  };

  const snippets: SignatureAiSnippetSource[] = [];

  for (const msg of params.messages) {
    if (snippets.length >= SIGNATURE_AI_MAX_SNIPPETS) break;
    if (msg.conversationKind !== 'email' && msg.conversationKind !== 'direct') continue;
    const stripped = stripEmailQuotedTail(stripSignatureHtml(msg.body));
    if (!stripped) continue;
    const text = boundSnippetText(redactExcluded(stripped), 'tail');
    if (!text) continue;
    snippets.push({
      id: msg.id,
      sourceKind: 'email_signature',
      label: 'Chữ ký email',
      text,
    });
  }

  for (const q of params.quotes) {
    if (snippets.length >= SIGNATURE_AI_MAX_SNIPPETS) break;
    const lines = [
      q.number ? `Quote: ${q.number}` : 'Quote',
      q.buyerName ? `Quote buyer (company only if corporate entity): ${q.buyerName}` : '',
      q.buyerTaxCode ? `MST: ${q.buyerTaxCode}` : '',
      q.buyerAddress ? `Address: ${q.buyerAddress}` : '',
      q.buyerEmail ? `Email: ${q.buyerEmail}` : '',
      q.remarks ? stripSignatureHtml(q.remarks) : '',
    ].filter(Boolean);
    if (lines.length <= 1) continue;
    snippets.push({
      id: q.id,
      sourceKind: 'quote',
      label: q.number ? `BG ${q.number}` : 'Báo giá',
      text: boundSnippetText(redactExcluded(lines.join('\n')), 'head'),
    });
  }

  for (const b of params.bookings) {
    if (snippets.length >= SIGNATURE_AI_MAX_SNIPPETS) break;
    const lines = [
      b.title ? `Booking: ${b.title}` : 'Booking',
      b.visitorName ? `Name: ${b.visitorName}` : '',
      b.email ? `Email: ${b.email}` : '',
      b.phone ? `Phone: ${b.phone}` : '',
      b.note ? stripSignatureHtml(b.note) : '',
    ].filter(Boolean);
    if (lines.length <= 1) continue;
    snippets.push({
      id: b.id,
      sourceKind: 'booking',
      label: cleanOneLine(b.title, 60) || 'Lịch hẹn',
      text: boundSnippetText(redactExcluded(lines.join('\n')), 'head'),
    });
  }

  return snippets;
}

function canReadAllOrgBookings(ctx: QueryContext): boolean {
  return ctx.role === 'owner' || ctx.role === 'admin';
}

export const enrichmentSignatureAiSource = defineQuery({
  name: 'crm.enrichment.signature_ai_source',
  input: zCrmEnrichmentSignatureInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<EnrichmentSignatureAiSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới chạy gợi ý chữ ký và chứng từ');
    }

    const [aiGateRes, settingRes, tenantRows] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      sql<{ auto_draft: boolean }>`
        SELECT auto_draft FROM ludy_kernel.conversation_setting WHERE org_id = ${ctx.orgId}::uuid
      `.execute(ctx.trx),
      sql<{
        contact_email: string | null;
        inbound_token: string | null;
        conversation_token: string | null;
      }>`
        SELECT t.contact_email, t.inbound_token, t.conversation_token
        FROM ludy_kernel.tenant t
        WHERE t.org_id = ${ctx.orgId}::uuid
      `.execute(ctx.trx),
    ]);

    const aiStopped = Boolean(aiGateRes.rows[0]?.ai_stopped);
    const aiBudgetSpent = Boolean(aiGateRes.rows[0]?.budget_spent);
    const wordsAllowed = settingRes.rows[0]?.auto_draft ?? true;
    const tenant = tenantRows.rows[0];
    const excludedEmails = tenant?.contact_email ? [tenant.contact_email.trim().toLowerCase()] : [];
    const ownDomain = emailDomainOf(tenant?.contact_email ?? null);
    const excludedDomains = ownDomain ? [ownDomain] : [];
    const excludedLocalTokens = [tenant?.inbound_token, tenant?.conversation_token]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.trim().toLowerCase());

    const emptyOut = (partiesScanned = 0): EnrichmentSignatureAiSourceOutput => ({
      aiStopped,
      aiBudgetSpent,
      wordsAllowed,
      partiesScanned,
      parties: [],
      orgCompanies: [],
      takenTaxCodes: [],
      excludedEmails,
      excludedDomains,
      excludedLocalTokens,
    });

    if (aiStopped || aiBudgetSpent || !wordsAllowed) {
      return emptyOut(0);
    }

    const limit = Math.min(Math.max(1, input.limit), SIGNATURE_AI_MAX_PARTIES);
    if (input.partyIds !== undefined && input.partyIds.length === 0) {
      return emptyOut(0);
    }

    const kindFilter =
      input.kind === 'all'
        ? sql`p.kind IN ('person', 'organization')`
        : sql`p.kind = ${input.kind}`;
    const partyIdFilter = input.partyId
      ? sql`AND p.id = ${input.partyId}::uuid`
      : input.partyIds && input.partyIds.length > 0
        ? sql`AND p.id = ANY(${input.partyIds}::uuid[])`
        : sql``;
    const orderClause =
      input.partyIds && input.partyIds.length > 0
        ? sql`ORDER BY pg_catalog.array_position(${input.partyIds}::uuid[], p.id) ASC`
        : sql`ORDER BY
            CASE WHEN EXISTS (
              SELECT 1 FROM ludy_crm.deal d
              JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
              WHERE d.org_id = p.org_id AND d.party_id = p.id AND s.kind = 'open'
            ) OR EXISTS (
              SELECT 1 FROM ludy_crm.quote q
              WHERE q.org_id = p.org_id AND q.party_id = p.id AND q.status = 'sent'
            ) THEN 0 ELSE 1 END,
            p.updated_at DESC,
            p.id DESC`;
    const sqlLimit =
      input.partyIds && input.partyIds.length > 0
        ? input.partyIds.length
        : Math.min(Math.max(limit * 4, 20), 50);

    const { rows: partyRows } = await sql<{
      id: string;
      kind: 'person' | 'organization';
      name: string;
      address: string | null;
      email: string | null;
      phone: string | null;
      tax_code: string | null;
      job_title: string | null;
      website: string | null;
      company_id: string | null;
      verified_at: Date | string | null;
      version: number;
    }>`
      SELECT p.id, p.kind, p.name, p.address, p.email, p.phone, p.tax_code, p.job_title, p.website, p.company_id, p.verified_at, p.version
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        AND ${kindFilter}
        ${partyIdFilter}
        AND (
          (p.kind = 'person' AND (
            NULLIF(pg_catalog.btrim(COALESCE(p.email, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.phone, '')), '') IS NULL
            OR p.company_id IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.job_title, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NULL
          ))
          OR (p.kind = 'organization' AND (
            NULLIF(pg_catalog.btrim(COALESCE(p.email, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.phone, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NULL
            OR NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NULL
          ))
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.mail_suppression ms
          WHERE ms.org_id = p.org_id
            AND ms.lifted_at IS NULL
            AND ms.reason = 'erasure'
            AND p.email IS NOT NULL
            AND pg_catalog.btrim(p.email) <> ''
            AND ms.to_hash = ludy_kernel.mail_address_hash(p.email)
        )
      ${orderClause}
      LIMIT ${sqlLimit}
    `.execute(ctx.trx);

    if (partyRows.length === 0) {
      return emptyOut(0);
    }

    const candidateIds = partyRows.map((p) => p.id);

    // Resolve canonical duplicate clusters and enforce erasure exclusion (erased_at, erased contact_point, or mail_suppression erasure) across the entire cluster.
    const { rows: clusterRows } = await sql<{ id: string; canonical_id: string; erased: boolean }>`
      SELECT
        p.id,
        COALESCE(p.duplicate_of, p.id) AS canonical_id,
        (
          p.erased_at IS NOT NULL
          OR p.name = ${ERASED_PARTY_NAME}
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.erased_at IS NOT NULL
          )
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.mail_suppression ms
            WHERE ms.org_id = p.org_id
              AND ms.lifted_at IS NULL
              AND ms.reason = 'erasure'
              AND (
                (p.email IS NOT NULL AND pg_catalog.btrim(p.email) <> '' AND ms.to_hash = ludy_kernel.mail_address_hash(p.email))
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.contact_point cpe
                  WHERE cpe.org_id = p.org_id
                    AND cpe.party_id = p.id
                    AND cpe.kind = 'email'
                    AND ms.to_hash = ludy_kernel.mail_address_hash(cpe.value_norm)
                )
              )
          )
        ) AS erased
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND (p.id = ANY(${candidateIds}::uuid[]) OR p.duplicate_of = ANY(${candidateIds}::uuid[]))
    `.execute(ctx.trx);

    const erasedCanonicals = new Set<string>();
    const clusterMemberToCanonical = new Map<string, string>();
    for (const row of clusterRows) {
      if (row.erased) erasedCanonicals.add(row.canonical_id);
      clusterMemberToCanonical.set(row.id, row.canonical_id);
    }

    const activeParties = partyRows.filter((p) => !erasedCanonicals.has(p.id));
    if (activeParties.length === 0) {
      return emptyOut(0);
    }
    const allLookupIds = [...clusterMemberToCanonical.entries()]
      .filter(([, canon]) => !erasedCanonicals.has(canon))
      .map(([memberId]) => memberId);

    const [verifiedCpRes, msgRes, quoteRes, bookingRes, orgCompanies, taxRes] = await Promise.all([
      sql<{ party_id: string; kind: string }>`
        SELECT cp.party_id, cp.kind
        FROM ludy_kernel.contact_point cp
        WHERE cp.org_id = ${ctx.orgId}::uuid
          AND cp.party_id = ANY(${activeParties.map((p) => p.id)}::uuid[])
          AND cp.verified_at IS NOT NULL
          AND cp.erased_at IS NULL
      `.execute(ctx.trx),
      sql<{
        party_id: string;
        id: string;
        conversation_id: string;
        conversation_kind: string;
        sender_unverified: boolean;
        external_user_id: string | null;
        head: string;
      }>`
        SELECT ranked.party_id, ranked.id, ranked.conversation_id, ranked.conversation_kind, ranked.sender_unverified, ranked.external_user_id, ranked.head
        FROM (
          SELECT
            c.party_id,
            m.id,
            m.conversation_id,
            c.kind AS conversation_kind,
            c.sender_unverified,
            i.external_user_id,
            pg_catalog.left(COALESCE(m.body, ''), 16000) AS head,
            ROW_NUMBER() OVER (PARTITION BY c.party_id ORDER BY m.sent_at DESC, m.id DESC) AS rn
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
          LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.party_id = ANY(${allLookupIds}::uuid[])
            AND c.party_linked_by = 'person'
            AND (i.id IS NULL OR i.erased_at IS NULL)
            AND m.direction = 'in'
            AND m.platform_removed_at IS NULL
            AND m.hidden_at IS NULL
            AND COALESCE(m.body, '') <> ''
        ) ranked
        WHERE ranked.rn <= 6
      `.execute(ctx.trx),
      sql<{
        party_id: string;
        id: string;
        number: string | null;
        status: string;
        buyer_name: string | null;
        buyer_tax_code: string | null;
        buyer_address: string | null;
        buyer_email: string | null;
        remarks: string | null;
      }>`
        SELECT ranked.party_id, ranked.id, ranked.number, ranked.status, ranked.buyer_name, ranked.buyer_tax_code, ranked.buyer_address, ranked.buyer_email, ranked.remarks
        FROM (
          SELECT
            q.party_id,
            q.id,
            q.number,
            q.status,
            q.buyer_name,
            q.buyer_tax_code,
            q.buyer_address,
            q.buyer_email,
            q.remarks,
            ROW_NUMBER() OVER (
              PARTITION BY q.party_id
              ORDER BY CASE WHEN q.status = 'accepted' THEN 0 WHEN q.status = 'sent' THEN 1 ELSE 2 END, q.updated_at DESC, q.id DESC
            ) AS rn
          FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.party_id = ANY(${allLookupIds}::uuid[])
            AND q.status IN ('accepted', 'sent', 'draft')
        ) ranked
        WHERE ranked.rn <= 3
      `.execute(ctx.trx),
      (() => {
        const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
        const accessFilter = canReadAllOrgBookings(ctx)
          ? sql`true`
          : userId !== null
            ? sql`(
                et.host_user_id = ${userId}::uuid
                OR ev.user_id = ${userId}::uuid
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.calendar_event h
                  WHERE h.org_id = b.org_id AND h.id = ANY(b.hold_event_ids) AND h.user_id = ${userId}::uuid
                )
              )`
            : sql`false`;
        return sql<{
          party_id: string;
          id: string;
          title: string;
          visitor_name: string | null;
          email: string | null;
          phone: string | null;
          note: string | null;
        }>`
          SELECT ranked.party_id, ranked.id, ranked.title, ranked.visitor_name, ranked.email, ranked.phone, ranked.note
          FROM (
            SELECT
              b.party_id,
              b.id,
              et.title,
              b.visitor_name,
              b.email,
              b.phone,
              b.note,
              ROW_NUMBER() OVER (PARTITION BY b.party_id ORDER BY b.starts_at DESC, b.id DESC) AS rn
            FROM ludy_crm.booking b
            JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
            LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
            WHERE b.org_id = ${ctx.orgId}::uuid
              AND b.party_id = ANY(${allLookupIds}::uuid[])
              AND b.party_unverified = false
              AND b.status = 'confirmed'
              AND ${accessFilter}
          ) ranked
          WHERE ranked.rn <= 3
        `.execute(ctx.trx);
      })(),
      loadAllOrgCompanies(ctx),
      sql<{ tax_code: string }>`
        SELECT p.tax_code
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.tax_code IS NOT NULL
          AND pg_catalog.btrim(p.tax_code) <> ''
      `.execute(ctx.trx),
    ]);

    const verifiedCpByParty = new Map<string, Set<string>>();
    for (const row of verifiedCpRes.rows) {
      let set = verifiedCpByParty.get(row.party_id);
      if (!set) {
        set = new Set<string>();
        verifiedCpByParty.set(row.party_id, set);
      }
      set.add(row.kind);
    }

    const messagesByCanon = new Map<string, SignatureMessageInput[]>();
    for (const m of msgRes.rows) {
      const canon = clusterMemberToCanonical.get(m.party_id) ?? m.party_id;
      const list = messagesByCanon.get(canon) ?? [];
      list.push({
        id: m.id,
        conversationId: m.conversation_id,
        conversationKind: m.conversation_kind,
        senderUnverified: m.sender_unverified,
        externalUserId: m.external_user_id,
        body: m.head,
      });
      messagesByCanon.set(canon, list);
    }

    const quotesByCanon = new Map<string, SignatureQuoteInput[]>();
    for (const q of quoteRes.rows) {
      const canon = clusterMemberToCanonical.get(q.party_id) ?? q.party_id;
      const list = quotesByCanon.get(canon) ?? [];
      list.push({
        id: q.id,
        number: q.number,
        status: q.status,
        buyerName: q.buyer_name,
        buyerTaxCode: q.buyer_tax_code,
        buyerAddress: q.buyer_address,
        buyerEmail: q.buyer_email,
        remarks: q.remarks,
      });
      quotesByCanon.set(canon, list);
    }

    const bookingsByCanon = new Map<string, SignatureBookingInput[]>();
    for (const b of bookingRes.rows) {
      const canon = clusterMemberToCanonical.get(b.party_id) ?? b.party_id;
      const list = bookingsByCanon.get(canon) ?? [];
      list.push({
        id: b.id,
        title: b.title,
        visitorName: b.visitor_name,
        email: b.email,
        phone: b.phone,
        note: b.note,
      });
      bookingsByCanon.set(canon, list);
    }

    const takenTaxCodes = new Set(
      taxRes.rows.map((r) => normalizeTaxCode(r.tax_code)).filter((c): c is string => c !== null),
    );

    const rawEmailsInSources = collectSourceEmailCandidates({
      messages: [...messagesByCanon.values()].flat(),
      quotes: [...quotesByCanon.values()].flat(),
      bookings: [...bookingsByCanon.values()].flat(),
    });
    const suppressedFound =
      rawEmailsInSources.length > 0 ? await findSuppressedEmailSet(ctx, rawEmailsInSources) : new Set<string>();
    const allExcludedEmails = [...new Set([...excludedEmails, ...suppressedFound])];

    const parties: SignatureAiPartySource[] = [];
    for (const party of activeParties) {
      if (parties.length >= limit) break;
      const msgs = messagesByCanon.get(party.id) ?? [];
      const quotes = quotesByCanon.get(party.id) ?? [];
      const bookings = bookingsByCanon.get(party.id) ?? [];

      const det = extractDeterministicSignatureCandidates({
        party: {
          id: party.id,
          kind: party.kind,
          name: party.name,
          email: party.email,
          phone: party.phone,
          taxCode: party.tax_code,
          jobTitle: party.job_title,
          address: party.address,
          website: party.website,
          companyId: party.company_id,
        },
        messages: msgs,
        quotes,
        bookings,
        orgCompanies,
        takenTaxCodes,
        excludedEmails: allExcludedEmails,
        excludedDomains,
        excludedLocalTokens,
      });
      const detFields = new Set(det.map((d) => d.field));

      const missing = {
        email: (!party.email || party.email.trim() === '') && !detFields.has('email'),
        phone: (!party.phone || party.phone.trim() === '') && !detFields.has('phone'),
        company: party.kind === 'person' && party.company_id === null && !detFields.has('company'),
        jobTitle: party.kind === 'person' && (!party.job_title || party.job_title.trim() === '') && !detFields.has('job_title'),
        taxCode: (!party.tax_code || party.tax_code.trim() === '') && !detFields.has('tax_code'),
        address: (!party.address || party.address.trim() === '') && !detFields.has('address'),
        website: (!party.website || party.website.trim() === '') && !detFields.has('website'),
      };

      const hasAnyRemainingMissing =
        missing.email ||
        missing.phone ||
        missing.company ||
        missing.jobTitle ||
        missing.taxCode ||
        missing.address ||
        missing.website;
      if (!hasAnyRemainingMissing) continue;

      const snippets = buildPartySignatureAiSnippets({
        messages: msgs,
        quotes,
        bookings,
        excludedEmails: allExcludedEmails,
        excludedDomains,
        excludedLocalTokens,
      });
      if (snippets.length === 0) continue;

      const verifiedDomains: string[] = [];
      for (const m of msgs) {
        if (m.conversationKind === 'email' && !m.senderUnverified && m.externalUserId) {
          const dom = domainOfEmail(m.externalUserId, new Set(excludedDomains));
          if (dom && !verifiedDomains.includes(dom)) {
            verifiedDomains.push(dom);
            if (verifiedDomains.length >= 10) break;
          }
        }
      }

      const verifiedKinds = verifiedCpByParty.get(party.id);
      const baseVerified = party.verified_at !== null;
      parties.push({
        partyId: party.id,
        partyKind: party.kind,
        partyName: party.name,
        partyVersion: party.version,
        currentValues: {
          email: party.email,
          phone: party.phone,
          companyId: party.company_id,
          jobTitle: party.job_title,
          taxCode: party.tax_code,
          address: party.address,
          website: party.website,
        },
        isFieldHumanVerified: {
          email: baseVerified || Boolean(verifiedKinds?.has('email')),
          phone: baseVerified || Boolean(verifiedKinds?.has('phone')),
          company: baseVerified,
          job_title: baseVerified,
          tax_code: baseVerified,
          address: baseVerified,
          website: baseVerified,
        },
        missing,
        verifiedDomains,
        snippets,
      });
    }

    return {
      aiStopped,
      aiBudgetSpent,
      wordsAllowed,
      partiesScanned: activeParties.length,
      parties,
      orgCompanies,
      takenTaxCodes: [...takenTaxCodes],
      excludedEmails: allExcludedEmails,
      excludedDomains,
      excludedLocalTokens,
    };
  },
});

export const zEnrichmentSignatureAuditInput = z.strictObject({
  targetPartyId: zId.nullable(),
  aiState: z.enum(ENRICHMENT_AI_STATES),
  partiesCount: z.number().int().min(0),
  sourceChars: z.number().int().min(0),
  candidatesCount: z.number().int().min(0),
  refusedCode: z.string().max(40).nullable(),
});

export const enrichmentSignatureAudit = defineCommand({
  name: 'crm.enrichment.signature_audit',
  input: zEnrichmentSignatureAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: WRITERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới ghi nhận lượt trích xuất chữ ký');
    }
    ctx.audit({
      targetPartyId: input.targetPartyId,
      aiState: input.aiState,
      partiesCount: input.partiesCount,
      sourceChars: input.sourceChars,
      candidatesCount: input.candidatesCount,
      refusedCode: input.refusedCode,
    });
    return { ok: true };
  },
});

const SOURCE_EMAIL_RE = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ORG_COMPANY_PAGE_SIZE = 1000;
const ORG_COMPANY_MAX_PAGES = 100;

/** Collects raw and HTML-entity-decoded email addresses across message, quote, and booking sources. */
export function collectSourceEmailCandidates(sources: {
  identities?: readonly (string | null | undefined)[];
  messages?: readonly Pick<SignatureMessageInput, 'externalUserId' | 'body'>[];
  quotes?: readonly Pick<SignatureQuoteInput, 'buyerEmail' | 'remarks'>[];
  bookings?: readonly Pick<SignatureBookingInput, 'email' | 'note'>[];
}): string[] {
  const collected = new Set<string>();
  const scan = (raw: string | null | undefined, stripHtml: boolean) => {
    if (!raw) return;
    for (const m of raw.matchAll(SOURCE_EMAIL_RE)) {
      collected.add(m[0].toLowerCase());
    }
    if (stripHtml) {
      const stripped = stripSignatureHtml(raw);
      for (const m of stripped.matchAll(SOURCE_EMAIL_RE)) {
        collected.add(m[0].toLowerCase());
      }
    }
  };
  for (const id of sources.identities ?? []) scan(id, false);
  for (const msg of sources.messages ?? []) {
    scan(msg.externalUserId, false);
    scan(msg.body, true);
  }
  for (const q of sources.quotes ?? []) {
    scan(q.buyerEmail, false);
    scan(q.remarks, true);
  }
  for (const b of sources.bookings ?? []) {
    scan(b.email, false);
    scan(b.note, true);
  }
  return [...collected];
}

/** Loads all non-erased canonical organization parties in the org using keyset pagination on id. */
export async function loadAllOrgCompanies(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<SignatureOrgCompanyRef[]> {
  type OrgCompanyRow = {
    id: string;
    name: string;
    email: string | null;
    website: string | null;
    tax_code: string | null;
  };
  const out: SignatureOrgCompanyRef[] = [];
  let lastId: string | null = null;
  for (let page = 0; page < ORG_COMPANY_MAX_PAGES; page += 1) {
    const cursorClause: RawBuilder<unknown> = lastId ? sql`AND p.id > ${lastId}::uuid` : sql``;
    const { rows }: { rows: OrgCompanyRow[] } = await sql<OrgCompanyRow>`
      SELECT p.id, p.name, p.email, p.website, p.tax_code
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.kind = 'organization'
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        ${cursorClause}
      ORDER BY p.id ASC
      LIMIT ${ORG_COMPANY_PAGE_SIZE}
    `.execute(ctx.trx);
    for (const r of rows) {
      out.push({
        id: r.id,
        name: r.name,
        email: r.email,
        website: r.website,
        taxCode: r.tax_code,
      });
    }
    if (rows.length < ORG_COMPANY_PAGE_SIZE) break;
    lastId = rows[rows.length - 1]!.id;
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return out;
}

/** Filters out email candidates whose normalized addresses match active org mail suppressions. */
export async function findSuppressedEmailSet(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  candidateEmails: readonly string[],
): Promise<Set<string>> {
  const uniqueEmails = [...new Set(candidateEmails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (uniqueEmails.length === 0) return new Set();
  const hashMap = await mailAddressHashes(ctx, uniqueEmails);
  const hashes = [...new Set(hashMap.values())];
  if (hashes.length === 0) return new Set();
  const { rows } = await sql<{ to_hash: string }>`
    SELECT ms.to_hash
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = ${ctx.orgId}::uuid
      AND ms.lifted_at IS NULL
      AND ms.to_hash = ANY(${hashes}::text[])
  `.execute(ctx.trx);
  const suppressedHashes = new Set(rows.map((r) => r.to_hash));
  const blockedEmails = new Set<string>();
  for (const email of uniqueEmails) {
    const h = hashMap.get(email);
    if (h && suppressedHashes.has(h)) blockedEmails.add(email);
  }
  return blockedEmails;
}

export const enrichmentSignatureCommands = [enrichmentSignatureAudit];
export const enrichmentSignatureQueries = [enrichmentSignatureAiSource];
