// SPDX-License-Identifier: AGPL-3.0-only
// Dy's draft of the follow-up message for a "Cần theo dõi" step (issue #3101, docs/plan/crm.md 4.4a and docs/plan/crm-quotes.md section 7): a quiet deal, a deal past its
// expected close, or a sent quote with no answer or about to expire. The facts of the message (the contact's name, the quote's number, its total as a decimal string, its link,
// the days quiet) are built by code; the model writes only a lead-in and a closing around them. The answer is a text for the person to read, edit and send: nothing is stored
// or sent by it. A person presses Send in the reply box of the conversation, or sends the email from their own mail program.
import { z } from 'zod';
import { DEAL_NEXT_STEP_REASONS } from './crm-deals.ts';
import { zId } from './schemas.ts';

// What a person may type to steer the tone: one line.
export const CRM_FOLLOWUP_HINT_MAX = 200;
export const CRM_FOLLOWUP_TEXT_MAX = 4000;
// used: Dy wrote the lead-in and the closing. off, busy, budget, failed: the fixed template words stand (the model is off, the member asked too often, the AI budget is spent,
// the call failed or its words were refused by the checks).
export const CRM_FOLLOWUP_REASONS = [
  ...DEAL_NEXT_STEP_REASONS,
  'quote_viewed',
  'customer_replied',
  'customer_bounced',
  'mst_status_changed',
] as const;
export type CrmFollowupReason = (typeof CRM_FOLLOWUP_REASONS)[number];

export const CRM_FOLLOWUP_STATES = ['used', 'off', 'busy', 'budget', 'failed'] as const;
export type CrmFollowupState = (typeof CRM_FOLLOWUP_STATES)[number];

export const zFollowupDraftInput = z.union([
  z.strictObject({
    nextStepId: zId,
    hint: z.string().trim().max(CRM_FOLLOWUP_HINT_MAX).optional(),
  }),
  z.strictObject({
    reason: z.literal('quote_viewed'),
    quoteId: zId,
    hint: z.string().trim().max(CRM_FOLLOWUP_HINT_MAX).optional(),
  }),
  z.strictObject({
    reason: z.literal('customer_replied'),
    partyId: zId,
    conversationId: zId,
    hint: z.string().trim().max(CRM_FOLLOWUP_HINT_MAX).optional(),
  }),
  z.strictObject({
    reason: z.literal('customer_bounced'),
    partyId: zId,
    dealId: zId.optional(),
    hint: z.string().trim().max(CRM_FOLLOWUP_HINT_MAX).optional(),
  }),
  z.strictObject({
    reason: z.literal('mst_status_changed'),
    partyId: zId,
    dealId: zId.optional(),
    hint: z.string().trim().max(CRM_FOLLOWUP_HINT_MAX).optional(),
  }),
]);
export type FollowupDraftInput = z.infer<typeof zFollowupDraftInput>;

export const zFollowupDrafted = z.strictObject({
  ai: z.enum(CRM_FOLLOWUP_STATES),
  reason: z.enum(CRM_FOLLOWUP_REASONS),
  // The subject of an email draft, and the text of the message (greeting, words, facts, closing). The person edits both.
  subject: z.string().max(200),
  text: z.string().min(1).max(CRM_FOLLOWUP_TEXT_MAX),
  // Where an email draft goes: the contact's address, or null when the contact has none.
  email: z.string().max(254).nullable(),
  // The quote the facts and the link are about, or null for a deal with no sent quote.
  quoteId: zId.nullable(),
  // Whether the text holds the place of the quote's link (CRM_FOLLOWUP_LINK_SLOT). Asking for a draft makes no link: the person's own crm.quote.create_link makes it when they copy
  // the text, open the email draft or put it in the reply box, and fillCrmFollowupLink puts it in that place (#3114). The person can revoke it with the quote's other links.
  hasLink: z.boolean(),
});
export type FollowupDrafted = z.infer<typeof zFollowupDrafted>;

// The place of the quote's link in a draft's text until the person uses the text (#3114). A quote link's token is kept only as its hash, so a link made for a draft that was
// never used could not be reused by a later draft: the draft holds this place instead, and a link is made only for a text that leaves. It holds no figure and no address, so the
// draft's own checks read it as a plain word.
export const CRM_FOLLOWUP_LINK_SLOT = '[liên kết xem báo giá]';

/** Whether a text, as the person has edited it, still holds the place of the quote's link: when it does not, no link is made for it. */
export const holdsCrmFollowupLink = (text: string): boolean => text.includes(CRM_FOLLOWUP_LINK_SLOT);

/** The text with the quote's link in its place. With no link (the quote has the most live links, or its links can no longer open), a line that held only the place, or the
 * place after a label such as "Xem báo giá:", is dropped, and the place is cut from any other line, so the customer never reads it. Pure. */
export function fillCrmFollowupLink(text: string, url: string | null): string {
  if (!holdsCrmFollowupLink(text)) return text;
  if (url !== null) return text.split(CRM_FOLLOWUP_LINK_SLOT).join(url);
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes(CRM_FOLLOWUP_LINK_SLOT)) {
      kept.push(line);
      continue;
    }
    const rest = line.split(CRM_FOLLOWUP_LINK_SLOT).join('');
    if (rest.trim() === '' || rest.trim().endsWith(':')) continue;
    kept.push(rest.replace(/[ \t]{2,}/g, ' ').trim());
  }
  return kept.join('\n');
}
