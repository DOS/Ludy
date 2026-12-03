// SPDX-License-Identifier: AGPL-3.0-only
// The Email module's contract (email plan docs/plan/email.md section 3.4, issue #540): the sender domains an org sends from, the DNS records it
// publishes for each, and what the last check found.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const EMAIL_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type EmailDomainStatus = (typeof EMAIL_DOMAIN_STATUSES)[number];
export const EMAIL_RECORD_PURPOSES = ['verify', 'spf', 'dkim', 'dmarc'] as const;
export type EmailRecordPurpose = (typeof EMAIL_RECORD_PURPOSES)[number];

// A domain a person types: the screen sends it as typed and the command normalizes it (a URL, an address or an internal name is refused there).
export const zEmailDomainName = z.string().trim().min(1).max(253);

export const zEmailSenderDomainRef = z.strictObject({ id: zId });
// The add call carries no idempotency key: the key pair is made fresh for each call, so a retry is a new input; a retry after a lost answer finds the domain already there (SENDER_DOMAIN_EXISTS).
export const zEmailSenderDomainAddCall = z.strictObject({ domain: zEmailDomainName });
export const zEmailSenderDomainRefCall = z.strictObject({ id: zId, idempotencyKey: zId });

// What the API hands the add command after it made the DKIM key and sealed the private half (the credential broker, ADR-0025). The command makes the proof token itself.
export const zEmailSenderDomainAdd = z.strictObject({
  domain: zEmailDomainName,
  dkimSelector: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/),
  dkimPublicKey: z.string().regex(/^[A-Za-z0-9+/]{100,1000}={0,2}$/),
  credential: z.strictObject({ keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), envelope: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(90_000) }),
});

// What the worker's check read, recorded by the system.
export const zEmailSenderDomainRecordCheck = z.strictObject({
  id: zId,
  txtOk: z.boolean(),
  spfOk: z.boolean(),
  dkimOk: z.boolean(),
  dmarcPresent: z.boolean(),
  unavailable: z.boolean(),
});

export const zEmailDnsRecord = z.strictObject({
  purpose: z.enum(EMAIL_RECORD_PURPOSES),
  type: z.literal('TXT'),
  name: z.string(),
  value: z.string(),
  // Whether the last check found it; null before the first check or when the resolver did not answer.
  ok: z.boolean().nullable(),
});

export const zEmailSenderDomain = z.strictObject({
  id: zId,
  domain: z.string(),
  status: z.enum(EMAIL_DOMAIN_STATUSES),
  records: z.array(zEmailDnsRecord),
  // The records the last check could not read because the resolver did not answer: the status was kept.
  checkError: z.enum(['dns_unavailable']).nullable(),
  // Another org holds the domain verified: this one waits until that org removes its row.
  heldElsewhere: z.boolean(),
  // Whether marketing may go out from the domain: verified, DKIM (or SPF when MAIL_SPF_INCLUDE is set) aligned, and DMARC present.
  marketingReady: z.boolean(),
  verifiedAt: z.iso.datetime({ offset: true }).nullable(),
  failingSince: z.iso.datetime({ offset: true }).nullable(),
  checkedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type EmailSenderDomain = z.infer<typeof zEmailSenderDomain>;

export const zEmailSenderDomainList = z.strictObject({ domains: z.array(zEmailSenderDomain) });
export type EmailSenderDomainList = z.infer<typeof zEmailSenderDomainList>;

export const zEmailFromInput = z.strictObject({
  stream: z.enum(['system', 'transactional', 'marketing']),
  localPart: z.string().max(64).optional(),
  // The org's own address that replies go to, when the mail leaves from the deployment's sender (the caller knows it: the member who asked, the org's inbound address).
  replyTo: z.email().max(254).optional(),
});
export const zEmailFrom = z.strictObject({
  ok: z.boolean(),
  address: z.string().nullable(),
  name: z.string().nullable(),
  replyTo: z.string().nullable(),
  // The org domain the mail goes from; null when it goes from the deployment's own sender.
  domain: z.string().nullable(),
  code: z.enum(['MARKETING_DOMAIN_REQUIRED']).nullable(),
});
export type EmailFrom = z.infer<typeof zEmailFrom>;

// Contacts, consent ledger, topics, hosted signup forms, and CSV import (#542, email plan sections 3.6 and 3.12).
export const EMAIL_CONSENT_ACTIONS = ['opt_in', 'confirm', 'opt_out'] as const;
export type EmailConsentAction = (typeof EMAIL_CONSENT_ACTIONS)[number];
export const EMAIL_CONSENT_BASES = ['double_opt_in', 'form', 'import_attested', 'in_person', 'api', 'erasure'] as const;
export type EmailConsentBasis = (typeof EMAIL_CONSENT_BASES)[number];
export const EMAIL_SUBSCRIPTION_STATUSES = ['pending', 'subscribed', 'unsubscribed'] as const;
export type EmailSubscriptionStatus = (typeof EMAIL_SUBSCRIPTION_STATUSES)[number];
export const EMAIL_CONTACT_KINDS = ['email', 'phone'] as const;
export type EmailContactKind = (typeof EMAIL_CONTACT_KINDS)[number];
export const EMAIL_IMPORT_MAX_ROWS = 2000;
export const EMAIL_IMPORT_CONSENT_MODES = ['none', 'double_opt_in', 'import_attested'] as const;
export type EmailImportConsentMode = (typeof EMAIL_IMPORT_CONSENT_MODES)[number];
export const EMAIL_OPT_IN_TOKEN_TTL_DAYS = 7;

export const zEmailTopic = z.strictObject({
  id: zId,
  name: z.string(),
  preferenceText: z.string(),
  isDefault: z.boolean(),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  subscribedCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailTopic = z.infer<typeof zEmailTopic>;
export const zEmailTopicList = z.strictObject({ topics: z.array(zEmailTopic) });
export type EmailTopicList = z.infer<typeof zEmailTopicList>;

export const zEmailTopicCreateCall = z.strictObject({
  name: z.string().trim().min(1).max(120),
  preferenceText: z.string().trim().min(1).max(500),
  isDefault: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailTopicCreateCall = z.infer<typeof zEmailTopicCreateCall>;

export const zEmailTopicUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120).optional(),
  preferenceText: z.string().trim().min(1).max(500).optional(),
  isDefault: z.boolean().optional(),
  archived: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailTopicUpdateCall = z.infer<typeof zEmailTopicUpdateCall>;

export const zEmailSubscriptionSummary = z.strictObject({
  id: zId,
  topicId: zId,
  topicName: z.string(),
  status: z.enum(EMAIL_SUBSCRIPTION_STATUSES),
  latestEventId: zId,
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailSubscriptionSummary = z.infer<typeof zEmailSubscriptionSummary>;

export const zEmailContact = z.strictObject({
  id: zId,
  partyId: zId,
  partyName: z.string(),
  kind: z.enum(EMAIL_CONTACT_KINDS),
  valueNorm: z.string().nullable(),
  sourceTrust: z.enum(['external', 'user', 'system']),
  verifiedAt: z.iso.datetime({ offset: true }).nullable(),
  erasedAt: z.iso.datetime({ offset: true }).nullable(),
  suppressed: z.boolean(),
  suppressionScope: z.enum(['all', 'marketing']).nullable(),
  suppressionReason: z.string().nullable(),
  subscriptions: z.array(zEmailSubscriptionSummary),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailContact = z.infer<typeof zEmailContact>;

export const zEmailContactListQuery = z.strictObject({
  query: z.string().trim().max(200).optional(),
  topicId: zId.optional(),
  status: z.enum(EMAIL_SUBSCRIPTION_STATUSES).optional(),
  includeErased: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type EmailContactListQuery = z.infer<typeof zEmailContactListQuery>;
export const zEmailContactList = z.strictObject({ contacts: z.array(zEmailContact) });
export type EmailContactList = z.infer<typeof zEmailContactList>;

export const zEmailContactCreateCall = z.strictObject({
  partyId: zId.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  email: z.string().trim().min(1).max(254),
  topicIds: z.array(zId).max(50).optional(),
  consentBasis: z.enum(['form', 'in_person', 'api']).optional(),
  consentSource: z.string().trim().min(1).max(200).optional(),
  idempotencyKey: zId,
});
export type EmailContactCreateCall = z.infer<typeof zEmailContactCreateCall>;

export const zEmailConsentEventView = z.strictObject({
  id: zId,
  contactPointId: zId,
  topicId: zId,
  topicName: z.string(),
  action: z.enum(EMAIL_CONSENT_ACTIONS),
  basis: z.enum(EMAIL_CONSENT_BASES),
  source: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  occurredAt: z.iso.datetime({ offset: true }),
  createdAt: z.iso.datetime({ offset: true }),
});
export type EmailConsentEventView = z.infer<typeof zEmailConsentEventView>;

export const zEmailConsentHistoryQuery = z.strictObject({
  contactPointId: zId,
  limit: z.number().int().min(1).max(200).optional(),
});
export const zEmailConsentHistory = z.strictObject({ events: z.array(zEmailConsentEventView) });

export const zEmailSubscriptionChangeCall = z.strictObject({
  contactPointId: zId,
  topicId: zId,
  action: z.enum(['opt_in', 'opt_out']),
  basis: z.enum(['form', 'in_person', 'api']).optional(),
  source: z.string().trim().min(1).max(200).optional(),
  note: z.string().trim().max(300).optional(),
  idempotencyKey: zId,
});
export type EmailSubscriptionChangeCall = z.infer<typeof zEmailSubscriptionChangeCall>;

export const zEmailSignupForm = z.strictObject({
  id: zId,
  slug: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  topicId: zId,
  topicName: z.string(),
  consentText: z.string(),
  consentTextVersion: z.string(),
  doubleOptIn: z.boolean(),
  enabled: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailSignupForm = z.infer<typeof zEmailSignupForm>;
export const zEmailSignupFormList = z.strictObject({ forms: z.array(zEmailSignupForm) });

export const zEmailSignupFormCreateCall = z.strictObject({
  slug: z.string().trim().regex(/^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  topicId: zId,
  consentText: z.string().trim().min(1).max(1000),
  consentTextVersion: z.string().trim().min(1).max(40).optional(),
  doubleOptIn: z.boolean().optional(),
  enabled: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailSignupFormCreateCall = z.infer<typeof zEmailSignupFormCreateCall>;

export const zEmailSignupFormUpdateCall = z.strictObject({
  id: zId,
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  topicId: zId.optional(),
  consentText: z.string().trim().min(1).max(1000).optional(),
  consentTextVersion: z.string().trim().min(1).max(40).optional(),
  doubleOptIn: z.boolean().optional(),
  enabled: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailSignupFormUpdateCall = z.infer<typeof zEmailSignupFormUpdateCall>;

export const zEmailImportRowInput = z.strictObject({
  email: z.string().max(320),
  name: z.string().max(200).nullable().optional(),
  basis: z.enum(['none', 'form', 'in_person', 'api']).optional(),
});
export type EmailImportRowInput = z.infer<typeof zEmailImportRowInput>;

export const zEmailImportPreviewCall = z.strictObject({
  topicId: zId.optional(),
  rows: z.array(zEmailImportRowInput).min(1).max(EMAIL_IMPORT_MAX_ROWS),
});
export type EmailImportPreviewCall = z.infer<typeof zEmailImportPreviewCall>;

export const zEmailImportPreviewRow = z.strictObject({
  rowNumber: z.number().int().min(1),
  email: z.string(),
  normalizedEmail: z.string().nullable(),
  name: z.string().nullable(),
  basis: z.enum(['none', 'form', 'in_person', 'api']).nullable(),
  status: z.enum(['new', 'existing_contact', 'existing_party', 'duplicate_in_file', 'suppressed', 'invalid']),
  partyId: zId.nullable(),
  contactPointId: zId.nullable(),
  alreadySubscribed: z.boolean(),
});
export type EmailImportPreviewRow = z.infer<typeof zEmailImportPreviewRow>;

export const zEmailImportPreviewResult = z.strictObject({
  total: z.number().int().min(0),
  newCount: z.number().int().min(0),
  existingContactCount: z.number().int().min(0),
  existingPartyCount: z.number().int().min(0),
  duplicateInFileCount: z.number().int().min(0),
  suppressedCount: z.number().int().min(0),
  invalidCount: z.number().int().min(0),
  rows: z.array(zEmailImportPreviewRow),
});
export type EmailImportPreviewResult = z.infer<typeof zEmailImportPreviewResult>;

export const zEmailImportAttestation = z.strictObject({
  source: z.string().trim().min(1).max(200),
  basis: z.enum(['form', 'in_person', 'api']),
  consentedAt: z.iso.datetime({ offset: true }),
  consentTextVersion: z.string().trim().min(1).max(40).optional(),
  legalConfirmed: z.literal(true),
});
export type EmailImportAttestation = z.infer<typeof zEmailImportAttestation>;

export const zEmailImportCommitCall = z.strictObject({
  topicId: zId.optional(),
  consentMode: z.enum(EMAIL_IMPORT_CONSENT_MODES),
  rows: z.array(zEmailImportRowInput).min(1).max(EMAIL_IMPORT_MAX_ROWS),
  attestation: zEmailImportAttestation.optional(),
  reviewExistingChanges: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailImportCommitCall = z.infer<typeof zEmailImportCommitCall>;

export const zEmailImportCommitResult = z.strictObject({
  createdContacts: z.number().int().min(0),
  updatedContacts: z.number().int().min(0),
  contactOnlyCount: z.number().int().min(0),
  subscribedCount: z.number().int().min(0),
  pendingConfirmCount: z.number().int().min(0),
  skippedSuppressed: z.number().int().min(0),
  skippedInvalid: z.number().int().min(0),
  skippedDuplicate: z.number().int().min(0),
  skippedExistingParty: z.number().int().min(0),
});
export type EmailImportCommitResult = z.infer<typeof zEmailImportCommitResult>;

// Internal system/worker payloads for double opt-in confirmation mail.
export const zEmailSignupConfirmMailPayload = z.strictObject({
  contactPointId: zId,
  topicId: zId,
  orgName: z.string().max(200),
  topicName: z.string().max(120),
  preferenceText: z.string().max(500),
  formTitle: z.string().max(120).optional(),
  source: z.string().max(200),
  consentTextVersion: z.string().max(40),
});
export type EmailSignupConfirmMailPayload = z.infer<typeof zEmailSignupConfirmMailPayload>;
