// The provider interface (Email plan §3.9, ADR-0034 decision 5). A provider sends one mail and says what happened; it
// never throws for a refusal, so callers decide retries from the result alone. Mail bodies may carry secrets (an
// invite's accept link): nothing here logs a body, a recipient or a provider's error message, only codes.

export interface OutboundMail {
  to: string;
  subject: string;
  text: string;
  html: string;
  // The Message-ID header, "<id@domain>"; unset, the transport makes one. HTTP providers also derive their
  // idempotency key from it, so a retry of the same mail is not sent twice.
  messageId?: string;
  // The envelope sender that bounce reports go to (#539: bounce+<token>@INBOUND_DOMAIN). SMTP uses it; HTTP providers
  // report bounces through their webhooks instead.
  returnPath?: string;
  // Where replies go (#669: the org's inbound address, so a client's reply with invoices reaches the Inbox).
  replyTo?: string;
  // Threading (#2439): the Message-ID this mail answers and the Message-IDs of the thread so far, "<id@domain>" each, so the
  // recipient's client files it with the conversation.
  inReplyTo?: string;
  references?: readonly string[];
  // The name shown as the sender (the org's own name, #2439), the address staying the deployment's; a control character or an
  // angle bracket in it is dropped by the provider.
  fromName?: string;
  // Verified org sender email address resolved from ludy_email.sender_domain (#540, #544). When unset, providers use their configured default.
  fromAddress?: string;
  // Files sent with the mail: text (#1319: a booking's .ics event) or bytes (#2695: a quote's PDF).
  attachments?: readonly MailAttachment[];
  // RFC 2369 / RFC 8058 unsubscribe targets for marketing mail (#543): signed HTTPS URL and optional mailto:.
  listUnsubscribe?: readonly string[];
  listUnsubscribePost?: boolean;
  // RFC 2919 mailing list identifier (e.g. "<topic-id.domain>") and Gmail Feedback-ID for bulk campaign mail (#544).
  listId?: string;
  feedbackId?: string;
  // Logical sending stream so providers with separate transactional/broadcast streams (e.g. Postmark) route cleanly (#11939).
  stream?: 'system' | 'transactional' | 'marketing';
  // Optional provider-level categorization tag and bounded string metadata (e.g. Postmark Tag / Metadata, #11939).
  tag?: string;
  metadata?: Readonly<Record<string, string>>;
  // Optional org DKIM key for direct SMTP signing (#540, #544); never logged.
  dkim?: { domainName: string; keySelector: string; privateKey: string };
}

export interface MailAttachment {
  filename: string;
  // The MIME type, parameters included ("text/calendar; method=PUBLISH; charset=UTF-8").
  contentType: string;
  // Text is sent as UTF-8; bytes are sent as they are. A provider never reads either.
  content: string | Uint8Array;
}

// How safe it is to repeat a send whose outcome is unknown (ADR-0025): 'idempotent' when the provider drops a repeat
// of the same mail, 'never' when a repeat may deliver it twice.
export type RetrySafety = 'safe' | 'idempotent' | 'reconcile_only' | 'never';

export type MailErrorKind =
  | 'invalid_recipient'
  | 'suppressed_by_provider'
  | 'rate_limited'
  | 'auth'
  | 'unverified_sender'
  | 'bad_request'
  | 'transient';

// 'rejected': the provider did not take the mail, for the reason `error` names (`transient` and `rate_limited` may
// succeed later). 'unknown': the provider may have taken it (a timeout, a 5xx after the request was sent).
// `code` is safe to log and to store: an error code and status, never a message.
export type SendResult =
  | { status: 'accepted'; providerMessageId?: string }
  | { status: 'rejected'; error: MailErrorKind; code: string; retryAfterMs?: number; suppressionScope?: 'all' | 'marketing' }
  | { status: 'unknown'; code: string };

// Delivery events (Email plan §3.2): the kinds E2 records. Unsubscribes and clicks come with E6 and E8.
export type MailEventKind = 'delivered' | 'deferred' | 'bounce_hard' | 'bounce_soft' | 'complaint';

export interface MailEvent {
  // Unique per provider event, so a replayed webhook is recognized.
  providerEventId: string;
  // The id the provider gave the mail when it accepted it (mail_message.provider_message_id).
  providerMessageId: string;
  kind: MailEventKind;
  occurredAt: string;
  // Bounded, and never an address or a provider message: for example the bounce type.
  detail: Record<string, string>;
}

export interface WebhookRequest {
  // Header names in lower case.
  headers: Record<string, string | undefined>;
  // The raw body, as received: signatures cover these exact bytes.
  body: string;
}

export class WebhookRejected extends Error {
  readonly reason: 'signature' | 'stale' | 'malformed' | 'capacity';
  constructor(reason: 'signature' | 'stale' | 'malformed' | 'capacity') {
    super(`webhook rejected: ${reason}`);
    this.name = 'WebhookRejected';
    this.reason = reason;
  }
}

export interface EmailProviderHealthCheckResult {
  ok: boolean;
  status: 'ok' | 'auth_error' | 'error';
  code: string;
}

export interface MailProvider {
  // Stored in mail_message.provider: lower case, digits and underscores, at most 32 characters.
  readonly name: string;
  // false: no provider is configured and send() only logs that the mail was not sent.
  readonly enabled: boolean;
  readonly sendRetrySafety: RetrySafety;
  send(mail: OutboundMail): Promise<SendResult>;
  // Checks the signature and returns the events of one webhook delivery, or throws WebhookRejected. Absent when the
  // provider has no webhooks (SMTP: bounces arrive as DSN mails through the inbound route).
  parseWebhook?(request: WebhookRequest, now?: number): MailEvent[] | Promise<MailEvent[]>;
}
