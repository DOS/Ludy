// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral MailboxProvisioningAdapter port, strict FQDN/local-part/quota Zod validators,
// and secret-redacted typed errors for Ludy Mail Phase 2 hosted mailboxes (ADR-0071, #13489).
import { domainToASCII } from 'node:url';
import { z } from 'zod';

export const MAILBOX_PROVISIONING_PROVIDERS = ['sandbox', 'stalwart', 'external_imap'] as const;
export type MailboxProvisioningProvider = (typeof MAILBOX_PROVISIONING_PROVIDERS)[number];

export const PROVISIONING_ERROR_CODES = [
  'DOMAIN_ALREADY_EXISTS',
  'MAILBOX_ALREADY_EXISTS',
  'MAILBOX_NOT_FOUND',
  'AUTH_FAILED',
  'RATE_LIMITED',
  'UNREACHABLE',
  'BAD_REQUEST',
] as const;
export type ProvisioningErrorCode = (typeof PROVISIONING_ERROR_CODES)[number];

export const MAILBOX_TRANSFER_MODES = ['archive_copy', 'alias_and_suspend', 'reassign_owner'] as const;
export type MailboxTransferMode = (typeof MAILBOX_TRANSFER_MODES)[number];

export const MIN_MAILBOX_QUOTA_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_MAILBOX_QUOTA_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB
export const DEFAULT_MAILBOX_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

const RESERVED_TLDS: ReadonlySet<string> = new Set([
  'localhost',
  'local',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'test',
  'invalid',
  'example',
  'onion',
  'arpa',
  'alt',
]);

// ASCII FQDN: at least two labels, each 1..63 chars, no leading/trailing hyphen, TLD starts with a letter (excludes IPv4).
const ASCII_FQDN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// DNS TXT/SPF target FQDN: permits leading/interior underscores in non-TLD labels (e.g. `_spf.google.com`).
const ASCII_DNS_RECORD_DOMAIN_RE = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// Strict mailbox local part: 1..64 safe ASCII chars, no leading/trailing dot, no slashes/percent/whitespace/CRLF.
const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
// DNS DKIM selector label: 1..63 chars, alphanumeric plus internal underscore/hyphen.
const DKIM_SELECTOR_RE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;

/** Returns true if a string contains any ASCII control character (0x00..0x1f or 0x7f). */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Returns true if a string contains any whitespace or ASCII control character. */
export function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a public custom-domain FQDN (IDNA/punycode safe, lowercase ASCII, no trailing dot).
 * Rejects IP literals, wildcards, whitespace, control/CRLF chars, URL syntax, and reserved/internal TLDs.
 */
export function normalizeHostedDomain(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  if (raw.includes('*') || raw.includes('..') || /[/@:?#\\[\]%]/.test(raw)) return null;
  const withoutTrailingDot = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (withoutTrailingDot.length === 0 || withoutTrailingDot.length > 253 || withoutTrailingDot.startsWith('.')) {
    return null;
  }
  const ascii = domainToASCII(withoutTrailingDot.toLowerCase());
  if (!ascii || ascii.length > 253 || !ASCII_FQDN_RE.test(ascii)) return null;
  const lastDot = ascii.lastIndexOf('.');
  if (lastDot <= 0) return null;
  const tld = ascii.slice(lastDot + 1);
  if (RESERVED_TLDS.has(tld)) return null;
  return ascii;
}

/**
 * Validates and normalizes a public DNS record target domain (such as an SPF `include:` target like `_spf.google.com`).
 * Allows underscores in non-TLD labels while rejecting IP literals, wildcards, control/whitespace chars, and reserved TLDs.
 */
export function normalizeSpfIncludeDomain(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  if (raw.includes('*') || raw.includes('..') || /[/@:?#\\[\]%]/.test(raw)) return null;
  const withoutTrailingDot = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (withoutTrailingDot.length === 0 || withoutTrailingDot.length > 253 || withoutTrailingDot.startsWith('.')) {
    return null;
  }
  const labels = withoutTrailingDot.toLowerCase().split('.');
  if (labels.length < 2) return null;
  const asciiLabels: string[] = [];
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (label.includes('_')) {
      asciiLabels.push(label);
    } else {
      const converted = domainToASCII(label);
      if (!converted) return null;
      asciiLabels.push(converted);
    }
  }
  const ascii = asciiLabels.join('.');
  if (ascii.length > 253 || !ASCII_DNS_RECORD_DOMAIN_RE.test(ascii)) return null;
  const tld = asciiLabels[asciiLabels.length - 1]!;
  if (RESERVED_TLDS.has(tld)) return null;
  return ascii;
}

/** Validates and normalizes a mailbox local part (lowercase, no consecutive dots, no control/path/whitespace chars). */
export function normalizeMailboxLocalPart(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  const lower = raw.toLowerCase();
  if (lower.includes('..') || !LOCAL_PART_RE.test(lower)) return null;
  return lower;
}

/** Validates and normalizes a full hosted mailbox email address (`local@domain`). */
export function normalizeMailboxAddress(raw: string): { address: string; localPart: string; domain: string } | null {
  if (typeof raw !== 'string' || raw.length < 5 || raw.length > 254) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@') || at >= raw.length - 1) return null;
  const localPart = normalizeMailboxLocalPart(raw.slice(0, at));
  const domain = normalizeHostedDomain(raw.slice(at + 1));
  if (!localPart || !domain) return null;
  const address = `${localPart}@${domain}`;
  if (address.length > 254) return null;
  return { address, localPart, domain };
}

/** Validates and normalizes a DNS DKIM selector label. */
export function normalizeDkimSelector(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 63) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  const lower = raw.toLowerCase();
  return DKIM_SELECTOR_RE.test(lower) ? lower : null;
}

/**
 * Redacts raw credentials, auth headers, and caller-provided secret values from diagnostic strings
 * so secrets never leak into error messages or logs.
 */
export function redactProvisioningText(input: string, secrets: readonly string[] = []): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : input[i]!;
  }
  for (const secret of secrets) {
    if (secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [REDACTED]');
  out = out.replace(/\b(password|passwd|secret|token|apikey|api_key)"?\s*[:=]\s*"?[^\s,;"]+/gi, '$1=[REDACTED]');
  return out.replace(/\s+/g, ' ').trim().slice(0, 240);
}

export interface ProvisioningErrorOptions {
  retryAfterMs?: number | undefined;
  httpStatus?: number | undefined;
  secrets?: readonly string[] | undefined;
}

export class ProvisioningError extends Error {
  readonly code: ProvisioningErrorCode;
  readonly provider: MailboxProvisioningProvider;
  readonly retryAfterMs: number | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    code: ProvisioningErrorCode,
    provider: MailboxProvisioningProvider,
    message: string,
    options: ProvisioningErrorOptions = {},
  ) {
    super(redactProvisioningText(message, options.secrets));
    this.name = 'ProvisioningError';
    this.code = code;
    this.provider = provider;
    this.retryAfterMs = options.retryAfterMs;
    this.httpStatus = options.httpStatus;
  }
}

export const zHostedDomain = z.string().transform((value, ctx): string => {
  const normalized = normalizeHostedDomain(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Domain must be a valid public FQDN' });
    return z.NEVER;
  }
  return normalized;
});

export const zMailboxLocalPart = z.string().transform((value, ctx): string => {
  const normalized = normalizeMailboxLocalPart(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Local part contains invalid characters or formatting' });
    return z.NEVER;
  }
  return normalized;
});

export const zMailboxAddress = z.string().transform((value, ctx): string => {
  const normalized = normalizeMailboxAddress(value);
  if (!normalized) {
    ctx.addIssue({ code: 'custom', message: 'Mailbox address must be a valid email on a public FQDN' });
    return z.NEVER;
  }
  return normalized.address;
});

export const zMailboxQuotaBytes = z
  .number()
  .int()
  .min(MIN_MAILBOX_QUOTA_BYTES)
  .max(MAX_MAILBOX_QUOTA_BYTES);

export const zDisplayName = z
  .string()
  .min(1)
  .max(120)
  .refine((v) => !hasControlChars(v), 'Display name must not contain control characters')
  .transform((v) => v.trim())
  .refine((v) => v.length > 0, 'Display name must not be blank');

export const zInitialPassword = z
  .string()
  .min(12)
  .max(256)
  .refine((v) => !hasControlChars(v), 'Password must not contain control characters');

export const zProvisionDomainInput = z.strictObject({
  domain: zHostedDomain,
  description: zDisplayName.optional(),
  defaultQuotaBytes: zMailboxQuotaBytes.optional(),
  idempotent: z.boolean().optional(),
});
export type ProvisionDomainInput = z.input<typeof zProvisionDomainInput>;

export interface ProvisionDomainResult {
  provider: MailboxProvisioningProvider;
  domain: string;
  status: 'provisioned' | 'already_exists';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zCreateMailboxInput = z
  .strictObject({
    domain: zHostedDomain,
    localPart: zMailboxLocalPart,
    displayName: zDisplayName.optional(),
    quotaBytes: zMailboxQuotaBytes.optional(),
    initialPassword: zInitialPassword.optional(),
    idempotent: z.boolean().optional(),
  })
  .refine((v) => v.localPart.length + 1 + v.domain.length <= 254, {
    message: 'Full mailbox address must not exceed 254 characters',
  });
export type CreateMailboxInput = z.input<typeof zCreateMailboxInput>;

export interface CreateMailboxResult {
  provider: MailboxProvisioningProvider;
  address: string;
  localPart: string;
  domain: string;
  externalId: string;
  status: 'active' | 'already_exists';
  quotaBytes: number | null;
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zAliasInput = z
  .strictObject({
    mailboxAddress: zMailboxAddress,
    aliasAddress: zMailboxAddress,
    idempotent: z.boolean().optional(),
  })
  .refine((v) => v.mailboxAddress !== v.aliasAddress, {
    message: 'Alias address must differ from primary mailbox address',
  });
export type AliasInput = z.input<typeof zAliasInput>;

export interface AliasResult {
  provider: MailboxProvisioningProvider;
  mailboxAddress: string;
  aliasAddress: string;
  status: 'added' | 'already_exists';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export interface RemoveAliasResult {
  provider: MailboxProvisioningProvider;
  mailboxAddress: string;
  aliasAddress: string;
  status: 'removed' | 'not_present';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zMailboxRefInput = z.strictObject({
  address: zMailboxAddress,
  reason: zDisplayName.optional(),
});
export type MailboxRefInput = z.input<typeof zMailboxRefInput>;

export interface MailboxStatusResult {
  provider: MailboxProvisioningProvider;
  address: string;
  status: 'active' | 'suspended';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zDeleteMailboxInput = z.strictObject({
  address: zMailboxAddress,
  idempotent: z.boolean().optional(),
});
export type DeleteMailboxInput = z.input<typeof zDeleteMailboxInput>;

export interface DeleteMailboxResult {
  provider: MailboxProvisioningProvider;
  address: string;
  status: 'deleted' | 'not_found';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zRotateMailboxPasswordInput = z.strictObject({
  address: zMailboxAddress,
  newPassword: zInitialPassword,
  reason: zDisplayName.optional(),
});
export type RotateMailboxPasswordInput = z.input<typeof zRotateMailboxPasswordInput>;

export interface RotateMailboxPasswordResult {
  provider: MailboxProvisioningProvider;
  address: string;
  status: 'rotated';
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

export const zTransferMailboxInput = z
  .strictObject({
    sourceAddress: zMailboxAddress,
    targetAddress: zMailboxAddress,
    mode: z.enum(MAILBOX_TRANSFER_MODES).optional(),
    suspendSource: z.boolean().optional(),
    addSourceAsAlias: z.boolean().optional(),
  })
  .refine((v) => v.sourceAddress !== v.targetAddress, {
    message: 'Transfer target mailbox must differ from source mailbox',
  });
export type TransferMailboxInput = z.input<typeof zTransferMailboxInput>;

export interface TransferMailboxResult {
  provider: MailboxProvisioningProvider;
  sourceAddress: string;
  targetAddress: string;
  mode: MailboxTransferMode;
  sourceSuspended: boolean;
  aliasAdded: boolean;
  archiveFolderName: string;
  operatorManaged: boolean;
  operatorActionHint?: string | undefined;
}

/** Parses an input with a Zod schema or throws a secret-free ProvisioningError('BAD_REQUEST', ...). */
export function parseProvisioningInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
  provider: MailboxProvisioningProvider,
): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    const detail = issue?.message ?? 'Invalid provisioning request';
    throw new ProvisioningError('BAD_REQUEST', provider, `${path}${detail}`);
  }
  return parsed.data;
}

/** Builds a deterministic archive folder name for an offboarding transfer (R3). */
export function transferArchiveFolderName(sourceAddress: string): string {
  const at = sourceAddress.indexOf('@');
  const localPart = at > 0 ? sourceAddress.slice(0, at) : sourceAddress;
  return `Archive/${localPart}`;
}

export const zRollbackTransferInput = z
  .strictObject({
    sourceAddress: zMailboxAddress,
    targetAddress: zMailboxAddress,
    removeAlias: z.boolean(),
    restoreSourceEmail: z.boolean(),
    resumeSource: z.boolean(),
  })
  .refine((v) => v.sourceAddress !== v.targetAddress, {
    message: 'Transfer target mailbox must differ from source mailbox',
  });
export type RollbackTransferInput = z.input<typeof zRollbackTransferInput>;

export interface MailboxProvisioningAdapter {
  readonly provider: MailboxProvisioningProvider;
  provisionDomain(input: ProvisionDomainInput): Promise<ProvisionDomainResult>;
  createMailbox(input: CreateMailboxInput): Promise<CreateMailboxResult>;
  addAlias(input: AliasInput): Promise<AliasResult>;
  removeAlias(input: AliasInput): Promise<RemoveAliasResult>;
  suspendMailbox(input: MailboxRefInput): Promise<MailboxStatusResult>;
  resumeMailbox(input: MailboxRefInput): Promise<MailboxStatusResult>;
  rotatePassword(input: RotateMailboxPasswordInput): Promise<RotateMailboxPasswordResult>;
  deleteMailbox(input: DeleteMailboxInput): Promise<DeleteMailboxResult>;
  transferMailbox(input: TransferMailboxInput): Promise<TransferMailboxResult>;
  rollbackTransfer?(input: RollbackTransferInput): Promise<void>;
}
