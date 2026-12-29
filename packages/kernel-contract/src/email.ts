// SPDX-License-Identifier: AGPL-3.0-only
// The Email module's contract (email plan docs/plan/email.md section 3.4-3.5, issues #540, #541):
// sender domains, block templates, immutable published template versions, sandboxed preview, and message log.
import { z } from 'zod';
import { LOYALTY_TIERS_MAX, zLoyaltyAmount, zLoyaltyTierCode } from './crm-loyalty.ts';
import { EMAIL_UTM_MAX_LENGTH, EMAIL_UTM_PARAM_PATTERN } from './email-utm.ts';
import { isMailAddress } from './mail-address.ts';
import { zMcpWakeUrl } from './mcp.ts';
import { zId } from './schemas.ts';

export const zEmailUtmParam = z
  .string()
  .trim()
  .min(1)
  .max(EMAIL_UTM_MAX_LENGTH)
  .regex(EMAIL_UTM_PARAM_PATTERN);

export const EMAIL_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type EmailDomainStatus = (typeof EMAIL_DOMAIN_STATUSES)[number];
export const EMAIL_DMARC_POLICIES = ['none', 'quarantine', 'reject'] as const;
export type EmailDmarcPolicy = (typeof EMAIL_DMARC_POLICIES)[number];
export const EMAIL_DMARC_DISPLAY_POLICIES = ['none', 'quarantine', 'reject', 'missing'] as const;
export type EmailDmarcDisplayPolicy = (typeof EMAIL_DMARC_DISPLAY_POLICIES)[number];
export const EMAIL_DELIVERABILITY_STATUSES = ['healthy', 'warning', 'paused'] as const;
export type EmailDeliverabilityStatus = (typeof EMAIL_DELIVERABILITY_STATUSES)[number];
export const EMAIL_MAIL_PROVIDERS = ['ses', 'resend', 'postmark', 'smtp', 'log'] as const;
export type EmailMailProvider = (typeof EMAIL_MAIL_PROVIDERS)[number];
export const EMAIL_BYO_PROVIDERS = ['resend', 'ses', 'postmark'] as const;
export type EmailByoProvider = (typeof EMAIL_BYO_PROVIDERS)[number];
export const EMAIL_PROVIDER_ACCOUNT_STATUSES = ['active', 'auth_error'] as const;
export type EmailProviderAccountStatus = (typeof EMAIL_PROVIDER_ACCOUNT_STATUSES)[number];
export const EMAIL_PROVIDER_HEALTH_CHECK_STATUSES = ['untested', 'ok', 'auth_error', 'error'] as const;
export type EmailProviderHealthCheckStatus = (typeof EMAIL_PROVIDER_HEALTH_CHECK_STATUSES)[number];
export const EMAIL_PROVIDER_SES_REGIONS = [
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-south-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-central-1',
  'eu-north-1',
  'ca-central-1',
  'sa-east-1',
] as const;
export type EmailProviderSesRegion = (typeof EMAIL_PROVIDER_SES_REGIONS)[number];
export const EMAIL_PROVIDER_ACCOUNT_BINDING = 'email_provider_account' as const;
export const EMAIL_PROVIDER_SECRET_PURPOSES = ['outbound', 'webhook'] as const;
export type EmailProviderSecretPurpose = (typeof EMAIL_PROVIDER_SECRET_PURPOSES)[number];
export function emailProviderSecretBinding(
  orgId: string,
  provider: EmailByoProvider,
  accountId: string,
  purpose: EmailProviderSecretPurpose,
): { orgId: string; provider: string; externalAccountId: string } {
  return {
    orgId,
    provider: `${EMAIL_PROVIDER_ACCOUNT_BINDING}:${provider}:${purpose}`,
    externalAccountId: accountId,
  };
}
export const EMAIL_PROVIDER_WEBHOOK_PATH_PREFIX = '/webhooks/mail/org' as const;
export const EMAIL_RECORD_PURPOSES = ['verify', 'spf', 'dkim', 'dmarc'] as const;
export type EmailRecordPurpose = (typeof EMAIL_RECORD_PURPOSES)[number];
export const EMAIL_STREAMS = ['system', 'transactional', 'marketing'] as const;
export type EmailStream = (typeof EMAIL_STREAMS)[number];

export const EMAIL_TEMPLATE_KINDS = ['transactional', 'campaign'] as const;
export type EmailTemplateKind = (typeof EMAIL_TEMPLATE_KINDS)[number];
export const EMAIL_TEMPLATE_LOCALES = ['vi', 'en'] as const;
export type EmailTemplateLocale = (typeof EMAIL_TEMPLATE_LOCALES)[number];
export const zEmailTemplateLocale = z.enum(EMAIL_TEMPLATE_LOCALES);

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
  'scheduled',
  'sending',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'suppressed',
  'failed',
  'ambiguous',
  'cancelled',
] as const;
export type EmailMessageStatus = (typeof EMAIL_MESSAGE_STATUSES)[number];

export const EMAIL_API_MAX_TAGS = 5 as const;
export const EMAIL_API_BATCH_MAX_ITEMS = 100 as const;
export const EMAIL_API_MAX_SCHEDULE_DAYS = 30 as const;
export const EMAIL_API_TAG_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const EMAIL_API_TAG_VALUE_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;

export type EmailApiTag = {
  name: string;
  value: string;
};
const zEmailApiTag: z.ZodType<EmailApiTag, EmailApiTag> = z.strictObject({
  name: z
    .string()
    .regex(EMAIL_API_TAG_NAME_RE, 'Tag name must be 1 to 64 safe ASCII characters (A-Z, a-z, 0-9, _, -)'),
  value: z
    .string()
    .regex(EMAIL_API_TAG_VALUE_RE, 'Tag value must be 1 to 64 safe ASCII characters (A-Z, a-z, 0-9, _, ., :, /, -)'),
});
export const zEmailApiTags: z.ZodType<EmailApiTag[], EmailApiTag[]> = z
  .array(zEmailApiTag)
  .max(EMAIL_API_MAX_TAGS, `At most ${EMAIL_API_MAX_TAGS} tags are allowed`)
  .superRefine((tags, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < tags.length; i += 1) {
      const name = tags[i]!.name;
      if (seen.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'name'],
          message: `Duplicate tag name "${name}"`,
        });
      } else {
        seen.add(name);
      }
    }
  });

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

// What the worker's check read, recorded by the system. Optional *Checked flags distinguish a confirmed negative read from a resolver timeout.
export const zEmailSenderDomainRecordCheck = z.strictObject({
  id: zId,
  txtOk: z.boolean(),
  spfOk: z.boolean(),
  spfCheckedInclude: z.string().max(253).nullable().optional(),
  dkimOk: z.boolean(),
  dmarcPresent: z.boolean(),
  dmarcPolicy: z.enum(EMAIL_DMARC_POLICIES).nullable().optional(),
  unavailable: z.boolean(),
  txtChecked: z.boolean().optional(),
  spfChecked: z.boolean().optional(),
  dkimChecked: z.boolean().optional(),
  dmarcChecked: z.boolean().optional(),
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
  isDefault: z.boolean(),
  dmarcPolicy: z.enum(EMAIL_DMARC_POLICIES).nullable(),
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

// The From of a transactional mail of another module that is sent by the mail worker (the meeting follow-up, #12170): the org's own verified domain with its DKIM
// selector, or null when the mail goes from the deployment's own sender (the org has no verified domain), which is what it did before.
export const zEmailTransactionalFromInput = z.strictObject({});
export const zEmailTransactionalFrom = z.strictObject({
  sender: z
    .strictObject({
      address: z.string(),
      name: z.string(),
      domain: z.string(),
      senderDomainId: z.string(),
      dkimSelector: z.string(),
    })
    .nullable(),
});
export type EmailTransactionalFrom = z.infer<typeof zEmailTransactionalFrom>;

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
  /^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chat:(?:opt_out|invite)|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$/;
export const zEmailConsentOrigin = z.enum(EMAIL_CONSENT_ORIGINS);
export const zEmailConsentSource = z.string().regex(EMAIL_CONSENT_SOURCE_PATTERN);

export const zEmailTopic = z.strictObject({
  id: zId,
  name: z.string(),
  preferenceText: z.string(),
  isDefault: z.boolean(),
  welcomeTemplateId: zId.nullable(),
  welcomeTemplateName: z.string().nullable(),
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
  welcomeTemplateId: zId.nullable().optional(),
  idempotencyKey: zId,
});
export type EmailTopicCreateCall = z.infer<typeof zEmailTopicCreateCall>;

export const zEmailTopicUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120).optional(),
  preferenceText: z.string().trim().min(1).max(500).optional(),
  isDefault: z.boolean().optional(),
  welcomeTemplateId: zId.nullable().optional(),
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
  suppressionScope: z.enum(['all', 'marketing', 'followup']).nullable(),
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

export const EMAIL_SIGNUP_ACCENT_PRESETS = ['brand', 'neutral', 'emerald', 'amber'] as const;
export type EmailSignupAccentPreset = (typeof EMAIL_SIGNUP_ACCENT_PRESETS)[number];
export const zEmailSignupAccentPreset = z.enum(EMAIL_SIGNUP_ACCENT_PRESETS);

export const EMAIL_SIGNUP_EMBED_ORIGINS_MAX = 10;
export const EMAIL_SIGNUP_BUTTON_LABEL_MAX = 80;
export const EMAIL_SIGNUP_REDIRECT_URL_MAX = 500;
export const EMAIL_SIGNUP_EMBED_ORIGIN_RE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/;
const EMAIL_SIGNUP_HOST_RE = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Validates and normalizes an HTTPS-only embed origin (no wildcards, no paths, no queries, no credentials). */
export function normalizeEmailEmbedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s\p{Cc}*?#]/u.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  const origin = parsed.origin.toLowerCase();
  if (origin !== trimmed.toLowerCase()) return null;
  if (!EMAIL_SIGNUP_EMBED_ORIGIN_RE.test(origin)) return null;
  if (parsed.port !== '') {
    if (parsed.port.startsWith('0')) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return origin;
}

/** Validates and normalizes an HTTPS-only post-submit redirect URL (no javascript:/data:/http:, no credentials, no whitespace/control chars). */
export function normalizeEmailSignupRedirectUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > EMAIL_SIGNUP_REDIRECT_URL_MAX || /[\s\p{Cc}]/u.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
  if (!EMAIL_SIGNUP_HOST_RE.test(parsed.hostname.toLowerCase())) return null;
  if (parsed.port !== '') {
    if (parsed.port.startsWith('0')) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const normalized = parsed.toString();
  if (normalized.length > EMAIL_SIGNUP_REDIRECT_URL_MAX) return null;
  return normalized;
}

function escapeEmbedHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Builds a clean, HTML-escaped <iframe> embed snippet pointing at the origin-locked ?embed=1 endpoint. */
export function buildEmailEmbedIframeSnippet(opts: {
  src: string;
  title: string;
}): string {
  const safeTitle = escapeEmbedHtmlAttr(opts.title.trim() || 'Email signup form');
  return `<iframe src="${escapeEmbedHtmlAttr(opts.src)}" title="${safeTitle}" loading="lazy" referrerpolicy="no-referrer" style="width:100%;border:0;min-height:420px;"></iframe>`;
}

export const zEmailSignupEmbedOrigin = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeEmailEmbedOrigin(value);
    if (!normalized) {
      ctx.addIssue({
        code: 'custom',
        message: 'Allowed embed origin must be an exact https://<host>[:port] origin without wildcards or path',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const zEmailSignupRedirectUrl = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const normalized = normalizeEmailSignupRedirectUrl(value);
    if (!normalized) {
      ctx.addIssue({
        code: 'custom',
        message: 'Redirect URL must be a valid https:// URL (max 500 characters)',
      });
      return z.NEVER;
    }
    return normalized;
  });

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
  embedEnabled: z.boolean(),
  embedAllowedOrigins: z.array(z.string()),
  buttonLabel: z.string().nullable(),
  accentPreset: zEmailSignupAccentPreset,
  collectPhone: z.boolean(),
  collectCompany: z.boolean(),
  redirectUrl: z.string().nullable(),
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
  embedEnabled: z.boolean().optional(),
  embedAllowedOrigins: z.array(zEmailSignupEmbedOrigin).max(EMAIL_SIGNUP_EMBED_ORIGINS_MAX).optional(),
  buttonLabel: z.string().trim().min(1).max(EMAIL_SIGNUP_BUTTON_LABEL_MAX).nullable().optional(),
  accentPreset: zEmailSignupAccentPreset.optional(),
  collectPhone: z.boolean().optional(),
  collectCompany: z.boolean().optional(),
  redirectUrl: zEmailSignupRedirectUrl.nullable().optional(),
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
  embedEnabled: z.boolean().optional(),
  embedAllowedOrigins: z.array(zEmailSignupEmbedOrigin).max(EMAIL_SIGNUP_EMBED_ORIGINS_MAX).optional(),
  buttonLabel: z.string().trim().min(1).max(EMAIL_SIGNUP_BUTTON_LABEL_MAX).nullable().optional(),
  accentPreset: zEmailSignupAccentPreset.optional(),
  collectPhone: z.boolean().optional(),
  collectCompany: z.boolean().optional(),
  redirectUrl: zEmailSignupRedirectUrl.nullable().optional(),
  idempotencyKey: zId,
});
export type EmailSignupFormUpdateCall = z.infer<typeof zEmailSignupFormUpdateCall>;

export const zEmailSignupFormAiSuggestCall = z.strictObject({
  topicId: zId,
  goal: z.string().trim().max(400).optional(),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailSignupFormAiSuggestCall = z.infer<typeof zEmailSignupFormAiSuggestCall>;

export const zEmailSignupFormAiSuggestResult = z.strictObject({
  title: z.string(),
  description: z.string(),
  buttonLabel: z.string(),
  tainted: z.literal(true),
});
export type EmailSignupFormAiSuggestResult = z.infer<typeof zEmailSignupFormAiSuggestResult>;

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
  'MISSING_TEXT_PART',
  'IMAGE_ONLY_BODY',
  'ALL_CAPS_SUBJECT',
  'LINK_SHORTENER',
  'MISSING_QC_LABEL',
  'REMOTE_IMAGE',
] as const;
export type EmailLintCode = (typeof EMAIL_LINT_CODES)[number];

export const EMAIL_LINT_SEVERITIES = ['error', 'warning'] as const;
export type EmailLintSeverity = (typeof EMAIL_LINT_SEVERITIES)[number];

export const zEmailTemplateLintIssue = z.strictObject({
  code: z.enum(EMAIL_LINT_CODES),
  severity: z.enum(EMAIL_LINT_SEVERITIES),
  path: z.string(),
  detail: z.string(),
});
export type EmailTemplateLintIssue = z.infer<typeof zEmailTemplateLintIssue>;

export const zEmailTemplateApiSlug = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/);

export const zEmailTemplateSummary = z.strictObject({
  id: zId,
  kind: z.enum(EMAIL_TEMPLATE_KINDS),
  slot: z.enum(EMAIL_TEMPLATE_SLOTS).nullable(),
  apiSlug: zEmailTemplateApiSlug.nullable(),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  name: z.string(),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  publishedVersion: z.number().int().min(1).nullable(),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  // Made by a connected AI app (#6441): the screen shows it as the AI's until a person publishes it.
  aiDrafted: z.boolean(),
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

export const EMAIL_STARTER_TEMPLATE_IDS = [
  'product_launch',
  'seasonal_promo',
  'monthly_newsletter',
  'event_invite',
  'welcome_new',
  'post_purchase_care',
] as const;
export type EmailStarterTemplateId = (typeof EMAIL_STARTER_TEMPLATE_IDS)[number];

export const EMAIL_STARTER_TEMPLATE_CATEGORIES = [
  'launch',
  'promo',
  'newsletter',
  'event',
  'welcome',
  'care',
] as const;
export type EmailStarterTemplateCategory = (typeof EMAIL_STARTER_TEMPLATE_CATEGORIES)[number];

export const zEmailStarterTemplate = z.strictObject({
  id: z.enum(EMAIL_STARTER_TEMPLATE_IDS),
  category: z.enum(EMAIL_STARTER_TEMPLATE_CATEGORIES),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(240),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240),
  blocks: zEmailBlocks,
  allowedFields: z.array(z.string()),
});
export type EmailStarterTemplate = z.infer<typeof zEmailStarterTemplate>;

export const zEmailStarterTemplateListInput = z.strictObject({
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).optional(),
  category: z.enum(EMAIL_STARTER_TEMPLATE_CATEGORIES).optional(),
});
export type EmailStarterTemplateListInput = z.infer<typeof zEmailStarterTemplateListInput>;

export const zEmailStarterTemplateList = z.strictObject({
  starters: z.array(zEmailStarterTemplate),
});
export type EmailStarterTemplateList = z.infer<typeof zEmailStarterTemplateList>;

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
  apiSlug: zEmailTemplateApiSlug.nullable().optional(),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  idempotencyKey: zId,
});

export const zEmailTemplateUpdateCall = z.strictObject({
  id: zId,
  apiSlug: zEmailTemplateApiSlug.nullable().optional(),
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
  z.strictObject({
    source: z.literal('campaign'),
    campaignId: zId,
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
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  tags: z.array(zEmailApiTag),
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

// Email E7 (#544, email plan sections 3.3, 3.6, 3.7, 3.11, 3.12):
// Audiences (lists and segments), campaigns, append-only R2 approvals, throttled recipient dispatch,
// 3-in-24h cap, [QC] label, and 7-day rolling bounce/complaint guard.
export const EMAIL_AUDIENCE_KINDS = ['list', 'segment'] as const;
export type EmailAudienceKind = (typeof EMAIL_AUDIENCE_KINDS)[number];
export const EMAIL_CAMPAIGN_STATUSES = [
  'draft',
  'in_review',
  'approved',
  'scheduled',
  'sending',
  'sent',
  'paused',
  'cancelled',
] as const;
export type EmailCampaignStatus = (typeof EMAIL_CAMPAIGN_STATUSES)[number];
export const EMAIL_CAMPAIGN_PAUSE_REASONS = ['manual', 'guard', 'domain_failing', 'daily_cap', 'monthly_cap'] as const;
export type EmailCampaignPauseReason = (typeof EMAIL_CAMPAIGN_PAUSE_REASONS)[number];
export const EMAIL_CAMPAIGN_APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type EmailCampaignApprovalDecision = (typeof EMAIL_CAMPAIGN_APPROVAL_DECISIONS)[number];
export const EMAIL_CAMPAIGN_RECIPIENT_STATUSES = [
  'pending',
  'queued',
  'skipped',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'suppressed',
  'failed',
  'ambiguous',
] as const;
export type EmailCampaignRecipientStatus = (typeof EMAIL_CAMPAIGN_RECIPIENT_STATUSES)[number];
export const EMAIL_CAMPAIGN_SKIP_REASONS = [
  'suppressed',
  'unsubscribed',
  'freq_cap_24h',
  'erased',
  'daily_cap',
  'cancelled',
] as const;
export type EmailCampaignSkipReason = (typeof EMAIL_CAMPAIGN_SKIP_REASONS)[number];
export const EMAIL_GUARD_PAUSE_REASONS = ['complaint_rate', 'hard_bounce_rate', 'both'] as const;
export type EmailGuardPauseReason = (typeof EMAIL_GUARD_PAUSE_REASONS)[number];

export const EMAIL_AB_WINNER_METRICS = ['clicks', 'delivered'] as const;
export type EmailAbWinnerMetric = (typeof EMAIL_AB_WINNER_METRICS)[number];
export const EMAIL_AB_WINNERS = ['A', 'B'] as const;
export type EmailAbWinner = (typeof EMAIL_AB_WINNERS)[number];
export const EMAIL_AB_VARIANTS = ['A', 'B', 'winner'] as const;
export type EmailAbVariant = (typeof EMAIL_AB_VARIANTS)[number];
export const EMAIL_AB_PHASES = ['test', 'remainder'] as const;
export type EmailAbPhase = (typeof EMAIL_AB_PHASES)[number];
export const EMAIL_AB_MIN_RECIPIENTS = 20;
export const EMAIL_AB_MIN_SPLIT_PERCENT = 10;
export const EMAIL_AB_MAX_SPLIT_PERCENT = 50;
export const EMAIL_AB_DEFAULT_SPLIT_PERCENT = 20;
export const EMAIL_AB_MIN_WAIT_HOURS = 1;
export const EMAIL_AB_MAX_WAIT_HOURS = 24;
export const EMAIL_AB_DEFAULT_WAIT_HOURS = 4;

export const EMAIL_MAX_24H_MARKETING_PER_ADDRESS = 3;
export const EMAIL_DEFAULT_FOUR_EYES_ABOVE = 500;
export const EMAIL_GUARD_MAX_COMPLAINT_RATE = 0.003;
export const EMAIL_GUARD_MAX_HARD_BOUNCE_RATE = 0.05;

export const EMAIL_BEHAVIOUR_PRESETS = ['bought', 'quoted', 'booked'] as const;
export type EmailBehaviourPreset = (typeof EMAIL_BEHAVIOUR_PRESETS)[number];
export const EMAIL_BEHAVIOUR_DEFAULT_DAYS = 90;
export const EMAIL_BEHAVIOUR_MIN_DAYS = 1;
export const EMAIL_BEHAVIOUR_MAX_DAYS = 365;
// Minimum segment size for behaviour presets so a tiny segment cannot identify a person (#6824).
export const EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE = 10;

export const EMAIL_SEGMENT_MATCH_MODES = ['all', 'any'] as const;
export type EmailSegmentMatchMode = (typeof EMAIL_SEGMENT_MATCH_MODES)[number];
export const EMAIL_SEGMENT_DEAL_STATUSES = ['open', 'won', 'lost'] as const;
export type EmailSegmentDealStatus = (typeof EMAIL_SEGMENT_DEAL_STATUSES)[number];
export const EMAIL_SEGMENT_MIN_DAYS = 1;
export const EMAIL_SEGMENT_MAX_DAYS = 3650;
export const EMAIL_SEGMENT_MAX_IDS = 50;

export const zEmailBehaviourFilter = z.strictObject({
  preset: z.enum(EMAIL_BEHAVIOUR_PRESETS),
  withinDays: z.number().int().min(EMAIL_BEHAVIOUR_MIN_DAYS).max(EMAIL_BEHAVIOUR_MAX_DAYS).default(EMAIL_BEHAVIOUR_DEFAULT_DAYS),
});
export type EmailBehaviourFilter = z.infer<typeof zEmailBehaviourFilter>;

export const zCrmSegmentBehaviourPartiesInput = z.strictObject({
  preset: z.enum(EMAIL_BEHAVIOUR_PRESETS),
  withinDays: z.number().int().min(EMAIL_BEHAVIOUR_MIN_DAYS).max(EMAIL_BEHAVIOUR_MAX_DAYS).default(EMAIL_BEHAVIOUR_DEFAULT_DAYS),
});
export type CrmSegmentBehaviourPartiesInput = z.infer<typeof zCrmSegmentBehaviourPartiesInput>;

export const zCrmSegmentBehaviourPartiesResult = z.strictObject({
  partyIds: z.array(zId),
});
export type CrmSegmentBehaviourPartiesResult = z.infer<typeof zCrmSegmentBehaviourPartiesResult>;

export const zCrmSegmentDealPartiesInput = z
  .strictObject({
    dealStageIds: z.array(zId).min(1).max(EMAIL_SEGMENT_MAX_IDS).optional(),
    dealStatus: z.enum(EMAIL_SEGMENT_DEAL_STATUSES).optional(),
  })
  .refine((v) => v.dealStageIds !== undefined || v.dealStatus !== undefined, {
    message: 'dealStageIds or dealStatus is required',
  });
export type CrmSegmentDealPartiesInput = z.infer<typeof zCrmSegmentDealPartiesInput>;

export const zCrmSegmentDealPartiesResult = z.strictObject({
  partyIds: z.array(zId),
});
export type CrmSegmentDealPartiesResult = z.infer<typeof zCrmSegmentDealPartiesResult>;

export const zEmailSegmentFilter = z.strictObject({
  matchMode: z.enum(EMAIL_SEGMENT_MATCH_MODES).optional(),
  topicId: zId.optional(),
  sourceTrust: z.enum(['external', 'user', 'system']).optional(),
  verifiedOnly: z.boolean().optional(),
  partyKind: z.enum(['person', 'organization']).optional(),
  query: z.string().trim().max(120).optional(),
  behaviour: zEmailBehaviourFilter.optional(),
  // CRM rules (#8944): stored in ludy_email.audience.filter jsonb, 100% backward-compatible.
  dealStageIds: z.array(zId).min(1).max(EMAIL_SEGMENT_MAX_IDS).optional(),
  dealStatus: z.enum(EMAIL_SEGMENT_DEAL_STATUSES).optional(),
  companyIds: z.array(zId).min(1).max(EMAIL_SEGMENT_MAX_IDS).optional(),
  addressQuery: z.string().trim().min(1).max(120).optional(),
  hasTaxCode: z.boolean().optional(),
  createdWithinDays: z.number().int().min(EMAIL_SEGMENT_MIN_DAYS).max(EMAIL_SEGMENT_MAX_DAYS).optional(),
  // Opt-in email activity rules (#8944, zero open-tracking pixels).
  receivedWithinDays: z.number().int().min(EMAIL_SEGMENT_MIN_DAYS).max(EMAIL_SEGMENT_MAX_DAYS).optional(),
  clickedWithinDays: z.number().int().min(EMAIL_SEGMENT_MIN_DAYS).max(EMAIL_SEGMENT_MAX_DAYS).optional(),
  neverEmailed: z.boolean().optional(),
  // Customer Loyalty Tier & repeat-buyer LTV rules (#12391, Wave F5).
  loyaltyTiers: z.array(zLoyaltyTierCode).min(1).max(LOYALTY_TIERS_MAX).optional(),
  minLtv: zLoyaltyAmount.optional(),
  repeatBuyer: z.boolean().optional(),
  // Customer Birthday Perks & Consumable Reorder Cadence rules (#12846, Wave I2).
  birthdayMonth: z.union([z.literal('current'), z.number().int().min(1).max(12)]).optional(),
  reorderDue: z.boolean().optional(),
});
export type EmailSegmentFilter = z.infer<typeof zEmailSegmentFilter>;

export const zEmailAudiencePreviewCountInput = z.strictObject({
  filter: zEmailSegmentFilter,
  topicId: zId.optional(),
});
export type EmailAudiencePreviewCountInput = z.infer<typeof zEmailAudiencePreviewCountInput>;

export const zEmailAudiencePreviewCountResult = z.strictObject({
  totalMatched: z.number().int().min(0),
  subscribedMailable: z.number().int().min(0),
});
export type EmailAudiencePreviewCountResult = z.infer<typeof zEmailAudiencePreviewCountResult>;

export const zEmailSegmentAiDraftCall = z.strictObject({
  description: z.string().trim().min(1).max(1000),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailSegmentAiDraftCall = z.infer<typeof zEmailSegmentAiDraftCall>;

export const zEmailSegmentAiDraftResult = z.strictObject({
  filter: zEmailSegmentFilter,
  suggestedName: z.string().nullable(),
  aiDrafted: z.literal(true),
});
export type EmailSegmentAiDraftResult = z.infer<typeof zEmailSegmentAiDraftResult>;

export const zEmailAudience = z.strictObject({
  id: zId,
  kind: z.enum(EMAIL_AUDIENCE_KINDS),
  name: z.string(),
  description: z.string().nullable(),
  filter: zEmailSegmentFilter,
  memberCount: z.number().int().min(0),
  archivedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailAudience = z.infer<typeof zEmailAudience>;

export const zEmailAudienceListInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export const zEmailAudienceList = z.strictObject({
  audiences: z.array(zEmailAudience),
});
export type EmailAudienceList = z.infer<typeof zEmailAudienceList>;

export const zEmailAudienceGetInput = z.strictObject({
  id: zId,
  topicId: zId.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export const zEmailAudienceContactPreview = z.strictObject({
  contactPointId: zId,
  partyId: zId,
  partyName: z.string(),
  email: z.string().nullable(),
  subscribedToTopic: z.boolean().nullable(),
  suppressed: z.boolean(),
});
export type EmailAudienceContactPreview = z.infer<typeof zEmailAudienceContactPreview>;

export const zEmailAudienceDetail = z.strictObject({
  audience: zEmailAudience,
  contacts: z.array(zEmailAudienceContactPreview),
  eligibleCount: z.number().int().min(0),
});
export type EmailAudienceDetail = z.infer<typeof zEmailAudienceDetail>;

export const zEmailAudienceCreateCall = z.strictObject({
  kind: z.enum(EMAIL_AUDIENCE_KINDS),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  filter: zEmailSegmentFilter.optional(),
  idempotencyKey: zId,
});
export type EmailAudienceCreateCall = z.infer<typeof zEmailAudienceCreateCall>;

export const zEmailAudienceUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  filter: zEmailSegmentFilter.optional(),
  archived: z.boolean().optional(),
  idempotencyKey: zId,
});
export type EmailAudienceUpdateCall = z.infer<typeof zEmailAudienceUpdateCall>;

export const zEmailAudienceMembersMutateCall = z.strictObject({
  audienceId: zId,
  contactPointIds: z.array(zId).min(1).max(500),
  idempotencyKey: zId,
});
export type EmailAudienceMembersMutateCall = z.infer<typeof zEmailAudienceMembersMutateCall>;

export const zEmailAudienceMembersAddResult = z.strictObject({
  added: z.number().int().min(0),
  alreadyPresent: z.number().int().min(0),
});
export const zEmailAudienceMembersRemoveResult = z.strictObject({
  removed: z.number().int().min(0),
});

export const zEmailCampaignApprovalView = z.strictObject({
  id: zId,
  campaignId: zId,
  revision: z.number().int().min(1),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(EMAIL_CAMPAIGN_APPROVAL_DECISIONS),
  decidedBy: zId,
  decidedByName: z.string().nullable(),
  reason: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type EmailCampaignApprovalView = z.infer<typeof zEmailCampaignApprovalView>;

export const zEmailCampaignCounts = z.strictObject({
  total: z.number().int().min(0),
  pending: z.number().int().min(0),
  queued: z.number().int().min(0),
  skipped: z.number().int().min(0),
  sent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  bounced: z.number().int().min(0),
  complained: z.number().int().min(0),
  suppressed: z.number().int().min(0),
  failed: z.number().int().min(0),
  ambiguous: z.number().int().min(0),
});
export type EmailCampaignCounts = z.infer<typeof zEmailCampaignCounts>;

export const zEmailCampaign = z.strictObject({
  id: zId,
  name: z.string(),
  topicId: zId,
  topicName: z.string(),
  audienceId: zId,
  audienceName: z.string(),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  fromLocalPart: z.string(),
  replyTo: z.string().nullable(),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  revision: z.number().int().min(1),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(EMAIL_CAMPAIGN_STATUSES),
  aiDrafted: z.boolean(),
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  pauseReason: z.enum(EMAIL_CAMPAIGN_PAUSE_REASONS).nullable(),
  cancelledAt: z.iso.datetime({ offset: true }).nullable(),
  totalRecipients: z.number().int().min(0),
  queuedCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  createdBy: zId,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  abEnabled: z.boolean(),
  abSubjectB: z.string().nullable(),
  abPreheaderB: z.string().nullable(),
  abSplitPercent: z.number().int().min(EMAIL_AB_MIN_SPLIT_PERCENT).max(EMAIL_AB_MAX_SPLIT_PERCENT).nullable(),
  abWaitHours: z.number().int().min(EMAIL_AB_MIN_WAIT_HOURS).max(EMAIL_AB_MAX_WAIT_HOURS).nullable(),
  abWinnerMetric: z.enum(EMAIL_AB_WINNER_METRICS).nullable(),
  abTestStartedAt: z.iso.datetime({ offset: true }).nullable(),
  abWinner: z.enum(EMAIL_AB_WINNERS).nullable(),
  abWinnerDecidedAt: z.iso.datetime({ offset: true }).nullable(),
  abWinnerReason: z.string().nullable(),
  utmEnabled: z.boolean(),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmContent: z.string().nullable(),
  lintIssues: z.array(zEmailTemplateLintIssue),
});
export type EmailCampaign = z.infer<typeof zEmailCampaign>;

export const zEmailCampaignListInput = z.strictObject({
  status: z.enum(EMAIL_CAMPAIGN_STATUSES).optional(),
});
export const zEmailCampaignList = z.strictObject({
  campaigns: z.array(zEmailCampaign),
});
export type EmailCampaignList = z.infer<typeof zEmailCampaignList>;

export const zEmailCampaignGetInput = z.strictObject({ id: zId });
export const zEmailCampaignRecipientView = z.strictObject({
  id: zId,
  contactPointId: zId,
  email: z.string().nullable(),
  status: z.enum(EMAIL_CAMPAIGN_RECIPIENT_STATUSES),
  skipReason: z.enum(EMAIL_CAMPAIGN_SKIP_REASONS).nullable(),
  mailMessageId: zId.nullable(),
  queuedAt: z.iso.datetime({ offset: true }).nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  abVariant: z.enum(EMAIL_AB_VARIANTS).nullable(),
  abPhase: z.enum(EMAIL_AB_PHASES).nullable(),
});
export type EmailCampaignRecipientView = z.infer<typeof zEmailCampaignRecipientView>;

export const zEmailCampaignAbVariantStats = z.strictObject({
  total: z.number().int().min(0),
  sent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  bounced: z.number().int().min(0),
  clicked: z.number().int().min(0),
  unsubscribed: z.number().int().min(0),
});
export type EmailCampaignAbVariantStats = z.infer<typeof zEmailCampaignAbVariantStats>;

export const zEmailCampaignAbAnalytics = z.strictObject({
  variantA: zEmailCampaignAbVariantStats,
  variantB: zEmailCampaignAbVariantStats,
  remainder: zEmailCampaignAbVariantStats,
});
export type EmailCampaignAbAnalytics = z.infer<typeof zEmailCampaignAbAnalytics>;

export const zEmailCampaignLinkAnalytics = z.strictObject({
  id: zId,
  revision: z.number().int().min(1),
  targetUrl: z.string(),
  clickCount: z.number().int().min(0),
  clickShare: z.number().min(0).max(1),
  lastClickedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type EmailCampaignLinkAnalytics = z.infer<typeof zEmailCampaignLinkAnalytics>;

export const zEmailCampaignLinkBreakdownItem = z.strictObject({
  rank: z.number().int().min(1),
  url: z.string(),
  totalClicks: z.number().int().min(0),
  // Zero-PII PDPL click tracking (ludy_email.campaign_link) stores aggregate counts only; never per-recipient clicks.
  uniqueClicks: z.number().int().min(0).nullable(),
  clickShare: z.number().min(0).max(1),
  lastClickedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type EmailCampaignLinkBreakdownItem = z.infer<typeof zEmailCampaignLinkBreakdownItem>;

export const zEmailCampaignLinkBreakdown = z.strictObject({
  campaignId: zId,
  clickTrackingEnabled: z.boolean(),
  totalClicks: z.number().int().min(0),
  links: z.array(zEmailCampaignLinkBreakdownItem),
});
export type EmailCampaignLinkBreakdown = z.infer<typeof zEmailCampaignLinkBreakdown>;

export const zEmailCampaignReplyThread = z.strictObject({
  conversationId: zId,
  contactName: z.string().nullable(),
  contactEmail: z.string().nullable(),
  subject: z.string().nullable(),
  preview: z.string(),
  status: z.enum(['new', 'pending', 'resolved']),
  lastInboundAt: z.iso.datetime({ offset: true }).nullable(),
  suppressionProposalId: zId.nullable(),
  suppressionStatus: z.enum(['pending', 'approved', 'executed', 'rejected', 'failed', 'expired']).nullable(),
});
export type EmailCampaignReplyThread = z.infer<typeof zEmailCampaignReplyThread>;

export const zEmailCampaignAnalytics = z.strictObject({
  sentCount: z.number().int().min(0),
  deliveredCount: z.number().int().min(0),
  bouncedCount: z.number().int().min(0),
  hardBouncedCount: z.number().int().min(0),
  softBouncedCount: z.number().int().min(0),
  complainedCount: z.number().int().min(0),
  unsubscribedCount: z.number().int().min(0),
  clickTrackingEnabled: z.boolean(),
  totalClicks: z.number().int().min(0),
  openTrackingEnabled: z.boolean(),
  openCount: z.number().int().min(0),
  links: z.array(zEmailCampaignLinkAnalytics),
  ab: zEmailCampaignAbAnalytics.nullable().optional(),
  replyCount: z.number().int().min(0).optional(),
  replies: z.array(zEmailCampaignReplyThread).optional(),
});
export type EmailCampaignAnalytics = z.infer<typeof zEmailCampaignAnalytics>;

export const EMAIL_REPLY_AI_CLASSIFY_REQUESTED_EVENT = 'email.reply.ai_classify_requested';
export const zEmailReplyAiClassifyRequestedEvent = z.strictObject({
  conversationId: zId,
  messageId: zId,
  campaignId: zId,
});
export type EmailReplyAiClassifyRequestedEvent = z.infer<typeof zEmailReplyAiClassifyRequestedEvent>;

export const zEmailCampaignDetail = z.strictObject({
  campaign: zEmailCampaign,
  estimatedEligibleCount: z.number().int().min(0),
  fourEyesRequired: z.boolean(),
  approvals: z.array(zEmailCampaignApprovalView),
  counts: zEmailCampaignCounts,
  recipients: z.array(zEmailCampaignRecipientView),
  analytics: zEmailCampaignAnalytics,
});
export type EmailCampaignDetail = z.infer<typeof zEmailCampaignDetail>;

export const zEmailCampaignLocalPart = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/)
  .refine((v) => !v.includes('..'), 'invalid local part');

export const zEmailCampaignCreateCall = z.strictObject({
  name: z.string().trim().min(1).max(120),
  topicId: zId,
  audienceId: zId,
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  fromLocalPart: zEmailCampaignLocalPart.default('no-reply'),
  replyTo: z.email().max(254).nullable().optional(),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  aiDrafted: z.boolean().optional(),
  abEnabled: z.boolean().optional(),
  abSubjectB: z.string().trim().min(1).max(240).nullable().optional(),
  abPreheaderB: z.string().trim().max(240).nullable().optional(),
  abSplitPercent: z.number().int().min(EMAIL_AB_MIN_SPLIT_PERCENT).max(EMAIL_AB_MAX_SPLIT_PERCENT).nullable().optional(),
  abWaitHours: z.number().int().min(EMAIL_AB_MIN_WAIT_HOURS).max(EMAIL_AB_MAX_WAIT_HOURS).nullable().optional(),
  abWinnerMetric: z.enum(EMAIL_AB_WINNER_METRICS).nullable().optional(),
  utmEnabled: z.boolean().optional(),
  utmSource: zEmailUtmParam.nullable().optional(),
  utmMedium: zEmailUtmParam.nullable().optional(),
  utmCampaign: zEmailUtmParam.nullable().optional(),
  utmContent: zEmailUtmParam.nullable().optional(),
  idempotencyKey: zId,
});
export type EmailCampaignCreateCall = z.infer<typeof zEmailCampaignCreateCall>;

export const zEmailCampaignUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120),
  topicId: zId,
  audienceId: zId,
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  fromLocalPart: zEmailCampaignLocalPart.default('no-reply'),
  replyTo: z.email().max(254).nullable().optional(),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  aiDrafted: z.boolean().optional(),
  abEnabled: z.boolean().optional(),
  abSubjectB: z.string().trim().min(1).max(240).nullable().optional(),
  abPreheaderB: z.string().trim().max(240).nullable().optional(),
  abSplitPercent: z.number().int().min(EMAIL_AB_MIN_SPLIT_PERCENT).max(EMAIL_AB_MAX_SPLIT_PERCENT).nullable().optional(),
  abWaitHours: z.number().int().min(EMAIL_AB_MIN_WAIT_HOURS).max(EMAIL_AB_MAX_WAIT_HOURS).nullable().optional(),
  abWinnerMetric: z.enum(EMAIL_AB_WINNER_METRICS).nullable().optional(),
  utmEnabled: z.boolean().optional(),
  utmSource: zEmailUtmParam.nullable().optional(),
  utmMedium: zEmailUtmParam.nullable().optional(),
  utmCampaign: zEmailUtmParam.nullable().optional(),
  utmContent: zEmailUtmParam.nullable().optional(),
  expectedRevision: z.number().int().min(1).optional(),
  idempotencyKey: zId,
});
export type EmailCampaignUpdateCall = z.infer<typeof zEmailCampaignUpdateCall>;

export const zEmailCampaignPickWinnerCall = z.strictObject({
  id: zId,
  winner: z.enum(EMAIL_AB_WINNERS),
  reason: z.string().trim().max(500).nullable().optional(),
  idempotencyKey: zId,
});
export type EmailCampaignPickWinnerCall = z.infer<typeof zEmailCampaignPickWinnerCall>;

export const zEmailCampaignRefCall = z.strictObject({
  id: zId,
  idempotencyKey: zId,
});
export type EmailCampaignRefCall = z.infer<typeof zEmailCampaignRefCall>;

export const zEmailCampaignCloneCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(120).optional(),
  idempotencyKey: zId,
});
export type EmailCampaignCloneCall = z.infer<typeof zEmailCampaignCloneCall>;

export const zEmailCampaignAiSummaryCall = z.strictObject({
  campaignId: zId,
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailCampaignAiSummaryCall = z.infer<typeof zEmailCampaignAiSummaryCall>;

export const zEmailCampaignAiSummaryResult = z.strictObject({
  overview: z.string(),
  takeaways: z.array(z.string()).min(1).max(3),
  tainted: z.literal(true),
});
export type EmailCampaignAiSummaryResult = z.infer<typeof zEmailCampaignAiSummaryResult>;

export const zEmailCampaignDecideCall = z.strictObject({
  id: zId,
  decision: z.enum(EMAIL_CAMPAIGN_APPROVAL_DECISIONS),
  reason: z.string().trim().max(500).nullable().optional(),
  revision: z.number().int().min(1).optional(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  idempotencyKey: zId,
});
export type EmailCampaignDecideCall = z.infer<typeof zEmailCampaignDecideCall>;

export const zEmailCampaignScheduleCall = z.strictObject({
  id: zId,
  sendAt: z.iso.datetime({ offset: true }).optional(),
  idempotencyKey: zId,
});
export type EmailCampaignScheduleCall = z.infer<typeof zEmailCampaignScheduleCall>;

export const EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL = 5 as const;
export const EMAIL_CAMPAIGN_TEST_SEND_HOURLY_CAP = 20 as const;

export const zEmailCampaignTestSendCall = z.strictObject({
  id: zId,
  memberUserIds: z.array(zId).max(10).default([]),
  emails: z
    .array(z.string().trim().toLowerCase().min(3).max(254).refine(isMailAddress, 'Invalid email address'))
    .max(EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL)
    .optional(),
  abVariant: z.enum(EMAIL_AB_WINNERS).optional(),
  idempotencyKey: zId,
});
export type EmailCampaignTestSendCall = z.infer<typeof zEmailCampaignTestSendCall>;

export const zEmailCampaignTestSendResult = z.strictObject({
  queuedCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  mailedUserIds: z.array(zId),
  mailedEmails: z.array(z.string()).optional(),
});
export type EmailCampaignTestSendResult = z.infer<typeof zEmailCampaignTestSendResult>;

export const zEmailMarketingSetting = z.strictObject({
  qcLabelEnabled: z.boolean(),
  fourEyesEnabled: z.boolean(),
  fourEyesAbove: z.number().int().min(0).max(1_000_000),
  clickTrackingEnabled: z.boolean(),
  openTrackingEnabled: z.boolean(),
  monthlySendCap: z.number().int().min(1).max(10_000_000).nullable(),
  apiDailySendCap: z.number().int().min(1).max(1_000_000),
  warmupDailyCap: z.number().int().min(1).max(1_000_000),
  maxDailyCap: z.number().int().min(1).max(1_000_000),
  guardPausedAt: z.iso.datetime({ offset: true }).nullable(),
  guardPauseReason: z.enum(EMAIL_GUARD_PAUSE_REASONS).nullable(),
  guardResumedAt: z.iso.datetime({ offset: true }).nullable(),
  guardResumeReason: z.string().nullable(),
});
export type EmailMarketingSetting = z.infer<typeof zEmailMarketingSetting>;

export const zEmailMarketingGuardMetrics = z.strictObject({
  windowDays: z.literal(7),
  sentCount: z.number().int().min(0),
  complaintCount: z.number().int().min(0),
  hardBounceCount: z.number().int().min(0),
  complaintRate: z.number().min(0),
  hardBounceRate: z.number().min(0),
  sentToday: z.number().int().min(0),
  effectiveDailyCap: z.number().int().min(1),
  sentThisMonth: z.number().int().min(0),
  effectiveMonthlyCap: z.number().int().min(1),
  apiDailySentToday: z.number().int().min(0),
  complaintsSupported: z.boolean(),
});
export type EmailMarketingGuardMetrics = z.infer<typeof zEmailMarketingGuardMetrics>;

export const zEmailMarketingStatus = z.strictObject({
  setting: zEmailMarketingSetting,
  metrics: zEmailMarketingGuardMetrics,
});
export type EmailMarketingStatus = z.infer<typeof zEmailMarketingStatus>;

export const zEmailMarketingSettingUpdateCall = z.strictObject({
  qcLabelEnabled: z.boolean().optional(),
  fourEyesEnabled: z.boolean().optional(),
  fourEyesAbove: z.number().int().min(0).max(1_000_000).optional(),
  clickTrackingEnabled: z.boolean().optional(),
  openTrackingEnabled: z.boolean().optional(),
  monthlySendCap: z.number().int().min(1).max(10_000_000).nullable().optional(),
  apiDailySendCap: z.number().int().min(1).max(1_000_000).optional(),
  idempotencyKey: zId,
});
export type EmailMarketingSettingUpdateCall = z.infer<typeof zEmailMarketingSettingUpdateCall>;

export const zEmailGuardResumeCall = z.strictObject({
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: zId,
});
export type EmailGuardResumeCall = z.infer<typeof zEmailGuardResumeCall>;

// Email E9 (#546, email plan section 3.10): deterministic content lint + EmailWriter AI drafting/rewrites.
export const EMAIL_AI_REWRITE_ACTIONS = [
  'shorten',
  'formal',
  'casual',
  'subject_variants',
  'translate_vi',
  'translate_en',
  'proofread',
  'custom',
] as const;
export type EmailAiRewriteAction = (typeof EMAIL_AI_REWRITE_ACTIONS)[number];

export const zEmailLintInput = z.strictObject({
  kind: z.enum(EMAIL_TEMPLATE_KINDS).default('campaign'),
  slot: z.enum(EMAIL_TEMPLATE_SLOTS).nullable().optional(),
  subject: z.string().max(240),
  preheader: z.string().max(240).default(''),
  blocks: z.array(zEmailBlock).max(100),
  qcLabelEnabled: z.boolean().optional(),
  abEnabled: z.boolean().optional(),
  abSubjectB: z.string().max(240).nullable().optional(),
  abPreheaderB: z.string().max(240).nullable().optional(),
});
export type EmailLintInput = z.infer<typeof zEmailLintInput>;

export const zEmailLintResult = z.strictObject({
  issues: z.array(zEmailTemplateLintIssue),
  qcLabelEnabled: z.boolean(),
  hasErrors: z.boolean(),
  hasWarnings: z.boolean(),
});
export type EmailLintResult = z.infer<typeof zEmailLintResult>;

export const zEmailCampaignAiDraftCall = z.strictObject({
  brief: z.string().trim().min(1).max(4000),
  audienceDescription: z.string().trim().max(1000).nullable().optional(),
  voice: z.string().trim().max(1200).nullable().optional(),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailCampaignAiDraftCall = z.infer<typeof zEmailCampaignAiDraftCall>;

export const zEmailCampaignAiDraftResult = z.strictObject({
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  utmCampaign: z.string().nullable().optional(),
  aiDrafted: z.literal(true),
  lintIssues: z.array(zEmailTemplateLintIssue),
});
export type EmailCampaignAiDraftResult = z.infer<typeof zEmailCampaignAiDraftResult>;

export const zEmailCampaignAiRewriteCall = z.strictObject({
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  action: z.enum(EMAIL_AI_REWRITE_ACTIONS).default('custom'),
  instruction: z.string().trim().max(500).nullable().optional(),
  voice: z.string().trim().max(1200).nullable().optional(),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailCampaignAiRewriteCall = z.infer<typeof zEmailCampaignAiRewriteCall>;

export const zEmailCampaignAiRewriteResult = z.strictObject({
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  subjectVariants: z.array(z.string()),
  aiDrafted: z.literal(true),
  lintIssues: z.array(zEmailTemplateLintIssue),
});
export type EmailCampaignAiRewriteResult = z.infer<typeof zEmailCampaignAiRewriteResult>;

export const zEmailCampaignAiPersistDraftCall = z.strictObject({
  name: z.string().trim().min(1).max(120),
  topicId: zId,
  audienceId: zId,
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  fromLocalPart: zEmailCampaignLocalPart.default('no-reply'),
  replyTo: z.email().max(254).nullable().optional(),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  utmEnabled: z.boolean().optional(),
  utmSource: zEmailUtmParam.nullable().optional(),
  utmMedium: zEmailUtmParam.nullable().optional(),
  utmCampaign: zEmailUtmParam.nullable().optional(),
  utmContent: zEmailUtmParam.nullable().optional(),
});
export type EmailCampaignAiPersistDraftCall = z.infer<typeof zEmailCampaignAiPersistDraftCall>;

export const zEmailCampaignAiPersistRewriteCall = z.strictObject({
  id: zId,
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).optional(),
  subject: z.string().trim().min(1).max(240),
  preheader: z.string().trim().max(240).default(''),
  blocks: zEmailBlocks,
  expectedRevision: z.number().int().min(1).optional(),
});
export type EmailCampaignAiPersistRewriteCall = z.infer<typeof zEmailCampaignAiPersistRewriteCall>;

// Chat opt-out & double opt-in invite from Hộp thư / Dy (#8187).
export const zEmailContactOptOutCall = z.strictObject({
  partyId: zId,
  topicId: zId.optional(),
  messageId: zId.optional(),
  idempotencyKey: zId,
});
export type EmailContactOptOutCall = z.infer<typeof zEmailContactOptOutCall>;

export const zEmailContactOptOutResult = z.strictObject({
  partyId: zId,
  scope: z.enum(['all', 'topic']),
  topicId: zId.nullable(),
  unsubscribedCount: z.number().int().min(0),
  suppressedCount: z.number().int().min(0),
});
export type EmailContactOptOutResult = z.infer<typeof zEmailContactOptOutResult>;

export const zEmailContactInviteCall = z.strictObject({
  partyId: zId,
  topicId: zId,
  messageId: zId.optional(),
  idempotencyKey: zId,
});
export type EmailContactInviteCall = z.infer<typeof zEmailContactInviteCall>;

export const zEmailContactInviteResult = z.strictObject({
  partyId: zId,
  contactPointId: zId,
  topicId: zId,
  status: z.enum(['pending', 'already_subscribed', 'suppressed']),
  queued: z.boolean(),
});
export type EmailContactInviteResult = z.infer<typeof zEmailContactInviteResult>;

// Multi-step drip email automation sequences (#8770, #11817).
export const EMAIL_SEQUENCE_TRIGGER_KINDS = [
  'topic_subscribed',
  'tag_added',
  'deal_won',
  'deal_lost',
  'manual_api',
] as const;
export type EmailSequenceTriggerKind = (typeof EMAIL_SEQUENCE_TRIGGER_KINDS)[number];

export const EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH = 50;

export const zEmailSequenceTriggerConfig = z.strictObject({
  tag: z
    .string()
    .trim()
    .min(1)
    .max(EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH)
    .regex(/^\P{Cc}*$/u)
    .optional(),
  stageId: zId.optional(),
});
export type EmailSequenceTriggerConfig = z.infer<typeof zEmailSequenceTriggerConfig>;

export function normalizeEmailSequenceTriggerConfig(
  triggerKind: EmailSequenceTriggerKind,
  raw: EmailSequenceTriggerConfig | null | undefined,
): { ok: true; value: EmailSequenceTriggerConfig | null } | { ok: false; message: string } {
  const rawTag = raw?.tag;
  const rawStageId = raw?.stageId;

  if (triggerKind === 'topic_subscribed' || triggerKind === 'manual_api') {
    if (rawTag !== undefined || rawStageId !== undefined) {
      return {
        ok: false,
        message: 'Điều kiện kích hoạt này không nhận cấu hình thẻ hay giai đoạn',
      };
    }
    return { ok: true, value: null };
  }

  if (triggerKind === 'tag_added') {
    if (rawStageId !== undefined) {
      return {
        ok: false,
        message: 'Điều kiện gắn thẻ không nhận mã giai đoạn cơ hội',
      };
    }
    if (typeof rawTag !== 'string') {
      return {
        ok: false,
        message: 'Cần nhập tên thẻ CRM cho điều kiện kích hoạt khi gắn thẻ',
      };
    }
    const collapsed = rawTag.replace(/\s+/g, ' ').trim();
    if (
      collapsed.length === 0 ||
      collapsed.length > EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH ||
      /\p{Cc}/u.test(collapsed)
    ) {
      return {
        ok: false,
        message: `Tên thẻ CRM không hợp lệ (1 đến ${EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH} ký tự, không chứa ký tự điều khiển)`,
      };
    }
    return { ok: true, value: { tag: collapsed } };
  }

  // deal_won | deal_lost
  if (rawTag !== undefined) {
    return {
      ok: false,
      message: 'Điều kiện thắng hoặc thua cơ hội không nhận cấu hình thẻ CRM',
    };
  }
  if (rawStageId === undefined) {
    return { ok: true, value: null };
  }
  const parsedStage = zId.safeParse(rawStageId);
  if (!parsedStage.success) {
    return {
      ok: false,
      message: 'Mã giai đoạn cơ hội không hợp lệ',
    };
  }
  return { ok: true, value: { stageId: parsedStage.data } };
}

export const EMAIL_SEQUENCE_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'] as const;
export type EmailSequenceStatus = (typeof EMAIL_SEQUENCE_STATUSES)[number];

export const EMAIL_SEQUENCE_ENROLLMENT_STATUSES = [
  'active',
  'completed',
  'stopped_unsubscribed',
  'stopped_replied',
  'stopped_suppressed',
  'stopped_manual',
  'paused',
] as const;
export type EmailSequenceEnrollmentStatus = (typeof EMAIL_SEQUENCE_ENROLLMENT_STATUSES)[number];

export const EMAIL_SEQUENCE_MAX_STEPS = 10;
export const EMAIL_SEQUENCE_MAX_DELAY_HOURS = 2160;

const NO_CTRL_RE = /^\P{Cc}*$/u;
const HEX64_RE = /^[0-9a-f]{64}$/;

export const zEmailSequenceStepInput = z.strictObject({
  stepOrder: z.number().int().min(1).max(EMAIL_SEQUENCE_MAX_STEPS),
  delayHours: z.number().int().min(0).max(EMAIL_SEQUENCE_MAX_DELAY_HOURS),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
  subject: z.string().trim().min(1).max(200).regex(NO_CTRL_RE),
  preheader: z.string().trim().max(200).regex(NO_CTRL_RE).nullable().optional(),
  blocks: zEmailBlocks,
});
export type EmailSequenceStepInput = z.infer<typeof zEmailSequenceStepInput>;

export const zEmailSequenceStepView = z.strictObject({
  id: zId,
  stepOrder: z.number().int().min(1).max(EMAIL_SEQUENCE_MAX_STEPS),
  delayHours: z.number().int().min(0).max(EMAIL_SEQUENCE_MAX_DELAY_HOURS),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  subject: z.string(),
  preheader: z.string().nullable(),
  blocks: zEmailBlocks,
  contentHash: z.string().regex(HEX64_RE),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EmailSequenceStepView = z.infer<typeof zEmailSequenceStepView>;

export const zEmailSequenceEnrollmentCounts = z.strictObject({
  active: z.number().int().min(0),
  completed: z.number().int().min(0),
  stoppedUnsubscribed: z.number().int().min(0),
  stoppedReplied: z.number().int().min(0),
  stoppedSuppressed: z.number().int().min(0),
  stoppedManual: z.number().int().min(0),
  paused: z.number().int().min(0),
  total: z.number().int().min(0),
});
export type EmailSequenceEnrollmentCounts = z.infer<typeof zEmailSequenceEnrollmentCounts>;

export const zEmailSequenceEnrollmentView = z.strictObject({
  id: zId,
  sequenceId: zId,
  contactPointId: zId,
  contactEmail: z.string().nullable(),
  contactName: z.string().nullable(),
  status: z.enum(EMAIL_SEQUENCE_ENROLLMENT_STATUSES),
  currentStep: z.number().int().min(0).max(EMAIL_SEQUENCE_MAX_STEPS),
  nextSendAt: z.string().nullable(),
  enrolledAt: z.string(),
  completedAt: z.string().nullable(),
  stoppedAt: z.string().nullable(),
});
export type EmailSequenceEnrollmentView = z.infer<typeof zEmailSequenceEnrollmentView>;

export const zEmailSequenceSummary = z.strictObject({
  id: zId,
  name: z.string(),
  topicId: zId,
  topicName: z.string(),
  triggerKind: z.enum(EMAIL_SEQUENCE_TRIGGER_KINDS),
  triggerConfig: zEmailSequenceTriggerConfig.nullable(),
  status: z.enum(EMAIL_SEQUENCE_STATUSES),
  stopOnReply: z.boolean(),
  stopOnUnsubscribe: z.boolean(),
  utmEnabled: z.boolean(),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmContent: z.string().nullable(),
  currentContentHash: z.string().regex(HEX64_RE),
  approvedContentHash: z.string().regex(HEX64_RE).nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  aiDrafted: z.boolean(),
  stepCount: z.number().int().min(0),
  counts: zEmailSequenceEnrollmentCounts,
  createdBy: zId.nullable(),
  updatedBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EmailSequenceSummary = z.infer<typeof zEmailSequenceSummary>;

export const zEmailSequenceDetail = zEmailSequenceSummary.extend({
  steps: z.array(zEmailSequenceStepView),
  enrollments: z.array(zEmailSequenceEnrollmentView),
  stepCounts: z.array(
    z.strictObject({
      stepOrder: z.number().int().min(1).max(EMAIL_SEQUENCE_MAX_STEPS),
      count: z.number().int().min(0),
    }),
  ),
});
export type EmailSequenceDetail = z.infer<typeof zEmailSequenceDetail>;

export const zEmailSequenceListInput = z.strictObject({
  status: z.enum(EMAIL_SEQUENCE_STATUSES).optional(),
  topicId: zId.optional(),
  triggerKind: z.enum(EMAIL_SEQUENCE_TRIGGER_KINDS).optional(),
});
export type EmailSequenceListInput = z.infer<typeof zEmailSequenceListInput>;

export const zEmailSequenceList = z.strictObject({
  sequences: z.array(zEmailSequenceSummary),
});
export type EmailSequenceList = z.infer<typeof zEmailSequenceList>;

export const zEmailSequenceGetInput = z.strictObject({
  id: zId,
});
export type EmailSequenceGetInput = z.infer<typeof zEmailSequenceGetInput>;

export const zEmailSequenceCreateCall = z.strictObject({
  name: z.string().trim().min(1).max(160).regex(NO_CTRL_RE),
  topicId: zId,
  triggerKind: z.enum(EMAIL_SEQUENCE_TRIGGER_KINDS).default('topic_subscribed'),
  triggerConfig: zEmailSequenceTriggerConfig.nullable().optional(),
  stopOnReply: z.boolean().default(true),
  stopOnUnsubscribe: z.boolean().default(true),
  utmEnabled: z.boolean().default(true),
  utmSource: zEmailUtmParam.nullable().optional(),
  utmMedium: zEmailUtmParam.nullable().optional(),
  utmCampaign: zEmailUtmParam.nullable().optional(),
  utmContent: zEmailUtmParam.nullable().optional(),
  aiDrafted: z.boolean().default(false),
  steps: z.array(zEmailSequenceStepInput).min(1).max(EMAIL_SEQUENCE_MAX_STEPS),
  idempotencyKey: zId,
});
export type EmailSequenceCreateCall = z.infer<typeof zEmailSequenceCreateCall>;

export const zEmailSequenceUpdateCall = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(160).regex(NO_CTRL_RE).optional(),
  topicId: zId.optional(),
  triggerKind: z.enum(EMAIL_SEQUENCE_TRIGGER_KINDS).optional(),
  triggerConfig: zEmailSequenceTriggerConfig.nullable().optional(),
  stopOnReply: z.boolean().optional(),
  stopOnUnsubscribe: z.boolean().optional(),
  utmEnabled: z.boolean().optional(),
  utmSource: zEmailUtmParam.nullable().optional(),
  utmMedium: zEmailUtmParam.nullable().optional(),
  utmCampaign: zEmailUtmParam.nullable().optional(),
  utmContent: zEmailUtmParam.nullable().optional(),
  aiDrafted: z.boolean().optional(),
  steps: z.array(zEmailSequenceStepInput).min(1).max(EMAIL_SEQUENCE_MAX_STEPS).optional(),
  idempotencyKey: zId,
});
export type EmailSequenceUpdateCall = z.infer<typeof zEmailSequenceUpdateCall>;

export const zEmailSequenceRefCall = z.strictObject({
  id: zId,
  idempotencyKey: zId,
});
export type EmailSequenceRefCall = z.infer<typeof zEmailSequenceRefCall>;

export const zEmailSequenceDecideCall = z.strictObject({
  id: zId,
  decision: z.enum(['approve', 'reject']),
  expectedContentHash: z.string().regex(HEX64_RE),
  reason: z.string().trim().max(500).nullable().optional(),
  idempotencyKey: zId,
});
export type EmailSequenceDecideCall = z.infer<typeof zEmailSequenceDecideCall>;

export const zEmailSequenceStopEnrollmentCall = z.strictObject({
  enrollmentId: zId,
  idempotencyKey: zId,
});
export type EmailSequenceStopEnrollmentCall = z.infer<typeof zEmailSequenceStopEnrollmentCall>;

export const zEmailSequenceEnrollCall = z.strictObject({
  sequenceId: zId,
  contactPointId: zId,
  idempotencyKey: zId,
});
export type EmailSequenceEnrollCall = z.infer<typeof zEmailSequenceEnrollCall>;

export const zEmailSequenceEnrollResult = z.strictObject({
  enrollment: zEmailSequenceEnrollmentView,
  alreadyEnrolled: z.boolean(),
});
export type EmailSequenceEnrollResult = z.infer<typeof zEmailSequenceEnrollResult>;

export const zEmailSequenceCrmTriggerInput = z.discriminatedUnion('triggerKind', [
  z.strictObject({
    triggerKind: z.literal('tag_added'),
    partyIds: z.array(zId).min(1).max(100),
    tags: z.array(z.string().trim().min(1).max(EMAIL_SEQUENCE_TRIGGER_TAG_MAX_LENGTH).regex(NO_CTRL_RE)).min(1).max(50),
  }),
  z.strictObject({
    triggerKind: z.literal('deal_won'),
    partyIds: z.array(zId).min(1).max(50),
    stageId: zId,
  }),
  z.strictObject({
    triggerKind: z.literal('deal_lost'),
    partyIds: z.array(zId).min(1).max(50),
    stageId: zId,
  }),
]);
export type EmailSequenceCrmTriggerInput = z.infer<typeof zEmailSequenceCrmTriggerInput>;

export const zEmailSequenceCrmTriggerResult = z.strictObject({
  matchedSequences: z.number().int().min(0),
  enrolledCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
});
export type EmailSequenceCrmTriggerResult = z.infer<typeof zEmailSequenceCrmTriggerResult>;

export const zEmailSequenceAiDraftCall = z.strictObject({
  goal: z.string().trim().min(1).max(2000),
  topicName: z.string().trim().max(160).nullable().optional(),
  voice: z.string().trim().max(1200).nullable().optional(),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailSequenceAiDraftCall = z.infer<typeof zEmailSequenceAiDraftCall>;

export const zEmailSequenceAiDraftStep = z.strictObject({
  stepOrder: z.number().int().min(1).max(3),
  delayHours: z.number().int().min(0).max(EMAIL_SEQUENCE_MAX_DELAY_HOURS),
  locale: z.enum(EMAIL_TEMPLATE_LOCALES),
  subject: z.string(),
  preheader: z.string(),
  blocks: zEmailBlocks,
  lintIssues: z.array(zEmailTemplateLintIssue),
});
export type EmailSequenceAiDraftStep = z.infer<typeof zEmailSequenceAiDraftStep>;

export const zEmailSequenceAiDraftResult = z.strictObject({
  name: z.string(),
  utmCampaign: z.string().nullable().optional(),
  steps: z.array(zEmailSequenceAiDraftStep).min(1).max(3),
  aiDrafted: z.literal(true),
});
export type EmailSequenceAiDraftResult = z.infer<typeof zEmailSequenceAiDraftResult>;

// Email send-time suggestion (#9835, docs/plan/crm.md section 10.4): deterministic per-weekday/hour
// aggregation over the last 90 days of delivered, click, and reply events in Asia/Ho_Chi_Minh (never open pixels).
export const EMAIL_SEND_TIME_WINDOW_DAYS = 90 as const;
export const EMAIL_SEND_TIME_TIMEZONE = 'Asia/Ho_Chi_Minh' as const;
export const EMAIL_SEND_TIME_MIN_DELIVERED = 20 as const;
export const EMAIL_SEND_TIME_MIN_ENGAGEMENT = 3 as const;

export const EMAIL_SEND_TIME_SOURCES = ['history', 'default'] as const;
export type EmailSendTimeSource = (typeof EMAIL_SEND_TIME_SOURCES)[number];

export const EMAIL_SEND_TIME_FALLBACK_REASONS = [
  'insufficient_deliveries',
  'insufficient_engagement',
] as const;
export type EmailSendTimeFallbackReason = (typeof EMAIL_SEND_TIME_FALLBACK_REASONS)[number];

export const EMAIL_SEND_TIME_EXPLANATION_SOURCES = ['deterministic', 'ai'] as const;
export type EmailSendTimeExplanationSource = (typeof EMAIL_SEND_TIME_EXPLANATION_SOURCES)[number];

export const zEmailCampaignSendTimeQueryInput = z.strictObject({
  audienceId: zId,
  campaignId: zId.optional(),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailCampaignSendTimeQueryInput = z.infer<typeof zEmailCampaignSendTimeQueryInput>;

export const zEmailCampaignSendTimeSuggestInput = zEmailCampaignSendTimeQueryInput.extend({
  rephraseWithAi: z.boolean().optional(),
});
export type EmailCampaignSendTimeSuggestInput = z.infer<typeof zEmailCampaignSendTimeSuggestInput>;

export const zEmailCampaignSendTimeSlot = z.strictObject({
  // ISO weekday in Asia/Ho_Chi_Minh: 1 = Monday .. 7 = Sunday.
  weekday: z.number().int().min(1).max(7),
  // Local hour in Asia/Ho_Chi_Minh: 0 .. 23.
  hour: z.number().int().min(0).max(23),
  // Next upcoming occurrence in Asia/Ho_Chi_Minh formatted with +07:00 offset.
  suggestedSendAt: z.iso.datetime({ offset: true }),
  deliveredCount: z.number().int().min(0),
  clickCount: z.number().int().min(0),
  replyCount: z.number().int().min(0),
  score: z.number().min(0),
});
export type EmailCampaignSendTimeSlot = z.infer<typeof zEmailCampaignSendTimeSlot>;

export const zEmailCampaignSendTimeSample = z.strictObject({
  windowDays: z.literal(EMAIL_SEND_TIME_WINDOW_DAYS),
  deliveredCount: z.number().int().min(0),
  clickCount: z.number().int().min(0),
  replyCount: z.number().int().min(0),
  minDelivered: z.number().int().min(1),
  minEngagement: z.number().int().min(1),
});
export type EmailCampaignSendTimeSample = z.infer<typeof zEmailCampaignSendTimeSample>;

export const zEmailCampaignSendTimeSuggestion = z.strictObject({
  audienceId: zId,
  timezone: z.literal(EMAIL_SEND_TIME_TIMEZONE),
  source: z.enum(EMAIL_SEND_TIME_SOURCES),
  fallbackReason: z.enum(EMAIL_SEND_TIME_FALLBACK_REASONS).nullable(),
  slots: z.array(zEmailCampaignSendTimeSlot).min(1).max(2),
  sample: zEmailCampaignSendTimeSample,
  explanation: z.string().min(1),
  explanationSource: z.enum(EMAIL_SEND_TIME_EXPLANATION_SOURCES),
});
export type EmailCampaignSendTimeSuggestion = z.infer<typeof zEmailCampaignSendTimeSuggestion>;

// External Email API v1 observability dashboard and daily usage monitor (#10559):
// read-only owner/admin overview of today's UTC send counter against api_daily_send_cap,
// 30-day delivery health counts, and paginated PII-masked message log strictly for source = 'email.api_v1'.
export const EMAIL_API_USAGE_WINDOW_DAYS = 30 as const;
export const EMAIL_API_USAGE_DEFAULT_CAP = 1000 as const;
export const EMAIL_API_USAGE_DEFAULT_LIMIT = 20 as const;
export const EMAIL_API_USAGE_MAX_LIMIT = 50 as const;
export const EMAIL_API_USAGE_MAX_OFFSET = 1000 as const;

export const zEmailApiUsageOverviewInput = z.strictObject({
  status: z.enum(EMAIL_MESSAGE_STATUSES).optional(),
  limit: z.number().int().min(1).max(EMAIL_API_USAGE_MAX_LIMIT).default(EMAIL_API_USAGE_DEFAULT_LIMIT),
  offset: z.number().int().min(0).max(EMAIL_API_USAGE_MAX_OFFSET).default(0),
});
export type EmailApiUsageOverviewInput = z.infer<typeof zEmailApiUsageOverviewInput>;

export const zEmailApiUsageCounts = z.strictObject({
  total: z.number().int().min(0),
  queued: z.number().int().min(0),
  scheduled: z.number().int().min(0),
  sending: z.number().int().min(0),
  sent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  bounced: z.number().int().min(0),
  complained: z.number().int().min(0),
  failed: z.number().int().min(0),
  suppressed: z.number().int().min(0),
  ambiguous: z.number().int().min(0),
  cancelled: z.number().int().min(0),
});
export type EmailApiUsageCounts = z.infer<typeof zEmailApiUsageCounts>;

export const zEmailApiUsageMessageItem = z.strictObject({
  id: zId,
  status: z.enum(EMAIL_MESSAGE_STATUSES),
  templateKey: z.string(),
  recipientMasked: z.string().nullable(),
  errorCode: z.string().nullable(),
  attempts: z.number().int().min(0),
  createdAt: z.iso.datetime({ offset: true }),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailApiUsageMessageItem = z.infer<typeof zEmailApiUsageMessageItem>;

export const zEmailApiUsageOverviewResult = z.strictObject({
  utcDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  todaySentCount: z.number().int().min(0),
  dailySendCap: z.number().int().min(1).max(1_000_000),
  windowDays: z.literal(EMAIL_API_USAGE_WINDOW_DAYS),
  counts: zEmailApiUsageCounts,
  filteredTotal: z.number().int().min(0),
  messages: z.array(zEmailApiUsageMessageItem),
});
export type EmailApiUsageOverviewResult = z.infer<typeof zEmailApiUsageOverviewResult>;

// ---------------------------------------------------------------------------
// External Email API v1.1 Slice 3 (#10370): Signed HMAC outbound delivery webhooks,
// dual-secret rotation, and PII-minimal delivery logs
// ---------------------------------------------------------------------------
export const EMAIL_MAX_WEBHOOKS = 10;

export const EMAIL_WEBHOOK_EVENT_TYPES = [
  'email.delivered',
  'email.bounced',
  'email.complained',
  'email.unsubscribed',
] as const;
export type EmailWebhookEventType = (typeof EMAIL_WEBHOOK_EVENT_TYPES)[number];
export const zEmailWebhookEventType = z.enum(EMAIL_WEBHOOK_EVENT_TYPES);

export const EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES = [...EMAIL_WEBHOOK_EVENT_TYPES, 'ping'] as const;
export type EmailWebhookDeliveryEventType = (typeof EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES)[number];
export const zEmailWebhookDeliveryEventType = z.enum(EMAIL_WEBHOOK_DELIVERY_EVENT_TYPES);

export const EMAIL_WEBHOOK_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'dropped'] as const;
export type EmailWebhookDeliveryStatus = (typeof EMAIL_WEBHOOK_DELIVERY_STATUSES)[number];
export const zEmailWebhookDeliveryStatus = z.enum(EMAIL_WEBHOOK_DELIVERY_STATUSES);

export const EMAIL_WEBHOOK_LAST_STATUSES = ['sent', 'failed'] as const;
export type EmailWebhookLastStatus = (typeof EMAIL_WEBHOOK_LAST_STATUSES)[number];
export const zEmailWebhookLastStatus = z.enum(EMAIL_WEBHOOK_LAST_STATUSES);

export const EMAIL_WEBHOOK_PAUSED_REASONS = ['failing'] as const;
export type EmailWebhookPausedReason = (typeof EMAIL_WEBHOOK_PAUSED_REASONS)[number];
export const zEmailWebhookPausedReason = z.enum(EMAIL_WEBHOOK_PAUSED_REASONS);

export const EMAIL_WEBHOOK_BOUNCE_TYPES = ['hard', 'soft'] as const;
export type EmailWebhookBounceType = (typeof EMAIL_WEBHOOK_BOUNCE_TYPES)[number];
export const zEmailWebhookBounceType = z.enum(EMAIL_WEBHOOK_BOUNCE_TYPES);

const zEmailWebhookInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
const zEmailWebhookHint = z.string().regex(/^whk_[0-9a-f]{8}$/);

export type ZEmailWebhookPingPayloadShape = {
  eventId: string;
  eventType: 'ping';
  occurredAt: string;
  orgId: string;
  status: 'ok';
};
export const zEmailWebhookPingPayload: z.ZodType<ZEmailWebhookPingPayloadShape, ZEmailWebhookPingPayloadShape> =
  z.strictObject({
    eventId: zId,
    eventType: z.literal('ping'),
    occurredAt: zEmailWebhookInstant,
    orgId: zId,
    status: z.literal('ok'),
  });

export type ZEmailWebhookMessagePayloadShape = {
  eventId: string;
  eventType: 'email.delivered' | 'email.bounced' | 'email.complained';
  occurredAt: string;
  orgId: string;
  messageId: string;
  status: 'delivered' | 'bounced' | 'complained';
  bounceType?: EmailWebhookBounceType | undefined;
  tags?: EmailApiTag[] | undefined;
};
export const zEmailWebhookMessagePayload: z.ZodType<
  ZEmailWebhookMessagePayloadShape,
  ZEmailWebhookMessagePayloadShape
> = z.strictObject({
  eventId: zId,
  eventType: z.enum(['email.delivered', 'email.bounced', 'email.complained']),
  occurredAt: zEmailWebhookInstant,
  orgId: zId,
  messageId: zId,
  status: z.enum(['delivered', 'bounced', 'complained']),
  bounceType: zEmailWebhookBounceType.optional(),
  tags: zEmailApiTags.optional(),
});

export type ZEmailWebhookUnsubscribedPayloadShape = {
  eventId: string;
  eventType: 'email.unsubscribed';
  occurredAt: string;
  orgId: string;
  contactId: string;
  status: 'unsubscribed';
  topicId?: string | undefined;
};
export const zEmailWebhookUnsubscribedPayload: z.ZodType<
  ZEmailWebhookUnsubscribedPayloadShape,
  ZEmailWebhookUnsubscribedPayloadShape
> = z.strictObject({
  eventId: zId,
  eventType: z.literal('email.unsubscribed'),
  occurredAt: zEmailWebhookInstant,
  orgId: zId,
  contactId: zId,
  status: z.literal('unsubscribed'),
  topicId: zId.optional(),
});

export const zEmailWebhookPayload = z.union([
  zEmailWebhookPingPayload,
  zEmailWebhookMessagePayload,
  zEmailWebhookUnsubscribedPayload,
]);
export type EmailWebhookPayload = z.infer<typeof zEmailWebhookPayload>;

// Rebuilds a validated External Email API webhook payload in canonical key order so signed bytes
// never depend on caller object order and no email address, subject, or body can ever ride in any field (#10370).
export function emailWebhookPayload(input: unknown): EmailWebhookPayload {
  const parsed = zEmailWebhookPayload.parse(input);
  if (parsed.eventType === 'ping') {
    return {
      eventId: parsed.eventId,
      eventType: 'ping',
      occurredAt: parsed.occurredAt,
      orgId: parsed.orgId,
      status: 'ok',
    };
  }
  if (parsed.eventType === 'email.unsubscribed') {
    return {
      eventId: parsed.eventId,
      eventType: 'email.unsubscribed',
      occurredAt: parsed.occurredAt,
      orgId: parsed.orgId,
      status: 'unsubscribed',
      contactId: parsed.contactId,
      ...(parsed.topicId !== undefined ? { topicId: parsed.topicId } : {}),
    };
  }
  const expectedStatus =
    parsed.eventType === 'email.delivered'
      ? 'delivered'
      : parsed.eventType === 'email.bounced'
        ? 'bounced'
        : 'complained';
  if (parsed.status !== expectedStatus) {
    throw new Error(`Webhook payload status ${parsed.status} does not match ${parsed.eventType}`);
  }
  if (parsed.eventType !== 'email.bounced' && parsed.bounceType !== undefined) {
    throw new Error(`bounceType is only valid for email.bounced payloads`);
  }
  const canonicalTags =
    parsed.tags && parsed.tags.length > 0
      ? parsed.tags.map((tag) => ({ name: tag.name, value: tag.value }))
      : undefined;
  return {
    eventId: parsed.eventId,
    eventType: parsed.eventType,
    occurredAt: parsed.occurredAt,
    orgId: parsed.orgId,
    status: parsed.status,
    messageId: parsed.messageId,
    ...(parsed.bounceType !== undefined ? { bounceType: parsed.bounceType } : {}),
    ...(canonicalTags !== undefined ? { tags: canonicalTags } : {}),
  };
}

export function emailWebhookBody(input: unknown): string {
  return JSON.stringify(emailWebhookPayload(input));
}

export type EmailWebhookSealedCredential = {
  keyId: string;
  secretEnvelope: string;
  secretHint: string;
};
export const zEmailWebhookSealedCredential: z.ZodType<
  EmailWebhookSealedCredential,
  EmailWebhookSealedCredential
> = z.strictObject({
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zEmailWebhookHint,
});

export type EmailWebhookRecord = {
  id: string;
  url: string;
  events: EmailWebhookEventType[];
  enabled: boolean;
  secretHint: string;
  previousExpiresAt: string | null;
  consecutiveFailures: number;
  failingSince: string | null;
  pausedReason: EmailWebhookPausedReason | null;
  lastDeliveryAt: string | null;
  lastStatus: EmailWebhookLastStatus | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
};
export const zEmailWebhookRecord: z.ZodType<EmailWebhookRecord, EmailWebhookRecord> = z.strictObject({
  id: zId,
  url: z.string(),
  events: z.array(zEmailWebhookEventType),
  enabled: z.boolean(),
  secretHint: z.string(),
  previousExpiresAt: z.string().nullable(),
  consecutiveFailures: z.number().int().min(0),
  failingSince: z.string().nullable(),
  pausedReason: zEmailWebhookPausedReason.nullable(),
  lastDeliveryAt: z.string().nullable(),
  lastStatus: zEmailWebhookLastStatus.nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zEmailWebhookListInput = z.strictObject({});
export type EmailWebhookListInput = z.infer<typeof zEmailWebhookListInput>;

export type EmailWebhookListResult = {
  items: EmailWebhookRecord[];
  brokerAvailable: boolean;
};
export const zEmailWebhookListResult: z.ZodType<EmailWebhookListResult, EmailWebhookListResult> =
  z.strictObject({
    items: z.array(zEmailWebhookRecord),
    brokerAvailable: z.boolean(),
  });

export const zEmailWebhookCreateInput = z.strictObject({
  url: zMcpWakeUrl,
  events: z.array(zEmailWebhookEventType).min(1).max(EMAIL_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean().default(true),
});
export type EmailWebhookCreateInput = z.infer<typeof zEmailWebhookCreateInput>;

export const zEmailWebhookCreateCommandInput = z.strictObject({
  id: zId,
  url: zMcpWakeUrl,
  events: z.array(zEmailWebhookEventType).min(1).max(EMAIL_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean().default(true),
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zEmailWebhookHint,
});
export type EmailWebhookCreateCommandInput = z.infer<typeof zEmailWebhookCreateCommandInput>;

export type EmailWebhookWithSecretResult = {
  webhook: EmailWebhookRecord;
  secret: string | null;
};
export const zEmailWebhookWithSecretResult: z.ZodType<
  EmailWebhookWithSecretResult,
  EmailWebhookWithSecretResult
> = z.strictObject({
  webhook: zEmailWebhookRecord,
  secret: z.string().nullable(),
});

export const zEmailWebhookUpdateInput = z.strictObject({
  endpointId: zId,
  url: zMcpWakeUrl,
  events: z.array(zEmailWebhookEventType).min(1).max(EMAIL_WEBHOOK_EVENT_TYPES.length),
  enabled: z.boolean(),
  idempotencyKey: zId.optional(),
});
export type EmailWebhookUpdateInput = z.infer<typeof zEmailWebhookUpdateInput>;

export type EmailWebhookRotateSecretInput = {
  endpointId: string;
};
export const zEmailWebhookRotateSecretInput: z.ZodType<
  EmailWebhookRotateSecretInput,
  EmailWebhookRotateSecretInput
> = z.strictObject({
  endpointId: zId,
});

export type EmailWebhookRotateSecretCommandInput = {
  endpointId: string;
  keyId: string;
  secretEnvelope: string;
  secretHint: string;
};
export const zEmailWebhookRotateSecretCommandInput: z.ZodType<
  EmailWebhookRotateSecretCommandInput,
  EmailWebhookRotateSecretCommandInput
> = z.strictObject({
  endpointId: zId,
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16_384),
  secretHint: zEmailWebhookHint,
});

export const zEmailWebhookDeleteInput = z.strictObject({
  endpointId: zId,
  idempotencyKey: zId.optional(),
});
export type EmailWebhookDeleteInput = z.infer<typeof zEmailWebhookDeleteInput>;

export type EmailWebhookDeleteResult = {
  endpointId: string;
  deleted: boolean;
};
export const zEmailWebhookDeleteResult: z.ZodType<EmailWebhookDeleteResult, EmailWebhookDeleteResult> =
  z.strictObject({
    endpointId: zId,
    deleted: z.boolean(),
  });

export const zEmailWebhookPingInput = z.strictObject({
  endpointId: zId,
  idempotencyKey: zId.optional(),
});
export type EmailWebhookPingInput = z.infer<typeof zEmailWebhookPingInput>;

export type EmailWebhookPingResult = {
  deliveryId: string;
  endpointId: string;
  eventType: 'ping';
  status: 'queued';
  createdAt: string;
};
export const zEmailWebhookPingResult: z.ZodType<EmailWebhookPingResult, EmailWebhookPingResult> =
  z.strictObject({
    deliveryId: zId,
    endpointId: zId,
    eventType: z.literal('ping'),
    status: z.literal('queued'),
    createdAt: z.string(),
  });

export const zEmailWebhookDeliveriesInput = z.strictObject({
  endpointId: zId.optional(),
  status: zEmailWebhookDeliveryStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type EmailWebhookDeliveriesInput = z.infer<typeof zEmailWebhookDeliveriesInput>;

export type EmailWebhookDeliveryRecord = {
  id: string;
  endpointId: string;
  messageId: string | null;
  contactPointId: string | null;
  eventType: EmailWebhookDeliveryEventType;
  status: EmailWebhookDeliveryStatus;
  attempts: number;
  lastCode: number | null;
  handedAt: string | null;
  sentAt: string | null;
  createdAt: string;
  payload: EmailWebhookPayload | null;
  replayedFromId: string | null;
  isReplay: boolean;
  hasActiveReplay: boolean;
};
export const zEmailWebhookDeliveryRecord: z.ZodType<
  EmailWebhookDeliveryRecord,
  EmailWebhookDeliveryRecord
> = z.strictObject({
  id: zId,
  endpointId: zId,
  messageId: zId.nullable(),
  contactPointId: zId.nullable(),
  eventType: zEmailWebhookDeliveryEventType,
  status: zEmailWebhookDeliveryStatus,
  attempts: z.number().int().min(0),
  lastCode: z.number().int().nullable(),
  handedAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  createdAt: z.string(),
  payload: zEmailWebhookPayload.nullable(),
  replayedFromId: zId.nullable(),
  isReplay: z.boolean(),
  hasActiveReplay: z.boolean(),
});

export type EmailWebhookDeliveriesResult = {
  items: EmailWebhookDeliveryRecord[];
};
export const zEmailWebhookDeliveriesResult: z.ZodType<
  EmailWebhookDeliveriesResult,
  EmailWebhookDeliveriesResult
> = z.strictObject({
  items: z.array(zEmailWebhookDeliveryRecord),
});

export const zEmailWebhookReplayInput = z.strictObject({
  deliveryId: zId,
  idempotencyKey: zId.optional(),
});
export type EmailWebhookReplayInput = z.infer<typeof zEmailWebhookReplayInput>;

export type EmailWebhookReplayResult = {
  delivery: EmailWebhookDeliveryRecord;
};
export const zEmailWebhookReplayResult: z.ZodType<
  EmailWebhookReplayResult,
  EmailWebhookReplayResult
> = z.strictObject({
  delivery: zEmailWebhookDeliveryRecord,
});

// System-only worker queries & commands for email-hook-sweep / email-hook-deliver / mail-events
export type ZEmailWebhookEnqueueMailEventInputShape = {
  messageId: string;
  kind: 'delivered' | 'bounce_hard' | 'bounce_soft' | 'complaint';
  occurredAt: string;
};
export const zEmailWebhookEnqueueMailEventInput: z.ZodType<
  ZEmailWebhookEnqueueMailEventInputShape,
  ZEmailWebhookEnqueueMailEventInputShape
> = z.strictObject({
  messageId: zId,
  kind: z.enum(['delivered', 'bounce_hard', 'bounce_soft', 'complaint']),
  occurredAt: z.iso.datetime({ offset: true }),
});

export type ZEmailHookEventRefShape = {
  id: string;
};
export const zEmailHookEventRef: z.ZodType<ZEmailHookEventRefShape, ZEmailHookEventRefShape> = z.strictObject({
  id: zId,
});

export type ZEmailHookTargetRefShape = {
  endpointId: string;
};
export const zEmailHookTargetRef: z.ZodType<ZEmailHookTargetRefShape, ZEmailHookTargetRefShape> = z.strictObject({
  endpointId: zId,
});

export type ZEmailHookRecordInputShape = {
  id: string;
  outcome: 'sent' | 'retry' | 'failed' | 'dropped' | 'expired';
  code?: number | undefined;
};
export const zEmailHookRecordInput: z.ZodType<ZEmailHookRecordInputShape, ZEmailHookRecordInputShape> =
  z.strictObject({
    id: zId,
    outcome: z.enum(['sent', 'retry', 'failed', 'dropped', 'expired']),
    code: z.number().int().min(100).max(599).optional(),
  });

export interface EmailHookDeliveryRow {
  id: string;
  endpointId: string;
  messageId: string | null;
  messageSource: string | null;
  contactPointId: string | null;
  eventType: EmailWebhookDeliveryEventType;
  payload: EmailWebhookPayload | null;
  status: EmailWebhookDeliveryStatus;
  attempts: number;
}

export interface EmailHookTargetRow {
  id: string;
  url: string;
  sealed: { keyId: string; envelope: string };
  previous: { keyId: string; envelope: string } | null;
}

// External Email API v1.2 In-App Playground (#10764):
// Read-only dry-run preview/lint (zero DB writes) and authenticated safe test-send to the signed-in caller's own email.
export const EMAIL_API_PLAYGROUND_MODES = ['template', 'inline'] as const;
export type EmailApiPlaygroundMode = (typeof EMAIL_API_PLAYGROUND_MODES)[number];
export const EMAIL_API_PLAYGROUND_TEST_SEND_HOURLY_CAP = 10;

const PLAYGROUND_FROM_LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const PLAYGROUND_VAR_KEY_RE = /^[a-zA-Z0-9_]{1,40}$/;

export type EmailApiPlaygroundVariables = Record<string, string | number | boolean>;

export const zEmailApiPlaygroundVariables: z.ZodType<
  EmailApiPlaygroundVariables,
  EmailApiPlaygroundVariables
> = z
  .record(
    z.string().regex(PLAYGROUND_VAR_KEY_RE),
    z.union([z.string().max(1000), z.number().finite(), z.boolean()]),
  )
  .refine((v) => Object.keys(v).length <= 50, { message: 'At most 50 template variables are allowed' });

export type EmailApiPlaygroundPayload = {
  mode: EmailApiPlaygroundMode;
  templateId?: string | undefined;
  templateSlug?: string | undefined;
  variables?: EmailApiPlaygroundVariables | undefined;
  subject?: string | undefined;
  preheader?: string | undefined;
  locale?: EmailTemplateLocale | undefined;
  text?: string | undefined;
  blocks?: EmailBlock[] | undefined;
  fromLocalPart?: string | undefined;
  fromName?: string | undefined;
  replyTo?: string | undefined;
};

export const zEmailApiPlaygroundPreviewInput: z.ZodType<
  EmailApiPlaygroundPayload,
  EmailApiPlaygroundPayload
> = z.strictObject({
  mode: z.enum(EMAIL_API_PLAYGROUND_MODES),
  templateId: zId.optional(),
  templateSlug: zEmailTemplateApiSlug.optional(),
  variables: zEmailApiPlaygroundVariables.optional(),
  subject: z.string().trim().max(240).optional(),
  preheader: z.string().trim().max(240).optional(),
  locale: zEmailTemplateLocale.optional(),
  text: z.string().max(20_000).optional(),
  blocks: zEmailBlocks.optional(),
  fromLocalPart: z.string().trim().toLowerCase().regex(PLAYGROUND_FROM_LOCAL_PART_RE).optional(),
  fromName: z.string().trim().max(120).optional(),
  replyTo: z.string().trim().pipe(z.email().max(254)).optional(),
});
export type EmailApiPlaygroundPreviewInput = EmailApiPlaygroundPayload;

export type EmailApiPlaygroundTestSendCall = EmailApiPlaygroundPayload & {
  idempotencyKey?: string | undefined;
};

export const zEmailApiPlaygroundTestSendCall: z.ZodType<
  EmailApiPlaygroundTestSendCall,
  EmailApiPlaygroundTestSendCall
> = z.strictObject({
  mode: z.enum(EMAIL_API_PLAYGROUND_MODES),
  templateId: zId.optional(),
  templateSlug: zEmailTemplateApiSlug.optional(),
  variables: zEmailApiPlaygroundVariables.optional(),
  subject: z.string().trim().max(240).optional(),
  preheader: z.string().trim().max(240).optional(),
  locale: zEmailTemplateLocale.optional(),
  text: z.string().max(20_000).optional(),
  blocks: zEmailBlocks.optional(),
  fromLocalPart: z.string().trim().toLowerCase().regex(PLAYGROUND_FROM_LOCAL_PART_RE).optional(),
  fromName: z.string().trim().max(120).optional(),
  replyTo: z.string().trim().pipe(z.email().max(254)).optional(),
  idempotencyKey: zId.optional(),
});

export type EmailApiPlaygroundPreviewResult = {
  mode: EmailApiPlaygroundMode;
  templateId: string | null;
  templateSlug: string | null;
  templateVersion: number | null;
  locale: EmailTemplateLocale;
  fromAddress: string;
  fromName: string;
  replyTo: string | null;
  verifiedDomain: string | null;
  requireVerifiedDomain: boolean;
  callerEmail: string | null;
  subject: string;
  preheader: string;
  html: string;
  text: string;
  renderedBlocks: EmailBlock[];
  variables: string[];
  lintIssues: EmailTemplateLintIssue[];
  hasBlockingErrors: boolean;
  aiDrafted: boolean;
  blockRemoteImages: boolean;
};

export const zEmailApiPlaygroundPreviewResult: z.ZodType<
  EmailApiPlaygroundPreviewResult,
  EmailApiPlaygroundPreviewResult
> = z.strictObject({
  mode: z.enum(EMAIL_API_PLAYGROUND_MODES),
  templateId: zId.nullable(),
  templateSlug: z.string().nullable(),
  templateVersion: z.number().int().min(1).nullable(),
  locale: zEmailTemplateLocale,
  fromAddress: z.string(),
  fromName: z.string(),
  replyTo: z.string().nullable(),
  verifiedDomain: z.string().nullable(),
  requireVerifiedDomain: z.boolean(),
  callerEmail: z.string().nullable(),
  subject: z.string(),
  preheader: z.string(),
  html: z.string(),
  text: z.string(),
  renderedBlocks: zEmailBlocks,
  variables: z.array(z.string()),
  lintIssues: z.array(zEmailTemplateLintIssue),
  hasBlockingErrors: z.boolean(),
  aiDrafted: z.boolean(),
  blockRemoteImages: z.boolean(),
});

export type EmailApiPlaygroundTestSendResult = {
  messageId: string;
  status: 'queued' | 'suppressed';
  suppressed: boolean;
  toAddress: string;
  fromAddress: string;
  subject: string;
  queuedAt: string;
};

export const zEmailApiPlaygroundTestSendResult: z.ZodType<
  EmailApiPlaygroundTestSendResult,
  EmailApiPlaygroundTestSendResult
> = z.strictObject({
  messageId: zId,
  status: z.enum(['queued', 'suppressed']),
  suppressed: z.boolean(),
  toAddress: z.string(),
  fromAddress: z.string(),
  subject: z.string(),
  queuedAt: z.string(),
});

// Sequence step-level funnel analytics and Uy optimization summary (#10762).
export const EMAIL_SEQUENCE_FUNNEL_DATE_RANGES = ['7d', '30d', '90d', 'all'] as const;
export type EmailSequenceFunnelDateRange = (typeof EMAIL_SEQUENCE_FUNNEL_DATE_RANGES)[number];

export const EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS = ['all', 'active', 'completed', 'stopped', 'paused'] as const;
export type EmailSequenceFunnelStatusFilter = (typeof EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS)[number];

export const EMAIL_SEQUENCE_FUNNEL_FINDING_CODES = [
  'low_sample',
  'high_bounce_step',
  'high_unsubscribe_step',
  'steep_dropoff_step',
  'strong_reply_step',
  'healthy_funnel',
] as const;
export type EmailSequenceFunnelFindingCode = (typeof EMAIL_SEQUENCE_FUNNEL_FINDING_CODES)[number];

export const EMAIL_SEQUENCE_FUNNEL_FINDING_SEVERITIES = ['info', 'warning', 'positive'] as const;
export type EmailSequenceFunnelFindingSeverity = (typeof EMAIL_SEQUENCE_FUNNEL_FINDING_SEVERITIES)[number];

export const zEmailSequenceFunnelInput = z.strictObject({
  sequenceId: zId,
  dateRange: z.enum(EMAIL_SEQUENCE_FUNNEL_DATE_RANGES).default('30d'),
  statusFilter: z.enum(EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS).default('all'),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailSequenceFunnelInput = z.infer<typeof zEmailSequenceFunnelInput>;

export const zEmailSequenceFunnelStep = z.strictObject({
  stepId: zId,
  stepOrder: z.number().int().min(1).max(EMAIL_SEQUENCE_MAX_STEPS),
  delayHours: z.number().int().min(0).max(EMAIL_SEQUENCE_MAX_DELAY_HOURS),
  subject: z.string(),
  reached: z.number().int().min(0),
  waiting: z.number().int().min(0),
  progressedToNext: z.number().int().min(0),
  sent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  bounced: z.number().int().min(0),
  hardBounced: z.number().int().min(0),
  softBounced: z.number().int().min(0),
  complained: z.number().int().min(0),
  queued: z.number().int().min(0),
  failed: z.number().int().min(0),
  replied: z.number().int().min(0),
  unsubscribed: z.number().int().min(0),
  suppressed: z.number().int().min(0),
  manualStopped: z.number().int().min(0),
  negativeExits: z.number().int().min(0),
  deliveryRatePct: z.number().min(0).max(100).nullable(),
  bounceRatePct: z.number().min(0).max(100).nullable(),
  replyRatePct: z.number().min(0).max(100).nullable(),
  unsubscribeRatePct: z.number().min(0).max(100).nullable(),
  negativeExitRatePct: z.number().min(0).max(100).nullable(),
  conversionFromPrevPct: z.number().min(0).max(100).nullable(),
  dropoffFromPrevPct: z.number().min(0).max(100).nullable(),
  reachSharePct: z.number().min(0).max(100).nullable(),
});
export type EmailSequenceFunnelStep = z.infer<typeof zEmailSequenceFunnelStep>;

export const zEmailSequenceFunnelKpis = z.strictObject({
  enrolled: z.number().int().min(0),
  active: z.number().int().min(0),
  completed: z.number().int().min(0),
  completionRatePct: z.number().min(0).max(100).nullable(),
  totalSent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  deliveryRatePct: z.number().min(0).max(100).nullable(),
  bounced: z.number().int().min(0),
  hardBounced: z.number().int().min(0),
  softBounced: z.number().int().min(0),
  bounceRatePct: z.number().min(0).max(100).nullable(),
  complained: z.number().int().min(0),
  replied: z.number().int().min(0),
  replyRatePct: z.number().min(0).max(100).nullable(),
  unsubscribed: z.number().int().min(0),
  suppressed: z.number().int().min(0),
  manualStopped: z.number().int().min(0),
  negativeExits: z.number().int().min(0),
  negativeExitRatePct: z.number().min(0).max(100).nullable(),
  paused: z.number().int().min(0),
  preStep1Stopped: z.number().int().min(0),
});
export type EmailSequenceFunnelKpis = z.infer<typeof zEmailSequenceFunnelKpis>;

export const zEmailSequenceFunnelFinding = z.strictObject({
  code: z.enum(EMAIL_SEQUENCE_FUNNEL_FINDING_CODES),
  severity: z.enum(EMAIL_SEQUENCE_FUNNEL_FINDING_SEVERITIES),
  stepOrder: z.number().int().min(1).max(EMAIL_SEQUENCE_MAX_STEPS).nullable(),
  title: z.string(),
  detail: z.string(),
  recommendation: z.string(),
});
export type EmailSequenceFunnelFinding = z.infer<typeof zEmailSequenceFunnelFinding>;

export const zEmailSequenceFunnel = z.strictObject({
  sequence: z.strictObject({
    id: zId,
    name: z.string(),
    status: z.enum(EMAIL_SEQUENCE_STATUSES),
    topicName: z.string(),
    stepCount: z.number().int().min(0),
    stopOnReply: z.boolean(),
    stopOnUnsubscribe: z.boolean(),
  }),
  filters: z.strictObject({
    dateRange: z.enum(EMAIL_SEQUENCE_FUNNEL_DATE_RANGES),
    statusFilter: z.enum(EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS),
    language: z.enum(EMAIL_TEMPLATE_LOCALES),
  }),
  truncated: z.boolean(),
  trackingCapabilities: z.strictObject({
    openTrackingSupported: z.literal(false),
    clickTrackingSupported: z.literal(false),
  }),
  kpis: zEmailSequenceFunnelKpis,
  steps: z.array(zEmailSequenceFunnelStep),
  uyFindings: z.array(zEmailSequenceFunnelFinding),
});
export type EmailSequenceFunnel = z.infer<typeof zEmailSequenceFunnel>;

export const zEmailSequenceFunnelAiSummaryCall = z.strictObject({
  sequenceId: zId,
  dateRange: z.enum(EMAIL_SEQUENCE_FUNNEL_DATE_RANGES).default('30d'),
  statusFilter: z.enum(EMAIL_SEQUENCE_FUNNEL_STATUS_FILTERS).default('all'),
  language: z.enum(EMAIL_TEMPLATE_LOCALES).default('vi'),
});
export type EmailSequenceFunnelAiSummaryCall = z.infer<typeof zEmailSequenceFunnelAiSummaryCall>;

export const zEmailSequenceFunnelAiSummaryResult = z.strictObject({
  overview: z.string(),
  takeaways: z.array(z.string()).min(1).max(3),
  tainted: z.literal(true),
});
export type EmailSequenceFunnelAiSummaryResult = z.infer<typeof zEmailSequenceFunnelAiSummaryResult>;

// Email Huong 2 Slice 2 (#10875): External API 7-day deliverability guard & unified deliverability health dashboard.
export const zEmailApiGuardEvaluateInput = z.strictObject({
  messageId: zId,
  kind: z.enum(['delivered', 'bounce_hard', 'complaint']),
});
export type EmailApiGuardEvaluateInput = z.infer<typeof zEmailApiGuardEvaluateInput>;

export const zEmailApiGuardEvaluateResult = z.strictObject({
  evaluated: z.boolean(),
  paused: z.boolean(),
  newlyPaused: z.boolean(),
  reason: z.enum(EMAIL_GUARD_PAUSE_REASONS).nullable(),
});
export type EmailApiGuardEvaluateResult = z.infer<typeof zEmailApiGuardEvaluateResult>;

export const zEmailApiGuardResumeCall = z.strictObject({
  idempotencyKey: zId,
});
export type EmailApiGuardResumeCall = z.infer<typeof zEmailApiGuardResumeCall>;

export const zEmailApiGuardResumeInput = z.strictObject({});
export type EmailApiGuardResumeInput = z.infer<typeof zEmailApiGuardResumeInput>;

export const zEmailApiGuardResumeResult = z.strictObject({
  resumed: z.boolean(),
  resumedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type EmailApiGuardResumeResult = z.infer<typeof zEmailApiGuardResumeResult>;

export const zEmailDeliverabilityStreamHealth = z.strictObject({
  status: z.enum(EMAIL_DELIVERABILITY_STATUSES),
  windowStart: z.iso.datetime({ offset: true }),
  sent: z.number().int().min(0),
  delivered: z.number().int().min(0),
  hardBounced: z.number().int().min(0),
  softBounced: z.number().int().min(0),
  complained: z.number().int().min(0),
  hardBounceRate: z.number().min(0).max(1),
  complaintRate: z.number().min(0).max(1),
  pausedAt: z.iso.datetime({ offset: true }).nullable(),
  pauseReason: z.enum(EMAIL_GUARD_PAUSE_REASONS).nullable(),
  resumedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type EmailDeliverabilityStreamHealth = z.infer<typeof zEmailDeliverabilityStreamHealth>;

export const zEmailDeliverabilityDomainItem = z.strictObject({
  id: zId,
  domain: z.string(),
  status: z.enum(EMAIL_DOMAIN_STATUSES),
  isDefault: z.boolean(),
  effectiveDefault: z.boolean(),
  spfOk: z.boolean().nullable(),
  dkimOk: z.boolean().nullable(),
  dmarcPresent: z.boolean().nullable(),
  dmarcPolicy: z.enum(EMAIL_DMARC_DISPLAY_POLICIES),
});
export type EmailDeliverabilityDomainItem = z.infer<typeof zEmailDeliverabilityDomainItem>;

export const zEmailProviderByoSummary = z.strictObject({
  provider: z.enum(EMAIL_BYO_PROVIDERS),
  status: z.enum(EMAIL_PROVIDER_ACCOUNT_STATUSES),
  webhookConfigured: z.boolean(),
  lastHealthCheckStatus: z.enum(EMAIL_PROVIDER_HEALTH_CHECK_STATUSES),
  lastHealthCheckAt: z.iso.datetime({ offset: true }).nullable(),
  lastErrorCode: z.string().nullable(),
});
export type EmailProviderByoSummary = z.infer<typeof zEmailProviderByoSummary>;

export const zEmailDeliverabilityHealth = z.strictObject({
  marketing: zEmailDeliverabilityStreamHealth,
  apiV1: zEmailDeliverabilityStreamHealth,
  quotas: z.strictObject({
    warmupDailyCap: z.number().int().min(0),
    maxDailyCap: z.number().int().min(0),
    marketingSentToday: z.number().int().min(0),
    marketingSentMonth: z.number().int().min(0),
    monthlySendCap: z.number().int().positive().nullable(),
    apiDailyCap: z.number().int().min(1),
    apiSentToday: z.number().int().min(0),
  }),
  provider: z.strictObject({
    mailProvider: z.enum(EMAIL_MAIL_PROVIDERS),
    complaintsSupported: z.boolean(),
    requireVerifiedDomain: z.boolean(),
    spfInclude: z.string().nullable(),
    byoProvider: zEmailProviderByoSummary.nullable().optional(),
  }),
  domains: z.array(zEmailDeliverabilityDomainItem),
});
export type EmailDeliverabilityHealth = z.infer<typeof zEmailDeliverabilityHealth>;

// Org Suppression List Manager (#11818): paginated org-scoped suppression view, manual suppression add,
// and safe R2 lift strictly limited to manual suppressions (never complaint, hard_bounce, or PDPL erasure).
export const EMAIL_SUPPRESSION_SCOPES = ['all', 'marketing'] as const;
export type EmailSuppressionScope = (typeof EMAIL_SUPPRESSION_SCOPES)[number];
// The scopes a listed row can carry: the two a person can add by hand and `followup`, which only a stop reply to a follow-up email makes (#12178) and which stops that one email alone.
export const EMAIL_SUPPRESSION_ITEM_SCOPES = ['all', 'marketing', 'followup'] as const;
export type EmailSuppressionItemScope = (typeof EMAIL_SUPPRESSION_ITEM_SCOPES)[number];
export const EMAIL_SUPPRESSION_REASONS = [
  'hard_bounce',
  'complaint',
  'unsubscribe_all',
  'manual',
  'provider',
  'erasure',
] as const;
export type EmailSuppressionReason = (typeof EMAIL_SUPPRESSION_REASONS)[number];

export const EMAIL_SUPPRESSION_DEFAULT_LIMIT = 25 as const;
export const EMAIL_SUPPRESSION_MAX_LIMIT = 100 as const;
export const EMAIL_SUPPRESSION_MAX_OFFSET = 5000 as const;

export function canLiftEmailSuppressionReason(reason: EmailSuppressionReason): boolean {
  return reason === 'manual';
}

export const zEmailSuppressionListInput = z.strictObject({
  scope: z.enum(EMAIL_SUPPRESSION_ITEM_SCOPES).optional(),
  reason: z.enum(EMAIL_SUPPRESSION_REASONS).optional(),
  email: z.string().trim().max(320).optional(),
  limit: z.number().int().min(1).max(EMAIL_SUPPRESSION_MAX_LIMIT).default(EMAIL_SUPPRESSION_DEFAULT_LIMIT),
  offset: z.number().int().min(0).max(EMAIL_SUPPRESSION_MAX_OFFSET).default(0),
});
export type EmailSuppressionListInput = z.infer<typeof zEmailSuppressionListInput>;

export const zEmailSuppressionItem = z.strictObject({
  id: zId,
  toHashPrefix: z.string().regex(/^[0-9a-f]{12}$/),
  maskedEmail: z.string().nullable(),
  scope: z.enum(EMAIL_SUPPRESSION_ITEM_SCOPES),
  reason: z.enum(EMAIL_SUPPRESSION_REASONS),
  createdAt: z.iso.datetime({ offset: true }),
  canLift: z.boolean(),
});
export type EmailSuppressionItem = z.infer<typeof zEmailSuppressionItem>;

export const zEmailSuppressionListResult = z.strictObject({
  suppressions: z.array(zEmailSuppressionItem),
  total: z.number().int().min(0),
  limit: z.number().int().min(1).max(EMAIL_SUPPRESSION_MAX_LIMIT),
  offset: z.number().int().min(0).max(EMAIL_SUPPRESSION_MAX_OFFSET),
});
export type EmailSuppressionListResult = z.infer<typeof zEmailSuppressionListResult>;

export const zEmailSuppressionAddCall = z.strictObject({
  email: z.string().trim().min(1).max(320),
  scope: z.enum(EMAIL_SUPPRESSION_SCOPES).default('marketing'),
  idempotencyKey: zId,
});
export type EmailSuppressionAddCall = z.infer<typeof zEmailSuppressionAddCall>;

export const zEmailSuppressionAddResult = z.strictObject({
  added: z.boolean(),
  scope: z.enum(EMAIL_SUPPRESSION_SCOPES),
});
export type EmailSuppressionAddResult = z.infer<typeof zEmailSuppressionAddResult>;

export const zEmailSuppressionRemoveCall = z.strictObject({
  id: zId,
  reason: z.string().trim().min(3).max(500),
  idempotencyKey: zId,
});
export type EmailSuppressionRemoveCall = z.infer<typeof zEmailSuppressionRemoveCall>;

export const zEmailSuppressionRemoveResult = z.strictObject({
  id: zId,
  lifted: z.literal(true),
  liftedAt: z.iso.datetime({ offset: true }),
});
export type EmailSuppressionRemoveResult = z.infer<typeof zEmailSuppressionRemoveResult>;

// Wave C5b (#11940): Per-org opt-in BYO email provider accounts (Resend, Amazon SES, Postmark).
// Secrets are sealed with CredentialBroker in definer-only ludy_email.provider_account_secret and NEVER returned by read APIs.
export const zEmailProviderAccountView = z.strictObject({
  id: zId,
  provider: z.enum(EMAIL_BYO_PROVIDERS),
  status: z.enum(EMAIL_PROVIDER_ACCOUNT_STATUSES),
  webhookPath: z.string().min(1).max(160),
  webhookUrl: z.string().min(1).max(512).nullable(),
  webhookConfigured: z.boolean(),
  maskedKeyHint: z.string().min(1).max(32),
  sesRegion: z.enum(EMAIL_PROVIDER_SES_REGIONS).nullable(),
  sesConfigurationSet: z.string().min(1).max(64).nullable(),
  sesSnsTopicArn: z.string().min(1).max(256).nullable(),
  postmarkMessageStream: z.string().min(1).max(64).nullable(),
  postmarkBroadcastStream: z.string().min(1).max(64).nullable(),
  postmarkWebhookSecretHeader: z.string().min(1).max(64).nullable(),
  lastHealthCheckAt: z.iso.datetime({ offset: true }).nullable(),
  lastHealthCheckStatus: z.enum(EMAIL_PROVIDER_HEALTH_CHECK_STATUSES),
  lastErrorCode: z.string().min(1).max(64).nullable(),
  lastErrorAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EmailProviderAccountView = z.infer<typeof zEmailProviderAccountView>;

export const zEmailProviderGetResult = z.strictObject({
  mode: z.enum(['platform', 'byo']),
  platformProvider: z.enum(EMAIL_MAIL_PROVIDERS),
  canManage: z.boolean(),
  account: zEmailProviderAccountView.nullable(),
});
export type EmailProviderGetResult = z.infer<typeof zEmailProviderGetResult>;

const zNonEmptySecret = z.string().trim().min(1).max(512);
const zOptionalSecret = z.string().trim().max(512).optional();
const zSesConfigSet = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .nullable()
  .optional();
const zSesSnsTopicArn = z
  .string()
  .trim()
  .regex(/^arn:aws[a-z-]*:sns:[a-z0-9-]+:[0-9]{12}:[^\s:]+$/)
  .max(256)
  .nullable()
  .optional();
const zPostmarkStream = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .nullable()
  .optional();
export const EMAIL_PROVIDER_RESERVED_POSTMARK_WEBHOOK_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'transfer-encoding',
]);

const zPostmarkWebhookHeader = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine((v) => !EMAIL_PROVIDER_RESERVED_POSTMARK_WEBHOOK_HEADERS.has(v), 'reserved HTTP header name')
  .nullable()
  .optional();

// Public oRPC input for email.providerConfigure: plaintext secrets arrive over TLS, are validated and sealed in rpc.ts,
// and are NEVER passed to Runtime.execute or stored outside CredentialBroker envelopes.
export const zEmailProviderConfigureCall = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('resend'),
    apiKey: zOptionalSecret,
    webhookSecret: zOptionalSecret,
    clearWebhookSecret: z.boolean().optional(),
    idempotencyKey: zId,
  }),
  z.strictObject({
    provider: z.literal('ses'),
    sesRegion: z.enum(EMAIL_PROVIDER_SES_REGIONS),
    accessKeyId: zOptionalSecret,
    secretAccessKey: zOptionalSecret,
    sesConfigurationSet: zSesConfigSet,
    sesSnsTopicArn: zSesSnsTopicArn,
    idempotencyKey: zId,
  }),
  z.strictObject({
    provider: z.literal('postmark'),
    serverToken: zOptionalSecret,
    postmarkMessageStream: zPostmarkStream,
    postmarkBroadcastStream: zPostmarkStream,
    postmarkWebhookSecretHeader: zPostmarkWebhookHeader,
    webhookSecret: zOptionalSecret,
    clearWebhookSecret: z.boolean().optional(),
    webhookUsername: zOptionalSecret,
    webhookPassword: zOptionalSecret,
    clearWebhookBasicAuth: z.boolean().optional(),
    idempotencyKey: zId,
  }),
]);
export type EmailProviderConfigureCall = z.infer<typeof zEmailProviderConfigureCall>;

export const zEmailProviderSealedEnvelope = z.strictObject({
  keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  envelope: z.string().min(1).max(24_000),
});
export type EmailProviderSealedEnvelope = z.infer<typeof zEmailProviderSealedEnvelope>;

// Internal Runtime.execute input for email.provider.configure (carries ONLY sealed envelopes, never plaintext secrets).
// Outbound API credentials and inbound webhook verification secrets are sealed separately under distinct purposes and AAD bindings.
export const zEmailProviderConfigureInput = z.strictObject({
  accountId: zId,
  provider: z.enum(EMAIL_BYO_PROVIDERS),
  webhookKey: z.string().regex(/^[a-f0-9]{32}$/),
  webhookConfigured: z.boolean(),
  maskedKeyHint: z.string().trim().min(1).max(32),
  sesRegion: z.enum(EMAIL_PROVIDER_SES_REGIONS).nullable().default(null),
  sesConfigurationSet: zSesConfigSet.transform((v) => v ?? null),
  sesSnsTopicArn: zSesSnsTopicArn.transform((v) => v ?? null),
  postmarkMessageStream: zPostmarkStream.transform((v) => v ?? null),
  postmarkBroadcastStream: zPostmarkStream.transform((v) => v ?? null),
  postmarkWebhookSecretHeader: zPostmarkWebhookHeader.transform((v) => v ?? null),
  credential: zEmailProviderSealedEnvelope.nullable().default(null),
  webhookAction: z.enum(['keep', 'set', 'clear']).default('clear'),
  webhookCredential: zEmailProviderSealedEnvelope.nullable().default(null),
});
export type EmailProviderConfigureInput = z.infer<typeof zEmailProviderConfigureInput>;

export const zEmailProviderTestCall = z.strictObject({
  idempotencyKey: zId,
});
export type EmailProviderTestCall = z.infer<typeof zEmailProviderTestCall>;

export const zEmailProviderTestResult = z.strictObject({
  ok: z.boolean(),
  status: z.enum(['ok', 'auth_error', 'error']),
  code: z.string().min(1).max(64),
  checkedAt: z.iso.datetime({ offset: true }),
  account: zEmailProviderAccountView,
});
export type EmailProviderTestResult = z.infer<typeof zEmailProviderTestResult>;

export const zEmailProviderRecordHealthInput = z.strictObject({
  accountId: zId,
  ok: z.boolean(),
  status: z.enum(['ok', 'auth_error', 'error']),
  code: z.string().trim().min(1).max(64),
  expectedAccountUpdatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type EmailProviderRecordHealthInput = z.infer<typeof zEmailProviderRecordHealthInput>;

export const zEmailProviderRecordAuthFailureInput = z.strictObject({
  accountId: zId,
  code: z.string().trim().min(1).max(64),
  expectedCredentialGeneration: z.number().int().min(1).nullable().optional(),
  expectedAccountUpdatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type EmailProviderRecordAuthFailureInput = z.infer<typeof zEmailProviderRecordAuthFailureInput>;

export const zEmailProviderDisconnectCall = z.strictObject({
  idempotencyKey: zId,
});
export type EmailProviderDisconnectCall = z.infer<typeof zEmailProviderDisconnectCall>;

export const zEmailProviderDisconnectResult = z.strictObject({
  disconnected: z.literal(true),
});
export type EmailProviderDisconnectResult = z.infer<typeof zEmailProviderDisconnectResult>;

export const zEmailProviderOutboundSecretPayload = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('resend'),
    apiKey: zNonEmptySecret,
  }),
  z.strictObject({
    provider: z.literal('ses'),
    accessKeyId: zNonEmptySecret,
    secretAccessKey: zNonEmptySecret,
  }),
  z.strictObject({
    provider: z.literal('postmark'),
    serverToken: zNonEmptySecret,
  }),
]);
export type EmailProviderOutboundSecretPayload = z.infer<typeof zEmailProviderOutboundSecretPayload>;

export const zEmailProviderWebhookSecretPayload = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('resend'),
    webhookSecret: zNonEmptySecret,
  }),
  z.strictObject({
    provider: z.literal('postmark'),
    webhookSecret: zNonEmptySecret.optional(),
    webhookUsername: zNonEmptySecret.optional(),
    webhookPassword: zNonEmptySecret.optional(),
  }),
]);
export type EmailProviderWebhookSecretPayload = z.infer<typeof zEmailProviderWebhookSecretPayload>;

// System-only opt-in sequence enrollment from a published campaign landing page (#12123): runs only when the visitor
// checked the explicit email marketing consent box. New or unconfirmed emails enter double opt-in (pending + confirm
// mail) and enroll only after confirmation; already-subscribed contacts enroll idempotently per submissionId.
export const zEmailSequenceEnrollFromLandingPageInput = z.strictObject({
  submissionId: zId,
  sequenceId: zId,
  partyId: zId,
  email: z.string().trim().min(3).max(254),
  name: z.string().trim().max(120).nullable().optional(),
  consentVersion: z.string().trim().min(1).max(64),
  emailConsentTextVersion: z.string().trim().min(1).max(64).nullable().optional(),
  consentedAt: z.iso.datetime({ offset: true }),
  pageSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/),
  pageTitle: z.string().trim().min(1).max(120),
  reconcileOnly: z.boolean().optional(),
});
export type EmailSequenceEnrollFromLandingPageInput = z.infer<typeof zEmailSequenceEnrollFromLandingPageInput>;



