// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import {
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_SLOT_MERGE_FIELDS,
  type EmailBlock,
  type EmailTemplateKind,
  type EmailTemplateLintIssue,
  type EmailTemplateSlot,
} from '@ludy/kernel-contract';

export function allowedFieldsFor(kind: EmailTemplateKind, slot: EmailTemplateSlot | null): readonly string[] {
  if (kind === 'campaign') return EMAIL_CAMPAIGN_MERGE_FIELDS;
  if (!slot) return [];
  return EMAIL_SLOT_MERGE_FIELDS[slot] ?? [];
}

function scanMergeFields(
  value: string,
  path: string,
  allowed: ReadonlySet<string>,
  issues: EmailTemplateLintIssue[],
): void {
  // Reject triple braces or stray braces before parsing valid {{field}} pairs.
  let idx = 0;
  while (idx < value.length) {
    const open = value.indexOf('{{', idx);
    const close = value.indexOf('}}', idx);
    if (close !== -1 && (open === -1 || close < open)) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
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
        path,
        detail: 'Unclosed merge delimiter {{ without matching }}',
      });
      break;
    }
    const inner = value.slice(open + 2, end);
    if (inner.includes('{{')) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        path,
        detail: 'Nested {{ inside merge field',
      });
      idx = open + 2;
      continue;
    }
    const token = inner.trim();
    if (!/^[a-z0-9_]+$/.test(token) || token !== inner) {
      issues.push({
        code: 'MALFORMED_MERGE_FIELD',
        path,
        detail: `Invalid merge field syntax "{{${inner}}}"`,
      });
    } else if (!allowed.has(token)) {
      issues.push({
        code: 'UNKNOWN_MERGE_FIELD',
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
  if (/^\{\{[a-z0-9_]+\}\}$/.test(trimmed)) return true;
  const substituted = trimmed.replace(/\{\{[a-z0-9_]+\}\}/g, 'https://example.test');
  try {
    const parsed = new URL(substituted);
    if (!protocols.includes(parsed.protocol)) return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function lintEmailTemplate(input: {
  kind: EmailTemplateKind;
  slot: EmailTemplateSlot | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
}): EmailTemplateLintIssue[] {
  const issues: EmailTemplateLintIssue[] = [];
  const allowed = new Set(allowedFieldsFor(input.kind, input.slot));

  scanMergeFields(input.subject, 'subject', allowed, issues);
  if (input.preheader) {
    scanMergeFields(input.preheader, 'preheader', allowed, issues);
  }

  for (let i = 0; i < input.blocks.length; i += 1) {
    const block = input.blocks[i]!;
    const prefix = `blocks[${i}]`;

    if (input.kind === 'transactional') {
      const isPromoBlock = block.type === 'promo' || ('promotional' in block && block.promotional === true);
      if (isPromoBlock) {
        issues.push({
          code: 'PROMOTIONAL_IN_TRANSACTIONAL',
          path: prefix,
          detail: 'Transactional templates cannot contain promotional blocks or promotional content flags',
        });
      }
    }

    switch (block.type) {
      case 'heading':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        break;
      case 'text':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        break;
      case 'button':
        scanMergeFields(block.label, `${prefix}.label`, allowed, issues);
        scanMergeFields(block.url, `${prefix}.url`, allowed, issues);
        if (!isSafeTemplateUrlPattern(block.url)) {
          issues.push({
            code: 'UNSAFE_URL',
            path: `${prefix}.url`,
            detail: 'Button URL must use https://, http://, or a single URL merge field',
          });
        }
        break;
      case 'image':
        scanMergeFields(block.url, `${prefix}.url`, allowed, issues);
        scanMergeFields(block.alt, `${prefix}.alt`, allowed, issues);
        if (!isSafeTemplateUrlPattern(block.url, ['https:'])) {
          issues.push({
            code: 'UNSAFE_URL',
            path: `${prefix}.url`,
            detail: 'Image URL must use https:// or a single URL merge field',
          });
        }
        break;
      case 'divider':
        break;
      case 'columns':
        for (let c = 0; c < block.columns.length; c += 1) {
          const col = block.columns[c]!;
          if (col.heading) scanMergeFields(col.heading, `${prefix}.columns[${c}].heading`, allowed, issues);
          scanMergeFields(col.text, `${prefix}.columns[${c}].text`, allowed, issues);
        }
        break;
      case 'promo':
        if (block.badge) scanMergeFields(block.badge, `${prefix}.badge`, allowed, issues);
        scanMergeFields(block.title, `${prefix}.title`, allowed, issues);
        scanMergeFields(block.body, `${prefix}.body`, allowed, issues);
        if (block.buttonLabel) scanMergeFields(block.buttonLabel, `${prefix}.buttonLabel`, allowed, issues);
        if (block.buttonUrl) {
          scanMergeFields(block.buttonUrl, `${prefix}.buttonUrl`, allowed, issues);
          if (!isSafeTemplateUrlPattern(block.buttonUrl)) {
            issues.push({
              code: 'UNSAFE_URL',
              path: `${prefix}.buttonUrl`,
              detail: 'Promo button URL must use https://, http://, or a single URL merge field',
            });
          }
        }
        break;
      case 'footer':
        scanMergeFields(block.text, `${prefix}.text`, allowed, issues);
        break;
    }
  }

  return issues;
}

export function hashTemplateContent(input: {
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  textBody: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify({ subject: input.subject, preheader: input.preheader, blocks: input.blocks, textBody: input.textBody }))
    .digest('hex');
}
