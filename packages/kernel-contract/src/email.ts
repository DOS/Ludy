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
