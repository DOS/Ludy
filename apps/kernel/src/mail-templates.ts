// The templates queued mail is rendered from (#548), by template_key. A module that queues mail adds its template
// here; a queued mail whose template is missing fails with TEMPLATE_UNKNOWN rather than going out empty.
import type { MailTemplates } from './mail-queue.ts';
import { bookingMailTemplate } from './booking-mail.ts';
import { conversationReplyMailTemplate } from './conversation-reply-mail.ts';
import { digestMailTemplate } from './digest-mail.ts';
import { EINVOICE_NOTICE_MAIL_TEMPLATE, einvoiceNoticeMailTemplate } from './einvoice-notice-mail.ts';
import { HR_CANDIDATE_EMAIL_TEMPLATE, hrCandidateEmailMailTemplate } from './hr-candidate-email-mail.ts';
import { HR_PAYSLIP_EMAIL_TEMPLATE, hrPayslipEmailMailTemplate } from './hr-payslip-email-mail.ts';
import { EMAIL_SIGNUP_CONFIRM_TEMPLATE, emailConfirmMailTemplate } from './email-confirm-mail.ts';
import {
  EMAIL_CAMPAIGN_TEMPLATE,
  EMAIL_CAMPAIGN_TEST_TEMPLATE,
  emailCampaignMailTemplate,
  emailCampaignTestMailTemplate,
} from './email-campaign-mail.ts';
import { EMAIL_JOURNEY_TEMPLATE, emailJourneyMailTemplate } from './email-journey-mail.ts';
import { EMAIL_SEQUENCE_TEMPLATE, emailSequenceMailTemplate } from './email-sequence-mail.ts';
import { EMAIL_WELCOME_TEMPLATE, emailWelcomeMailTemplate } from './email-welcome-mail.ts';
import { EMAIL_API_V1_TEMPLATE, emailApiV1MailTemplate } from './email-api-v1-mail.ts';
import { FOLLOWUP_MAIL_TEMPLATE, followupMailTemplate } from './followup-mail.ts';
import { MISSING_INVOICE_TEMPLATE, missingInvoiceMailTemplate } from './missing-invoice-mail.ts';
import { notificationMailTemplate } from './notification-mail.ts';
import { PAYMENT_REMINDER_TEMPLATE, paymentReminderMailTemplate } from './payment-reminder-mail.ts';
import {
  NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE,
  NOTE_SHARE_OTP_MAIL_TEMPLATE,
  PORTAL_NOTIFICATION_MAIL_TEMPLATE,
  PORTAL_OTP_MAIL_TEMPLATE,
  ROADMAP_OTP_MAIL_TEMPLATE,
  ROADMAP_SHIPPED_MAIL_TEMPLATE,
} from '@ludy/kernel-contract';
import { notebookShareOtpMailTemplate, noteShareOtpMailTemplate } from './note-share-otp-mail.ts';
import { portalNotificationMailTemplate } from './portal-notification-mail.ts';
import { portalOtpMailTemplate } from './portal-otp-mail.ts';
import { projectWeeklyStatusMailTemplate } from './project-weekly-status-mail.ts';
import { roadmapOtpMailTemplate } from './roadmap-otp-mail.ts';
import { roadmapShippedMailTemplate } from './roadmap-shipped-mail.ts';
import { proposalReminderMailTemplate } from './proposal-reminder-mail.ts';
import { QUOTE_MAIL_TEMPLATE, quoteMailTemplate } from './quote-mail.ts';
import { SERVICE_PACK_RENEWAL_MAIL_TEMPLATE, servicePackRenewalMailTemplate } from './service-pack-renewal-mail.ts';
import {
  GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE,
  groupSessionWaitlistOfferMailTemplate,
} from './group-session-waitlist-mail.ts';
import { GIFT_CARD_EXPIRY_MAIL_TEMPLATE, giftCardExpiryMailTemplate } from './gift-card-expiry-mail.ts';
import { AFFILIATE_SETTLEMENT_MAIL_TEMPLATE, affiliateSettlementMailTemplate } from './affiliate-settlement-mail.ts';
import { LIFECYCLE_REMINDER_MAIL_TEMPLATE, lifecycleReminderMailTemplate } from './lifecycle-reminder-mail.ts';
import { RESTOCK_WAITLIST_MAIL_TEMPLATE, restockWaitlistMailTemplate } from './restock-waitlist-mail.ts';
import { reportMailTemplate } from './report-mail.ts';
import { signMailTemplates } from './sign-mail.ts';
import { morningMailTemplate } from './morning-mail.ts';
import { weeklyMailTemplate } from './weekly-mail.ts';
import { summaryReadyMailTemplate } from './summary-ready-mail.ts';
import { trackerAlertMailTemplate } from './tracker-alert-mail.ts';
import { todayMailTemplate } from './today-mail.ts';
import { ONBOARDING_WELCOME_MAIL_TEMPLATE, onboardingWelcomeMailTemplate } from './onboarding-welcome-mail.ts';
import { usageDeferredMailTemplate } from './usage-deferred-mail.ts';

export const MAIL_TEMPLATES: MailTemplates = {
  // The scheduled client report (#704).
  'social.report': reportMailTemplate,
  // Social notifications someone must act on (#579).
  'social.notification': notificationMailTemplate,
  // The weekly digest for the team (#1104).
  'social.digest': digestMailTemplate,
  // Proposals waiting for approval past the days the org set (#676).
  'kernel.proposal.reminder': proposalReminderMailTemplate,
  // Finance's request to a client company for its missing purchase invoices, and the monthly reminder (#669).
  [MISSING_INVOICE_TEMPLATE]: missingInvoiceMailTemplate,
  // Finance's reminder to a customer of its overdue invoices, sent by a person's click (#2488).
  [PAYMENT_REMINDER_TEMPLATE]: paymentReminderMailTemplate,
  // Finance's e-invoice non-core error notice to the buyer, queued after human review (#3697).
  [EINVOICE_NOTICE_MAIL_TEMPLATE]: einvoiceNoticeMailTemplate,
  // HR Stage 10A link-only PDPL-safe payslip and 03/TNCN notification (#2539).
  [HR_PAYSLIP_EMAIL_TEMPLATE]: hrPayslipEmailMailTemplate,
  // HR Stage 12C candidate recruiting email delivery (#6672).
  [HR_CANDIDATE_EMAIL_TEMPLATE]: hrCandidateEmailMailTemplate,
  // An org over a daily abuse limit (#675).
  'kernel.usage.deferred': usageDeferredMailTemplate,
  // The daily "Hôm nay cần bạn" mail of a member who opted in, counts and links only (#2406).
  'kernel.today_mail': todayMailTemplate,
  // One-time Ludy Welcome & Quick-Start onboarding email (#10383).
  [ONBOARDING_WELCOME_MAIL_TEMPLATE]: onboardingWelcomeMailTemplate,
  // A member's reply to an email conversation of the Inbox (#2439).
  'kernel.conversation_reply': conversationReplyMailTemplate,
  // A booking of the public booking page confirmed, moved or cancelled, and its reminders (#1319).
  'crm.booking': bookingMailTemplate,
  // A sent quote's mail with the link to its page (#2694).
  [QUOTE_MAIL_TEMPLATE]: quoteMailTemplate,
  // Grounded prepaid service pack renewal reminder email (#12506, Wave G2).
  [SERVICE_PACK_RENEWAL_MAIL_TEMPLATE]: servicePackRenewalMailTemplate,
  // Grounded group session waitlist seat-opening offer email (#12628, Wave H2).
  [GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE]: groupSessionWaitlistOfferMailTemplate,
  // Grounded digital gift card / prepaid store credit expiry reminder email (#12629, Wave H3).
  [GIFT_CARD_EXPIRY_MAIL_TEMPLATE]: giftCardExpiryMailTemplate,
  // Grounded monthly CTV / KOC affiliate commission statement email (#12847, Wave I3).
  [AFFILIATE_SETTLEMENT_MAIL_TEMPLATE]: affiliateSettlementMailTemplate,
  // Grounded 1-to-1 customer birthday perk or consumable reorder reminder email (#12846, Wave I2).
  [LIFECYCLE_REMINDER_MAIL_TEMPLATE]: lifecycleReminderMailTemplate,
  // Grounded mini-catalog restock waitlist back-in-stock notice email (#12849, Wave I5).
  [RESTOCK_WAITLIST_MAIL_TEMPLATE]: restockWaitlistMailTemplate,
  // The follow-up of a meeting, sent by the recorder's click with the published summary (L3, #2590).
  [FOLLOWUP_MAIL_TEMPLATE]: followupMailTemplate,
  // The recorder's "minutes draft ready" mail: a fixed line and the link, no title and no text of the draft (#3730).
  'meetings.summary_ready': summaryReadyMailTemplate,
  'meetings.tracker_alert': trackerAlertMailTemplate,
  // The member's opt-in morning mail of the day's meetings: a fixed line with the count and the link to the meetings page, no title (#3955).
  'meetings.morning': morningMailTemplate,
  // The member's opt-in Monday mail of the week's meetings: a fixed line with four counts and the link to the "this week" card, no title (#4967).
  'meetings.weekly': weeklyMailTemplate,
  // A project's weekly status shared by email to project members (#2609).
  'projects.weekly_status': projectWeeklyStatusMailTemplate,
  // Public roadmap 6-digit email OTP verification (#4399, ADR-0057).
  [ROADMAP_OTP_MAIL_TEMPLATE]: roadmapOtpMailTemplate,
  // Client portal 6-digit email OTP verification (#5894, ADR-0062).
  [PORTAL_OTP_MAIL_TEMPLATE]: portalOtpMailTemplate,
  // Client portal omnichannel notification email (#11180, Wave 36B Slice 1).
  [PORTAL_NOTIFICATION_MAIL_TEMPLATE]: portalNotificationMailTemplate,
  // Public read-only note share link 6-digit email OTP verification (#8344, Wave 17A Slice 2).
  [NOTE_SHARE_OTP_MAIL_TEMPLATE]: noteShareOtpMailTemplate,
  // Public read-only multi-page wiki notebook share link 6-digit email OTP verification (#10619, Wave 34D Slice 1).
  [NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE]: notebookShareOtpMailTemplate,
  // Public roadmap opt-in shipped changelog alerts (#4400, ADR-0057).
  [ROADMAP_SHIPPED_MAIL_TEMPLATE]: roadmapShippedMailTemplate,
  // Email double opt-in confirmation (#542, ADR-0034).
  [EMAIL_SIGNUP_CONFIRM_TEMPLATE]: emailConfirmMailTemplate,
  // Email E7 marketing campaigns and member-only test sends (#544).
  [EMAIL_CAMPAIGN_TEMPLATE]: emailCampaignMailTemplate,
  [EMAIL_CAMPAIGN_TEST_TEMPLATE]: emailCampaignTestMailTemplate,
  // Per-topic optional welcome email sent once on double opt-in or signup (#8187).
  [EMAIL_WELCOME_TEMPLATE]: emailWelcomeMailTemplate,
  // Multi-step drip email automation sequence step (#8770).
  [EMAIL_SEQUENCE_TEMPLATE]: emailSequenceMailTemplate,
  // Multi-branch customer journey email action node (#13110).
  [EMAIL_JOURNEY_TEMPLATE]: emailJourneyMailTemplate,
  // External transactional Email API v1 structured send (#10368).
  [EMAIL_API_V1_TEMPLATE]: emailApiV1MailTemplate,
  // Public eSign invitation, reminder, OTP verification, and completed document notifications (#3324).
  ...signMailTemplates,
};
