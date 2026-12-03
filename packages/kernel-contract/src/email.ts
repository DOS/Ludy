// SPDX-License-Identifier: AGPL-3.0-only
// The Email module's contract (email plan docs/plan/email.md section 3.4-3.5, issues #540, #541):
// sender domains, block templates, immutable published template versions, sandboxed preview, and message log.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const EMAIL_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type EmailDomainStatus = (typeof EMAIL_DOMAIN_STATUSES)[number];
export const EMAIL_RECORD_PURPOSES = ['verify', 'spf', 'dkim', 'dmarc'] as const;
export type EmailRecordPurpose = (typeof EMAIL_RECORD_PURPOSES)[number];
export const EMAIL_STREAMS = ['system', 'transactional', 'marketing'] as const;
export type EmailStream = (typeof EMAIL_STREAMS)[number];

export const EMAIL_TEMPLATE_KINDS = ['transactional', 'campaign'] as const;
export type EmailTemplateKind = (typeof EMAIL_TEMPLATE_KINDS)[number];
export const EMAIL_TEMPLATE_LOCALES = ['vi', 'en'] as const;
export type EmailTemplateLocale = (typeof EMAIL_TEMPLATE_LOCALES)[number];

export const EMAIL_TEMPLATE_SLOTS = [
  'kernel.member.invite',
  'kernel.today_mail',
  'kernel.proposal.reminder',
  'kernel.usage.deferred',
  'kernel.conversation_reply',
  'finance.missing_invoices',
  'finance.payment_reminder',
  'finance.einvoice_notice',
  'crm.booking',
  'crm.quote',
  'meetings.followup',
  'meetings.summary_ready',
  'meetings.tracker_alert',
  'meetings.morning',
  'meetings.weekly',
  'projects.weekly_status',
  'projects.roadmap_otp',
  'projects.roadmap_shipped',
  'sign.invite',
  'sign.remind',
  'sign.otp',
  'sign.direct_otp',
  'sign.completed',
  'sign.delegated',
  'social.report',
  'social.notification',
  'social.digest',
] as const;
export type EmailTemplateSlot = (typeof EMAIL_TEMPLATE_SLOTS)[number];

export const EMAIL_SLOT_MERGE_FIELDS: Record<EmailTemplateSlot, readonly string[]> = {
  'kernel.member.invite': ['org_name', 'brand_name', 'inviter', 'role_label', 'accept_url', 'recipient_email', 'expires_at'],
  'kernel.today_mail': ['org_name', 'brand_name', 'app_url', 'pending_count', 'digest_date'],
  'kernel.proposal.reminder': ['org_name', 'brand_name', 'proposal_title', 'app_url', 'pending_count'],
  'kernel.usage.deferred': ['org_name', 'brand_name', 'app_url', 'limit_name'],
  'kernel.conversation_reply': ['org_name', 'brand_name', 'sender_name', 'reply_text', 'app_url'],
  'finance.missing_invoices': ['org_name', 'brand_name', 'period_label', 'missing_count', 'portal_url'],
  'finance.payment_reminder': ['org_name', 'brand_name', 'customer_name', 'invoice_number', 'amount_due', 'due_date', 'payment_url'],
  'finance.einvoice_notice': ['org_name', 'brand_name', 'customer_name', 'invoice_number', 'notice_reason'],
  'crm.booking': ['org_name', 'brand_name', 'guest_name', 'event_title', 'starts_at', 'booking_url'],
  'crm.quote': ['org_name', 'brand_name', 'customer_name', 'quote_number', 'total_amount', 'quote_url'],
  'meetings.followup': ['org_name', 'brand_name', 'meeting_title', 'summary_url', 'action_count'],
  'meetings.summary_ready': ['org_name', 'brand_name', 'summary_url'],
  'meetings.tracker_alert': ['org_name', 'brand_name', 'alert_url', 'match_count'],
  'meetings.morning': ['org_name', 'brand_name', 'meeting_count', 'meetings_url'],
  'meetings.weekly': ['org_name', 'brand_name', 'meeting_count', 'meetings_url'],
  'projects.weekly_status': ['org_name', 'brand_name', 'project_name', 'status_summary', 'project_url'],
  'projects.roadmap_otp': ['org_name', 'brand_name', 'otp_code', 'expires_minutes'],
  'projects.roadmap_shipped': ['org_name', 'brand_name', 'feature_title', 'roadmap_url'],
  'sign.invite': ['org_name', 'brand_name', 'sender_name', 'document_title', 'sign_url'],
  'sign.remind': ['org_name', 'brand_name', 'sender_name', 'document_title', 'sign_url'],
  'sign.otp': ['org_name', 'brand_name', 'otp_code', 'expires_minutes'],
  'sign.direct_otp': ['org_name', 'brand_name', 'otp_code', 'expires_minutes'],
  'sign.completed': ['org_name', 'brand_name', 'document_title', 'document_url'],
  'sign.delegated': ['org_name', 'brand_name', 'delegate_name', 'document_title', 'sign_url'],
  'social.report': ['org_name', 'brand_name', 'period_label', 'report_url'],
  'social.notification': ['org_name', 'brand_name', 'summary_text', 'app_url'],
  'social.digest': ['org_name', 'brand_name', 'period_label', 'app_url'],
};

export const EMAIL_CAMPAIGN_MERGE_FIELDS: readonly string[] = [
  'org_name',
  'brand_name',
  'recipient_name',
  'recipient_email',
  'topic_name',
  'unsubscribe_url',
  'preferences_url',
];

export const EMAIL_MESSAGE_STATUSES = [
  'queued',
  'sending',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'suppressed',
  'failed',
  'ambiguous',
] as const;
export type EmailMessageStatus = (typeof EMAIL_MESSAGE_STATUSES)[number];

export const EMAIL_EVENT_KINDS = ['delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint'] as const;
export type EmailEventKind = (typeof EMAIL_EVENT_KINDS)[number];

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
export const EMAIL_CONSENT_ORIGINS = [
  'front_desk',
  'trade_show',
  'paper_form',
  'phone_call',
  'checkout',
  'web_form',
  'api',
  'crm_sync',
  'other',
] as const;
export type EmailConsentOrigin = (typeof EMAIL_CONSENT_ORIGINS)[number];
export const EMAIL_CONSENT_VERSION_PATTERN = /^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3})$/;
export const EMAIL_CONSENT_STORED_VERSION_PATTERN =
  /^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$/;
export const EMAIL_CONSENT_SOURCE_PATTERN =
  /^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$/;
export const zEmailConsentOrigin = z.enum(EMAIL_CONSENT_ORIGINS);
export const zEmailConsentSource = z.string().regex(EMAIL_CONSENT_SOURCE_PATTERN);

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
  operatorNote: z.string().nullable().optional(),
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
  consentSource: zEmailConsentOrigin.optional(),
  note: z.string().trim().max(300).nullable().optional(),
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
  source: zEmailConsentOrigin.optional(),
  note: z.string().trim().max(300).nullable().optional(),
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
  consentTextVersion: z.string().trim().regex(EMAIL_CONSENT_VERSION_PATTERN).optional(),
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
  consentTextVersion: z.string().trim().regex(EMAIL_CONSENT_VERSION_PATTERN).optional(),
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
  source: zEmailConsentOrigin,
  basis: z.enum(['form', 'in_person', 'api']),
  consentedAt: z.iso.datetime({ offset: true }),
  consentTextVersion: z.string().trim().regex(EMAIL_CONSENT_VERSION_PATTERN).optional(),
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
  source: zEmailConsentSource,
  consentTextVersion: z.string().trim().regex(EMAIL_CONSENT_STORED_VERSION_PATTERN),
});
export type EmailSignupConfirmMailPayload = z.infer<typeof zEmailSignupConfirmMailPayload>;

export const zEmailHeadingBlock = z.strictObject({
  type: z.literal('heading'),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  text: z.string().trim().min(1).max(500),
});

export const zEmailTextBlock = z.strictObject({
  type: z.literal('text'),
  text: z.string().trim().min(1).max(5000),
  tone: z.enum(['normal', 'muted']).optional(),
  promotional: z.boolean().optional(),
});

export const zEmailButtonBlock = z.strictObject({
  type: z.literal('button'),
  label: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(1000),
  promotional: z.boolean().optional(),
});

export const zEmailImageBlock = z.strictObject({
  type: z.literal('image'),
  url: z.string().trim().min(1).max(1000),
  alt: z.string().trim().max(300),
  width: z.number().int().min(40).max(600).optional(),
});

export const zEmailDividerBlock = z.strictObject({
  type: z.literal('divider'),
});

export const zEmailColumnItem = z.strictObject({
  heading: z.string().trim().max(160).optional(),
  text: z.string().trim().min(1).max(2000),
});

export const zEmailColumnsBlock = z.strictObject({
  type: z.literal('columns'),
  columns: z.array(zEmailColumnItem).min(2).max(3),
});

export const zEmailPromoBlock = z.strictObject({
  type: z.literal('promo'),
  badge: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(2000),
  buttonLabel: z.string().trim().min(1).max(120).optional(),
  buttonUrl: z.string().trim().min(1).max(1000).optional(),
});

export const zEmailFooterBlock = z.strictObject({
  type: z.literal('footer'),
  text: z.string().trim().min(1).max(500),
});

export const zEmailBlock = z.discriminatedUnion('type', [
  zEmailHeadingBlock,
  zEmailTextBlock,
  zEmailButtonBlock,
  zEmailImageBlock,
  zEmailDividerBlock,
  zEmailColumnsBlock,
  zEmailPromoBlock,
  zEmailFooterBlock,
]);
export type EmailBlock = z.infer<typeof zEmailBlock>;

export const zEmailBlocks = z.array(zEmailBlock).min(1).max(100);

export const EMAIL_LINT_CODES = [
  'UNKNOWN_MERGE_FIELD',
  'MALFORMED_MERGE_FIELD',
  'PROMOTIONAL_IN_TRANSACTIONAL',
  'UNSAFE_URL',
] as const;
export type EmailLintCode = (typeof EMAIL_LINT_CODES)[number];

export const zEmailTemplateLintIssue = z.strictObject({
  code: z.enum(EMAIL_LINT_CODES),
  path: z.string(),
  detail: z.string(),
});
export type EmailTemplateLintIssue = z.infer<typeof zEmailTemplateLintIssue>;

export const zEmailTemplateSummary = z.strictObject({
  id: zId,
  kind: z.enum(EMAIL_TEMPLATE_KINDS),
  slot: z.enum(EMAIL_TEMPLATE_SLOTS).nullable(),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  name: z.string(),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  publishedVersion: z.number().int().min(1).nullable(),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  lintIssues: z.array(zEmailTemplateLintIssue),
});
export type EmailTemplateSummary = z.infer<typeof zEmailTemplateSummary>;

export const zEmailTemplateVersion = z.strictObject({
  id: zId,
  templateId: zId,
  version: z.number().int().min(1),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  textBody: z.string(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  publishedBy: zId,
  publishedAt: z.iso.datetime({ offset: true }),
});
export type EmailTemplateVersion = z.infer<typeof zEmailTemplateVersion>;

export const zEmailBuiltinTemplate = z.strictObject({
  slot: z.enum(EMAIL_TEMPLATE_SLOTS),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  allowedFields: z.array(z.string()),
  overridden: z.boolean(),
});
export type EmailBuiltinTemplate = z.infer<typeof zEmailBuiltinTemplate>;

export const zEmailTemplateList = z.strictObject({
  templates: z.array(zEmailTemplateSummary),
  builtins: z.array(zEmailBuiltinTemplate),
});
export type EmailTemplateList = z.infer<typeof zEmailTemplateList>;

export const zEmailTemplateRefCall = z.strictObject({ id: zId, idempotencyKey: zId });
export const zEmailTemplateGetInput = z.strictObject({ id: zId });
export const zEmailTemplateDetail = z.strictObject({
  template: zEmailTemplateSummary,
  versions: z.array(zEmailTemplateVersion),
  allowedFields: z.array(z.string()),
});
export type EmailTemplateDetail = z.infer<typeof zEmailTemplateDetail>;

export const zEmailTemplateCreateCall = z.strictObject({
  kind: z.enum(EMAIL_TEMPLATE_KINDS),
  slot: z.enum(EMAIL_TEMPLATE_SLOTS).nullable().optional(),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  idempotencyKey: zId,
});

export const zEmailTemplateUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  idempotencyKey: zId,
});

export const zEmailTemplatePublishResult = z.strictObject({
  template: zEmailTemplateSummary,
  version: zEmailTemplateVersion,
});
export type EmailTemplatePublishResult = z.infer<typeof zEmailTemplatePublishResult>;

export const zEmailPreviewTicketInput = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('template'),
    templateId: zId,
    version: z.number().int().min(1).max(100_000).optional(),
  }),
  z.strictObject({
    source: z.literal('builtin'),
    slot: z.enum(EMAIL_TEMPLATE_SLOTS),
    locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  }),
]);
export type EmailPreviewTicketInput = z.infer<typeof zEmailPreviewTicketInput>;

export const zEmailMessageListInput = z.strictObject({
  status: z.enum(EMAIL_MESSAGE_STATUSES).optional(),
  stream: z.enum(EMAIL_STREAMS).optional(),
  recipient: z.string().trim().max(320).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(5000).default(0),
});

export const zEmailMessageEventSummary = z.strictObject({
  id: zId,
  kind: z.enum(EMAIL_EVENT_KINDS),
  provider: z.string(),
  occurredAt: z.iso.datetime({ offset: true }),
});

export const zEmailMessageLogItem = z.strictObject({
  id: zId,
  stream: z.enum(EMAIL_STREAMS),
  source: z.string(),
  templateKey: z.string(),
  templateVersion: z.number().int().min(1),
  toAddress: z.string().nullable(),
  status: z.enum(EMAIL_MESSAGE_STATUSES),
  attempts: z.number().int().min(0),
  provider: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  lastEvent: zEmailMessageEventSummary.nullable(),
});
export type EmailMessageLogItem = z.infer<typeof zEmailMessageLogItem>;

export const zEmailMessageListResult = z.strictObject({
  messages: z.array(zEmailMessageLogItem),
  total: z.number().int().min(0),
});
export type EmailMessageListResult = z.infer<typeof zEmailMessageListResult>;

export const zEmailUnsubscribeTokenRevokeInput = z.strictObject({
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  contactPointId: zId.optional(),
  mailId: zId.optional(),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type EmailUnsubscribeTokenRevokeInput = z.infer<typeof zEmailUnsubscribeTokenRevokeInput>;

export const zEmailUnsubscribeTokenRevokeCall = zEmailUnsubscribeTokenRevokeInput.extend({
  idempotencyKey: zId,
});
export type EmailUnsubscribeTokenRevokeCall = z.infer<typeof zEmailUnsubscribeTokenRevokeCall>;

export const zEmailUnsubscribeTokenRevokeResult = z.strictObject({
  revoked: z.literal(true),
});
export type EmailUnsubscribeTokenRevokeResult = z.infer<typeof zEmailUnsubscribeTokenRevokeResult>;
