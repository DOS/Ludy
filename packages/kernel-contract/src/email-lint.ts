// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic content lint for Email templates and campaigns (#541, #546, email plan sections 3.5 & 3.10).
// Browser-safe (zero Node imports) so both server validation and live UI composer share one source of truth.
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_SLOT_MERGE_FIELDS,
  type EmailBlock,
  type EmailTemplateKind,
  type EmailTemplateLintIssue,
  type EmailTemplateSlot,
} from './email.ts';

export const LINK_SHORTENER_HOSTS: readonly string[] = [
  'bit.ly',
  'bitly.com',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'ow.ly',
  'is.gd',
  'v.gd',
  'rb.gy',
  'shorturl.at',
  'cutt.ly',
  'tiny.cc',
  'rebrand.ly',
  'buff.ly',
  'soo.gd',
  's.id',
  'bl.ink',
  'clck.ru',
  'short.io',
  'lnkd.in',
  't.ly',
  'urlz.fr',
  'x.co',
];

const SHORTENER_HOST_SET = new Set(LINK_SHORTENER_HOSTS);
const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s<>"')\]}]+/gi;
const BARE_SHORTENER_RE = new RegExp(
  String.raw`(?:^|[\s(])((?:${LINK_SHORTENER_HOSTS.map((h) => h.replaceAll('.', '\\.')).join('|')})\/[A-Za-z0-9_.-]+)`,
  'gi',
);

const PROMO_KEYWORD_RE =
  /(?<![\p{L}\p{N}])(?:khuyến\s+mãi|khuyến\s+mại|mã\s+giảm\s+giá|ưu\s+đãi\s+đặc\s+biệt|flash\s+sale|săn\s+sale|mua\s+ngay|promo\s+code|coupon\s+code|discount\s+code|limited\s+time\s+offer|special\s+offer|buy\s+now|shop\s+now|\d+\s*%\s*off|giảm\s+\d+\s*%)(?![\p{L}\p{N}])/iu;
const PROMO_URL_RE =
  /(?:\/(?:promo|khuyen-mai|uu-dai|flash-sale|coupon|voucher)(?:\/|\?|$)|[?&]utm_campaign=(?:promo|sale|discount))/i;

export function allowedMergeFieldsFor(kind: EmailTemplateKind, slot: EmailTemplateSlot | null): readonly string[] {
  if (kind === 'campaign') return EMAIL_CAMPAIGN_MERGE_FIELDS;
  if (!slot) return [];
  return EMAIL_SLOT_MERGE_FIELDS[slot] ?? [];
}

function scanMergeFields(
  value: string,
  path: string,
  allowed: ReadonlySet<string> | null,
  issues: EmailTemplateLintIssue[],
): void {
  let idx = 0;
  while (idx < value.length) {
    const open = value.indexOf('{{', idx);
    const close = value.indexOf('}}', idx);
    if (close !== -1 && (open === -1 || close < open)) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        severity: 'error',
        path,
        detail: 'Stray closing merge delimiter }} without matching {{',
      });
      idx = close + 2;
      continue;
    }
    if (open === -1) break;
    if (value[open + 2] === '{') {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        severity: 'error',
        path,
        detail: 'Triple braces {{{...}}} are not allowed; all merge fields are escaped automatically',
      });
      idx = open + 3;
      continue;
    }
    const end = value.indexOf('}}', open + 2);
    if (end === -1) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        severity: 'error',
        path,
        detail: 'Unclosed merge delimiter {{ without matching }}',
      });
      break;
    }
    const inner = value.slice(open + 2, end);
    if (inner.includes('{{')) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        severity: 'error',
        path,
        detail: 'Nested {{ inside merge field',
      });
      idx = open + 2;
      continue;
    }
    const token = inner.trim();
    const tokenRe = allowed === null ? /^[a-zA-Z0-9_]{1,40}$/ : /^[a-z0-9_]+$/;
    if (!tokenRe.test(token) || token !== inner) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        severity: 'error',
        path,
        detail: `Invalid merge field syntax "{{${inner}}}"`,
      });
    } else if (allowed !== null && !allowed.has(token)) {
      issues.push({
        code: 'UNKNOWN_MERGE_FIELD',
        severity: 'error',
        path,
        detail: `Unknown merge field "{{${token}}}"`,
      });
    }
    idx = end + 2;
  }
}

export function isSafeTemplateUrlPattern(raw: string, protocols: readonly string[] = ['https:', 'http:']): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^\{\{[a-zA-Z0-9_]{1,40}\}\}$/.test(trimmed)) return true;
  const substituted = trimmed.replace(/\{\{[a-zA-Z0-9_]{1,40}\}\}/g, 'https://example.test');
  try {
    const parsed = new URL(substituted);
    if (!protocols.includes(parsed.protocol)) return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

function isShortenerHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return false;
  if (SHORTENER_HOST_SET.has(host)) return true;
  for (const shortHost of LINK_SHORTENER_HOSTS) {
    if (host.endsWith(`.${shortHost}`)) return true;
  }
  return false;
}

export function isLinkShortenerUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /^\{\{[a-zA-Z0-9_]{1,40}\}\}$/.test(trimmed)) return false;
  const substituted = trimmed.replace(/\{\{[a-zA-Z0-9_]{1,40}\}\}/g, 'placeholder');
  try {
    const parsed = new URL(substituted);
    return isShortenerHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function scanShortenersInText(value: string, path: string, issues: EmailTemplateLintIssue[]): void {
  const matchedHosts = new Set<string>();
  for (const m of value.matchAll(URL_IN_TEXT_RE)) {
    const raw = m[0];
    if (isLinkShortenerUrl(raw)) {
      try {
        const host = new URL(raw).hostname.toLowerCase();
        if (!matchedHosts.has(host)) {
          matchedHosts.add(host);
          issues.push({
            code: 'LINK_SHORTENER',
            severity: 'warning',
            path,
            detail: `Avoid link shorteners (${host}); use your full branded domain URL instead`,
          });
        }
      } catch {
        // Ignore unparseable URL matches
      }
    }
  }
  for (const m of value.matchAll(BARE_SHORTENER_RE)) {
    const token = m[1] ?? '';
    const host = token.split('/')[0]?.toLowerCase() ?? '';
    if (host && isShortenerHostname(host) && !matchedHosts.has(host)) {
      matchedHosts.add(host);
      issues.push({
        code: 'LINK_SHORTENER',
        severity: 'warning',
        path,
        detail: `Avoid link shorteners (${host}); use your full branded domain URL instead`,
      });
    }
  }
}

function checkShortenerUrlField(url: string, path: string, issues: EmailTemplateLintIssue[]): void {
  if (isLinkShortenerUrl(url)) {
    const host = new URL(url.trim().replace(/\{\{[a-zA-Z0-9_]{1,40}\}\}/g, 'placeholder')).hostname.toLowerCase();
    issues.push({
      code: 'LINK_SHORTENER',
      severity: 'warning',
      path,
      detail: `Avoid link shorteners (${host}); use your full branded domain URL instead`,
    });
  }
}

function scanTransactionalPromoCopy(value: string, path: string, issues: EmailTemplateLintIssue[]): void {
  if (PROMO_KEYWORD_RE.test(value) || PROMO_URL_RE.test(value)) {
    issues.push({
      code: 'PROMOTIONAL_IN_TRANSACTIONAL',
      severity: 'warning',
      path,
      detail: 'Transactional templates should not contain promotional offers or marketing links',
    });
  }
}

function scanTransactionalPromoUrl(url: string, path: string, issues: EmailTemplateLintIssue[]): void {
  if (PROMO_URL_RE.test(url)) {
    issues.push({
      code: 'PROMOTIONAL_IN_TRANSACTIONAL',
      severity: 'warning',
      path,
      detail: 'Transactional templates should not link to promotional campaign URLs',
    });
  }
}

function isAllCapsSubject(subject: string): boolean {
  let stripped = subject.trimStart();
  while (/^\[(?:qc|ad)\]/i.test(stripped)) {
    stripped = stripped.slice(4).trimStart();
  }
  const withoutPrefixes = stripped.replace(/\{\{[a-zA-Z0-9_]{1,40}\}\}/g, ' ');
  const letters = withoutPrefixes.match(/\p{L}/gu);
  if (!letters || letters.length < 3) return false;
  const joined = letters.join('');
  return /\p{Lu}/u.test(joined) && !/\p{Ll}/u.test(joined);
}

function hasReadableTextInBlocks(blocks: readonly EmailBlock[]): boolean {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case 'heading':
      case 'text':
      case 'footer':
        parts.push(block.text);
        break;
      case 'button':
        parts.push(block.label);
        break;
      case 'image':
        if (block.alt.trim()) parts.push(block.alt);
        break;
      case 'divider':
        break;
      case 'columns':
        for (const col of block.columns) {
          if (col.heading) parts.push(col.heading);
          parts.push(col.text);
        }
        break;
      case 'promo':
        if (block.badge) parts.push(block.badge);
        parts.push(block.title, block.body);
        if (block.buttonLabel) parts.push(block.buttonLabel);
        break;
    }
  }
  const combined = parts.join(' ').trim();
  return /[\p{L}\p{N}]/u.test(combined);
}

function isImageOnlyBlocks(blocks: readonly EmailBlock[]): boolean {
  if (blocks.length === 0) return false;
  let hasImage = false;
  for (const block of blocks) {
    if (block.type === 'image') {
      hasImage = true;
      continue;
    }
    if (block.type === 'divider') continue;
    return false;
  }
  return hasImage;
}

function remoteImageHost(raw: string): string {
  try {
    return new URL(raw.trim().replace(/\{\{[a-zA-Z0-9_]{1,40}\}\}/g, 'x')).hostname || 'an outside server';
  } catch {
    return 'an outside server';
  }
}

export function lintEmailContent(input: {
  kind: EmailTemplateKind;
  slot: EmailTemplateSlot | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  qcLabelEnabled?: boolean;
  textBody?: string;
  campaignDeliveryChecks?: boolean;
}): EmailTemplateLintIssue[] {
  const issues: EmailTemplateLintIssue[] = [];
  // Custom transactional API templates (kind='transactional', slot=null) accept arbitrary safe {{var}} placeholders
  // matching ^[a-zA-Z0-9_]{1,40}$; built-in slots and campaigns enforce strict allowlists.
  const allowed =
    input.kind === 'transactional' && input.slot === null
      ? null
      : new Set(allowedMergeFieldsFor(input.kind, input.slot));

  scanMergeFields(input.subject, 'subject', allowed, issues);
  scanShortenersInText(input.subject, 'subject', issues);

  if (isAllCapsSubject(input.subject)) {
    issues.push({
      code: 'ALL_CAPS_SUBJECT',
      severity: 'warning',
      path: 'subject',
      detail: 'Avoid writing the entire subject line in uppercase letters',
    });
  }

  if (input.kind === 'campaign' && input.qcLabelEnabled === true) {
    if (!/^\[QC\]/i.test(input.subject.trimStart())) {
      issues.push({
        code: 'MISSING_QC_LABEL',
        severity: 'error',
        path: 'subject',
        detail: 'Marketing campaign subject must start with [QC] while the Vietnam label setting is enabled',
      });
    }
  }

  if (input.kind === 'transactional') {
    scanTransactionalPromoCopy(input.subject, 'subject', issues);
    if (input.preheader) {
      scanTransactionalPromoCopy(input.preheader, 'preheader', issues);
    }
  }

  if (input.preheader) {
    scanMergeFields(input.preheader, 'preheader', allowed, issues);
    scanShortenersInText(input.preheader, 'preheader', issues);
  }

  if (input.campaignDeliveryChecks && isImageOnlyBlocks(input.blocks)) {
    issues.push({
      code: 'IMAGE_ONLY_BODY',
      severity: 'warning',
      path: 'blocks',
      detail: 'Image-only emails often trigger spam filters; add readable text or heading blocks',
    });
  }

  if (
    (input.textBody !== undefined && !/[\p{L}\p{N}]/u.test(input.textBody)) ||
    !hasReadableTextInBlocks(input.blocks)
  ) {
    issues.push({
      code: 'MISSING_TEXT_PART',
      severity: 'error',
      path: 'blocks',
      detail: 'Email must contain readable text content for the plain-text part',
    });
  }

  for (let i = 0; i < input.blocks.length; i += 1) {
    const block = input.blocks[i]!;
    const prefix = `blocks[${i}]`;

    if (input.kind === 'transactional') {
      const isPromoBlock = block.type === 'promo' || ('promotional' in block && block.promotional === true);
      if (isPromoBlock) {
        issues.push({
          code: 'PROMOTIONAL_IN_TRANSACTIONAL',
          severity: 'error',
          path: prefix,
          detail: 'Transactional templates cannot contain promotional blocks or promotional content flags',
        });
      }
    }

    switch (block.type) {
      case 'heading':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        scanShortenersInText(block.text, `${prefix}.text`, issues);
        if (input.kind === 'transactional') scanTransactionalPromoCopy(block.text, `${prefix}.text`, issues);
        break;
      case 'text':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        scanShortenersInText(block.text, `${prefix}.text`, issues);
        if (input.kind === 'transactional') scanTransactionalPromoCopy(block.text, `${prefix}.text`, issues);
        break;
      case 'button':
        scanMergeFields(block.label, `${prefix}.label`, allowed, issues);
        scanMergeFields(block.url, `${prefix}.url`, allowed, issues);
        if (!isSafeTemplateUrlPattern(block.url)) {
          issues.push({
            code: 'UNSAFE_URL',
            severity: 'error',
            path: `${prefix}.url`,
            detail: 'Button URL must use https://, http://, or a single URL merge field',
          });
        } else {
          checkShortenerUrlField(block.url, `${prefix}.url`, issues);
          if (input.kind === 'transactional') scanTransactionalPromoUrl(block.url, `${prefix}.url`, issues);
        }
        if (input.kind === 'transactional') scanTransactionalPromoCopy(block.label, `${prefix}.label`, issues);
        break;
      case 'image':
        scanMergeFields(block.url, `${prefix}.url`, allowed, issues);
        scanMergeFields(block.alt, `${prefix}.alt`, allowed, issues);
        if (!isSafeTemplateUrlPattern(block.url, ['https:'])) {
          issues.push({
            code: 'UNSAFE_URL',
            severity: 'error',
            path: `${prefix}.url`,
            detail: 'Image URL must use https:// or a single URL merge field',
          });
        } else {
          checkShortenerUrlField(block.url, `${prefix}.url`, issues);
          // A campaign image loads from the address it names when a reader opens the mail, so that server learns who opened it and when (a tracking pixel is an image too): the author is told which server (#6481).
          if (input.kind === 'campaign' && !/^\{\{[a-z0-9_]+\}\}$/.test(block.url.trim())) {
            issues.push({
              code: 'REMOTE_IMAGE',
              severity: 'warning',
              path: `${prefix}.url`,
              detail: `This image loads from ${remoteImageHost(block.url)} when the mail is opened, so that server learns who opened it; use an image you host yourself`,
            });
          }
        }
        break;
      case 'divider':
        break;
      case 'columns':
        for (let c = 0; c < block.columns.length; c += 1) {
          const col = block.columns[c]!;
          if (col.heading) {
            scanMergeFields(col.heading, `${prefix}.columns[${c}].heading`, allowed, issues);
            scanShortenersInText(col.heading, `${prefix}.columns[${c}].heading`, issues);
            if (input.kind === 'transactional') scanTransactionalPromoCopy(col.heading, `${prefix}.columns[${c}].heading`, issues);
          }
          scanMergeFields(col.text, `${prefix}.columns[${c}].text`, allowed, issues);
          scanShortenersInText(col.text, `${prefix}.columns[${c}].text`, issues);
          if (input.kind === 'transactional') scanTransactionalPromoCopy(col.text, `${prefix}.columns[${c}].text`, issues);
        }
        break;
      case 'promo':
        if (block.badge) {
          scanMergeFields(block.badge, `${prefix}.badge`, allowed, issues);
          scanShortenersInText(block.badge, `${prefix}.badge`, issues);
        }
        scanMergeFields(block.title, `${prefix}.title`, allowed, issues);
        scanShortenersInText(block.title, `${prefix}.title`, issues);
        scanMergeFields(block.body, `${prefix}.body`, allowed, issues);
        scanShortenersInText(block.body, `${prefix}.body`, issues);
        if (block.buttonLabel) scanMergeFields(block.buttonLabel, `${prefix}.buttonLabel`, allowed, issues);
        if (block.buttonUrl) {
          scanMergeFields(block.buttonUrl, `${prefix}.buttonUrl`, allowed, issues);
          if (!isSafeTemplateUrlPattern(block.buttonUrl)) {
            issues.push({
              code: 'UNSAFE_URL',
              severity: 'error',
              path: `${prefix}.buttonUrl`,
              detail: 'Promo button URL must use https://, http://, or a single URL merge field',
            });
          } else {
            checkShortenerUrlField(block.buttonUrl, `${prefix}.buttonUrl`, issues);
          }
        }
        break;
      case 'footer':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        scanShortenersInText(block.text, `${prefix}.text`, issues);
        if (input.kind === 'transactional') scanTransactionalPromoCopy(block.text, `${prefix}.text`, issues);
        break;
    }
  }

  return issues;
}

export function lintEmailCampaignContent(input: {
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  qcLabelEnabled?: boolean;
  textBody?: string;
  abEnabled?: boolean;
  abSubjectB?: string | null;
  abPreheaderB?: string | null;
}): EmailTemplateLintIssue[] {
  const issues = lintEmailContent({
    kind: 'campaign',
    slot: null,
    subject: input.subject,
    preheader: input.preheader,
    blocks: input.blocks,
    campaignDeliveryChecks: true,
    ...(input.qcLabelEnabled !== undefined ? { qcLabelEnabled: input.qcLabelEnabled } : {}),
    ...(input.textBody !== undefined ? { textBody: input.textBody } : {}),
  });

  if (input.abEnabled) {
    const allowed = new Set(allowedMergeFieldsFor('campaign', null));
    const subjectB = input.abSubjectB ?? '';
    scanMergeFields(subjectB, 'abSubjectB', allowed, issues);
    scanShortenersInText(subjectB, 'abSubjectB', issues);
    if (isAllCapsSubject(subjectB)) {
      issues.push({
        code: 'ALL_CAPS_SUBJECT',
        severity: 'warning',
        path: 'abSubjectB',
        detail: 'Avoid writing the entire Variant B subject line in uppercase letters',
      });
    }
    if (input.qcLabelEnabled === true && !/^\[QC\]/i.test(subjectB.trimStart())) {
      issues.push({
        code: 'MISSING_QC_LABEL',
        severity: 'error',
        path: 'abSubjectB',
        detail: 'Marketing campaign Variant B subject must start with [QC] while the Vietnam label setting is enabled',
      });
    }
    if (input.abPreheaderB) {
      scanMergeFields(input.abPreheaderB, 'abPreheaderB', allowed, issues);
      scanShortenersInText(input.abPreheaderB, 'abPreheaderB', issues);
    }
  }

  return issues;
}
