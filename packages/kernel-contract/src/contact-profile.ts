// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic first-party contact profile suggestions (#6494, Phase 1a of #6362):
// read-only candidates extracted from verified channel identities, confirmed bookings,
// and inbound conversation messages for missing fields on a contact party.
import { z } from 'zod';
import { zPartyKind } from './contacts.ts';
import { CONVERSATION_AI_STATES } from './conversations.ts';
import { zId } from './schemas.ts';

export const PROFILE_SUGGESTION_FIELDS = ['email', 'phone', 'taxCode'] as const;
export type ProfileSuggestionField = (typeof PROFILE_SUGGESTION_FIELDS)[number];

export const PROFILE_SUGGESTION_SOURCE_KINDS = ['email_sender', 'whatsapp_sender', 'conversation_message', 'booking'] as const;
export type ProfileSuggestionSourceKind = (typeof PROFILE_SUGGESTION_SOURCE_KINDS)[number];

export const PROFILE_SUGGESTION_EXCERPT_MAX = 160;

export const zContactProfileSuggestInput = z.strictObject({
  partyId: zId,
  conversationId: zId.optional(),
});
export type ContactProfileSuggestInput = z.infer<typeof zContactProfileSuggestInput>;

export const zContactProfileSuggestionItem = z.strictObject({
  field: z.enum(PROFILE_SUGGESTION_FIELDS),
  value: z.string(),
  sourceKind: z.enum(PROFILE_SUGGESTION_SOURCE_KINDS),
  sourceId: z.string(),
  excerpt: z.string().max(PROFILE_SUGGESTION_EXCERPT_MAX),
  tainted: z.literal(true),
});
export type ContactProfileSuggestionItem = z.infer<typeof zContactProfileSuggestionItem>;

export const zContactProfileSuggestions = z.strictObject({
  partyId: zId,
  ai: z.enum(CONVERSATION_AI_STATES),
  currentParty: z.strictObject({
    id: zId,
    kind: zPartyKind,
    name: z.string(),
    address: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    taxCode: z.string().nullable(),
    version: z.number().int().min(1),
  }),
  fields: z.array(zContactProfileSuggestionItem).max(3),
});
export type ContactProfileSuggestions = z.infer<typeof zContactProfileSuggestions>;
