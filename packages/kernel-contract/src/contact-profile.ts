// SPDX-License-Identifier: AGPL-3.0-only
// Contact profile suggestions (#6494 Phase 1a, #6496 Phase 1c of #6362):
// - Tier-1 deterministic read-only candidates (email, phone, taxCode, website) from verified channel
//   identities, confirmed bookings, and inbound messages;
// - Tier-2 opt-in Dy signature extraction (jobTitle, companyName, phone, website) on explicit request.
import { z } from 'zod';
import { zPartyKind } from './contacts.ts';
import { CONVERSATION_AI_STATES } from './conversations.ts';
import { zId } from './schemas.ts';

export const PROFILE_SUGGESTION_FIELDS = ['email', 'phone', 'taxCode', 'jobTitle', 'website'] as const;
export type ProfileSuggestionField = (typeof PROFILE_SUGGESTION_FIELDS)[number];

export const PROFILE_SUGGESTION_SOURCE_KINDS = [
  'email_sender',
  'whatsapp_sender',
  'conversation_message',
  'booking',
  'dy_signature',
] as const;
export type ProfileSuggestionSourceKind = (typeof PROFILE_SUGGESTION_SOURCE_KINDS)[number];

export const PROFILE_SUGGESTION_EXCERPT_MAX = 160;
export const PROFILE_EXTRACT_MESSAGES_MAX = 3;
export const PROFILE_EXTRACT_TAIL_CHARS = 1_500;
export const PROFILE_EXTRACT_BODY_CAP = 12_000;

export const PROFILE_EXTRACT_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'refused', 'failed'] as const;
export const zContactProfileExtractAiState = z.enum(PROFILE_EXTRACT_AI_STATES);
export type ContactProfileExtractAiState = z.infer<typeof zContactProfileExtractAiState>;

export const zContactProfileCurrentParty = z.strictObject({
  id: zId,
  kind: zPartyKind,
  name: z.string(),
  address: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  taxCode: z.string().nullable(),
  jobTitle: z.string().nullable(),
  website: z.string().nullable(),
  hasCompany: z.boolean().optional(),
  version: z.number().int().min(1),
});
export type ContactProfileCurrentParty = z.infer<typeof zContactProfileCurrentParty>;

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
  currentParty: zContactProfileCurrentParty,
  fields: z.array(zContactProfileSuggestionItem).max(PROFILE_SUGGESTION_FIELDS.length),
});
export type ContactProfileSuggestions = z.infer<typeof zContactProfileSuggestions>;

export const zContactProfileExtractInput = z.strictObject({
  partyId: zId,
  conversationId: zId.optional(),
});
export type ContactProfileExtractInput = z.infer<typeof zContactProfileExtractInput>;

export const zContactProfileExtractOutput = z.strictObject({
  partyId: zId,
  ai: zContactProfileExtractAiState,
  currentParty: zContactProfileCurrentParty,
  fields: z.array(zContactProfileSuggestionItem).max(PROFILE_SUGGESTION_FIELDS.length),
  companyHint: z.string().max(120).nullable(),
  tainted: z.literal(true),
});
export type ContactProfileExtractOutput = z.infer<typeof zContactProfileExtractOutput>;

export const zContactProfileExtractSourceInput = z.strictObject({
  partyId: zId,
  conversationId: zId.optional(),
});
export type ContactProfileExtractSourceInput = z.infer<typeof zContactProfileExtractSourceInput>;

export const zContactProfileExtractSourceMessage = z.strictObject({
  id: zId,
  conversationId: zId,
  body: z.string().max(PROFILE_EXTRACT_BODY_CAP),
});
export type ContactProfileExtractSourceMessage = z.infer<typeof zContactProfileExtractSourceMessage>;

export const zContactProfileExtractSourceOutput = z.strictObject({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  wordsAllowed: z.boolean(),
  currentParty: zContactProfileCurrentParty,
  missing: z.strictObject({
    phone: z.boolean(),
    jobTitle: z.boolean(),
    website: z.boolean(),
    companyName: z.boolean(),
  }),
  verifiedDomains: z.array(z.string().max(255)).max(20),
  excludedDomains: z.array(z.string().max(255)).max(10).optional(),
  messages: z.array(zContactProfileExtractSourceMessage).max(PROFILE_EXTRACT_MESSAGES_MAX),
});
export type ContactProfileExtractSourceOutput = z.infer<typeof zContactProfileExtractSourceOutput>;

export const zContactProfileExtractAuditInput = z.strictObject({
  targetPartyId: zId,
  aiState: zContactProfileExtractAiState,
  messagesCount: z.number().int().min(0).max(PROFILE_EXTRACT_MESSAGES_MAX),
  sourceChars: z.number().int().min(0).max(PROFILE_EXTRACT_MESSAGES_MAX * PROFILE_EXTRACT_TAIL_CHARS),
  fieldsCount: z.number().int().min(0).max(PROFILE_SUGGESTION_FIELDS.length),
  refusedCode: z.string().max(40).nullable(),
});
export type ContactProfileExtractAuditInput = z.infer<typeof zContactProfileExtractAuditInput>;
