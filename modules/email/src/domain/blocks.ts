// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import {
  allowedMergeFieldsFor,
  isLinkShortenerUrl,
  isSafeTemplateUrlPattern,
  LINK_SHORTENER_HOSTS,
  lintEmailContent,
  type EmailBlock,
  type EmailTemplateKind,
  type EmailTemplateLintIssue,
  type EmailTemplateSlot,
} from '@ludy/kernel-contract';

export {
  allowedMergeFieldsFor as allowedFieldsFor,
  isLinkShortenerUrl,
  isSafeTemplateUrlPattern,
  LINK_SHORTENER_HOSTS,
};

export function lintEmailTemplate(input: {
  kind: EmailTemplateKind;
  slot: EmailTemplateSlot | null;
  subject: string;
  preheader: string;
  blocks: readonly EmailBlock[];
  qcLabelEnabled?: boolean;
  textBody?: string;
}): EmailTemplateLintIssue[] {
  return lintEmailContent(input);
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
