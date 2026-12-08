// SPDX-License-Identifier: AGPL-3.0-only
// Checking a draft quote against the published minutes of the deal's meetings before sending (#6337, Proposal 3 on #932):
//   meetings.quoteCheck.status   whether the quote is a draft on a deal with readable published meetings, whether Vy and auto_draft allow checking, and the estimated token cost
//   meetings.quoteCheck.check    runs the caller's own Vy once over the saved draft quote and up to 3 readable published meetings (decisions and non-contact action items),
//                                returning up to 3 grounded discrepancies, each citing a real published decision or action item and a code-copied quote snippet.
// Nothing is stored or mutated; audit rows and member_vy_result hold ids and counts only.
import { z } from 'zod';
import { QUOTE_DESCRIPTION_MAX, QUOTE_LINES_MAX } from './crm-quotes.ts';
import { zId } from './schemas.ts';

export const QUOTE_CHECK_MEETINGS_MAX = 3;
export const QUOTE_CHECK_DECISIONS_MAX = 30;
export const QUOTE_CHECK_ITEMS_MAX = 30;
export const QUOTE_CHECK_LINE_CHARS_MAX = 500;
export const QUOTE_CHECK_DISCREPANCIES_MAX = 3;
export const QUOTE_CHECK_SNIPPET_MAX = 240;
export const QUOTE_CHECK_WHY_MAX = 200;
export const QUOTE_CHECK_DROPPED_MAX = 1000;
// The most the `cut` count can say; a larger count is clamped to it (#7623).
export const QUOTE_CHECK_CUT_MAX = 100_000;
export const QUOTE_CHECK_OUTPUT_TOKENS = 600;

export const QUOTE_CHECK_REASONS = [
  'off',
  'forbidden',
  'paused',
  'budget',
  'no_crm',
  'not_draft',
  'no_meetings',
  'no_minutes',
] as const;

export const QUOTE_CHECK_FIELDS = ['line', 'notes', 'terms', 'validUntil'] as const;
export const QUOTE_CHECK_STATES = ['checked', 'none', 'failed'] as const;

export const zQuoteCheckInput = z.strictObject({
  quoteId: zId,
  quoteVersion: z.number().int().min(1).optional(),
});
export type QuoteCheckInput = z.infer<typeof zQuoteCheckInput>;

export const zQuoteCheckStatus = z.strictObject({
  quoteId: zId,
  available: z.boolean(),
  enabled: z.boolean(),
  reason: z.enum(QUOTE_CHECK_REASONS).nullable(),
  meetingCount: z.number().int().min(0).max(QUOTE_CHECK_MEETINGS_MAX),
  estimate: z
    .strictObject({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      cost: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    })
    .nullable(),
});
export type QuoteCheckStatus = z.infer<typeof zQuoteCheckStatus>;

const zDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const zQuoteCheckCitation = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('decision'),
    meetingId: zId,
    heldOn: zDay,
    decisionIndex: z.number().int().min(1).max(200),
    text: z.string().min(1).max(QUOTE_CHECK_LINE_CHARS_MAX),
  }),
  z.strictObject({
    kind: z.literal('item'),
    meetingId: zId,
    heldOn: zDay,
    itemId: zId,
    text: z.string().min(1).max(QUOTE_CHECK_LINE_CHARS_MAX),
  }),
]);
export type QuoteCheckCitation = z.infer<typeof zQuoteCheckCitation>;

export const zQuoteCheckDiscrepancy = z.strictObject({
  field: z.enum(QUOTE_CHECK_FIELDS),
  lineNo: z.number().int().min(1).nullable(),
  quoteSnippet: z.string().min(1).max(QUOTE_CHECK_SNIPPET_MAX),
  citation: zQuoteCheckCitation,
  why: z.string().min(1).max(QUOTE_CHECK_WHY_MAX),
});
export type QuoteCheckDiscrepancy = z.infer<typeof zQuoteCheckDiscrepancy>;

export const zQuoteCheckAnswer = z.strictObject({
  state: z.enum(QUOTE_CHECK_STATES),
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  discrepancies: z.array(zQuoteCheckDiscrepancy).max(QUOTE_CHECK_DISCREPANCIES_MAX),
  dropped: z.number().int().min(0).max(QUOTE_CHECK_DROPPED_MAX),
  // How many decisions and action items of the meetings were not read because a meeting holds more than the check reads (QUOTE_CHECK_DECISIONS_MAX, QUOTE_CHECK_ITEMS_MAX): present only when above zero, so "no discrepancy"
  // is never taken to cover what was cut (#7623).
  cut: z.number().int().min(1).max(QUOTE_CHECK_CUT_MAX).optional(),
});
export type QuoteCheckAnswer = z.infer<typeof zQuoteCheckAnswer>;

export const zQuoteCheckQuoteLine = z.strictObject({
  lineNo: z.number().int().min(1),
  kind: z.enum(['item', 'text']),
  description: z.string().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().nullable(),
  quantity: z.string().nullable(),
  unitPrice: z.string().nullable(),
  discountPercent: z.string(),
  vatRate: z.string().nullable(),
  amount: z.string(),
});
export type QuoteCheckQuoteLine = z.infer<typeof zQuoteCheckQuoteLine>;

export const zQuoteCheckMeeting = z.strictObject({
  meetingId: zId,
  heldOn: zDay,
  decisions: z
    .array(
      z.strictObject({
        index: z.number().int().min(1).max(200),
        text: z.string().min(1).max(QUOTE_CHECK_LINE_CHARS_MAX),
      }),
    )
    .max(QUOTE_CHECK_DECISIONS_MAX),
  items: z
    .array(
      z.strictObject({
        id: zId,
        title: z.string().min(1).max(QUOTE_CHECK_LINE_CHARS_MAX),
        who: z.string().max(120),
        when: z.string().max(120),
      }),
    )
    .max(QUOTE_CHECK_ITEMS_MAX),
});
export type QuoteCheckMeeting = z.infer<typeof zQuoteCheckMeeting>;

export const zQuoteCheckFacts = z.strictObject({
  quoteId: zId,
  dealId: zId,
  language: z.enum(['vi', 'en']),
  quote: z.strictObject({
    validUntil: zDay,
    subtotal: z.string(),
    vatAmount: z.string(),
    total: z.string(),
    notes: z.string().nullable(),
    terms: z.string().nullable(),
    lines: z.array(zQuoteCheckQuoteLine).max(QUOTE_LINES_MAX),
  }),
  meetings: z.array(zQuoteCheckMeeting).max(QUOTE_CHECK_MEETINGS_MAX),
  // The decisions and action items left out by the per-meeting caps, when there are any (#7623); the answer carries it to the screen.
  cut: z.number().int().min(1).max(QUOTE_CHECK_CUT_MAX).optional(),
});
export type QuoteCheckFacts = z.infer<typeof zQuoteCheckFacts>;

export const zQuoteCheckStarted = z.strictObject({
  quoteId: zId,
  runId: zId,
});
export type QuoteCheckStarted = z.infer<typeof zQuoteCheckStarted>;
