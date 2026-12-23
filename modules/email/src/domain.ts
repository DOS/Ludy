// SPDX-License-Identifier: AGPL-3.0-only
// The pure rules of sender domains (email plan docs/plan/email.md section 3.4): which names may be a sender domain, the DNS records an
// org publishes, how what a lookup found is judged, which status follows, and which From address a mail may carry. No I/O: the worker
// reads DNS through a DnsTxtReader and the commands store what these functions decide.
import { domainToASCII } from 'node:url';
import { EMAIL_DOMAIN_STATUSES, EMAIL_RECORD_PURPOSES, type EmailByoProvider, type EmailDmarcPolicy, type EmailDomainStatus, type EmailRecordPurpose } from '@ludy/kernel-contract';

// What the DNS check reads. A lookup answers its TXT values, an empty list for "no such record" (NXDOMAIN or no data), or `ok: false` when the
// resolver itself did not answer (a timeout, SERVFAIL): the check then says nothing about the domain and keeps its status.
export type TxtAnswer = { ok: true; values: readonly string[] } | { ok: false };
export interface DnsTxtReader {
  readTxt(name: string): Promise<TxtAnswer>;
}

export const SENDER_DOMAIN_STATUSES = EMAIL_DOMAIN_STATUSES;
export type SenderDomainStatus = EmailDomainStatus;

// How many domains one org keeps, so an owner (or a script holding an owner's session) cannot fill the table and the daily sweep.
export const MAX_SENDER_DOMAINS_PER_ORG = 20;

// A recheck is refused within this many seconds of the last one: the person waits for DNS to spread, and the resolver is not hammered.
export const RECHECK_MIN_SECONDS = 60;

// The next check after a recorded result: an hour while the domain waits to be proven (the org is publishing records now) or is failing, a day after (the
// daily check of the plan), a quarter of an hour when the resolver did not answer.
export const NEXT_CHECK_SECONDS = { pending: 3600, settled: 86_400, unavailable: 900 } as const;

// How long continuous DNS unavailability may keep a verified domain verified before moving it to failing (24 hours),
// and how long a failing domain holds its name before releasing it back to pending so another org may verify it (7 days).
export const DNS_UNAVAILABLE_LIMIT_SECONDS = 86_400;
export const FAILING_HOLD_LIMIT_SECONDS = 7 * 86_400;

// The first labels that are never a business's domain: names that resolve inside a network or are reserved (RFC 2606, 6761, 6762).
const RESERVED_TLDS = new Set(['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'test', 'invalid', 'example', 'onion', 'arpa', 'alt']);
const DOMAIN_FORMAT = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/;

// The domain a person typed, as stored (lower case ASCII, no trailing dot), or null when it is not a public domain name an org could own: a URL,
// an address, a single label, an IP address, a reserved or internal name. This is the egress rule of the DNS check, which only ever looks up names
// built from a domain that passed it.
export function normalizeDomain(input: string): string | null {
  const trimmed = input.trim().replace(/\.$/, '');
  if (trimmed.length === 0 || trimmed.length > 253 || /[\s/@:?#\\]/.test(trimmed)) return null;
  const ascii = domainToASCII(trimmed.toLowerCase());
  if (!ascii || !DOMAIN_FORMAT.test(ascii) || ascii.length > 253) return null;
  const tld = ascii.slice(ascii.lastIndexOf('.') + 1);
  if (RESERVED_TLDS.has(tld)) return null;
  return ascii;
}

// The names the check reads.
export function dnsNames(domain: string, selector: string): { verify: string; spf: string; dkim: string; dmarc: string } {
  return { verify: `_ludy-challenge.${domain}`, spf: domain, dkim: `${selector}._domainkey.${domain}`, dmarc: `_dmarc.${domain}` };
}

export const RECORD_PURPOSES = EMAIL_RECORD_PURPOSES;
export type RecordPurpose = EmailRecordPurpose;
export interface DnsRecord {
  purpose: RecordPurpose;
  type: 'TXT';
  name: string;
  value: string;
}

// The deployment's SPF include (MAIL_SPF_INCLUDE: the sending provider's), set once at boot. Null: the deployment names none, so the SPF
// record only has to exist and not allow everyone.
let spfInclude: string | null = null;
export function setSpfInclude(value: string | null): void {
  spfInclude = value && /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])$/i.test(value) ? value.toLowerCase() : null;
}
export function spfIncludeOf(): string | null {
  return spfInclude;
}

// SPF include mechanism for each per-org BYO email provider (#11940, #12104):
// - Amazon SES: amazonses.com
// - Postmark: spf.mtasv.net
// - Resend: null (Resend authenticates via its return-path subdomain send.<domain> rather than a root SPF include)
export const BYO_PROVIDER_SPF_INCLUDE: Readonly<Record<EmailByoProvider, string | null>> = {
  ses: 'amazonses.com',
  postmark: 'spf.mtasv.net',
  resend: null,
};

// Effective SPF include for an org: the active BYO provider's include when connected, else the deployment fallback (MAIL_SPF_INCLUDE).
export function effectiveSpfInclude(byoProvider: EmailByoProvider | null, fallback: string | null = spfInclude): string | null {
  return byoProvider !== null ? BYO_PROVIDER_SPF_INCLUDE[byoProvider] : fallback;
}

// Canonical token stored in ludy_email.sender_domain.spf_checked_include for an effective SPF include:
// '' represents null (Resend BYO or unset global MAIL_SPF_INCLUDE), while non-empty lowercase strings
// identify the exact include mechanism that was verified. SQL NULL means unchecked or pre-migration legacy.
export function spfCheckedIncludeToken(include: string | null): string {
  return include === null ? '' : include.toLowerCase();
}

export interface EffectiveSpfOkInput {
  checkedAt: Date | string | null;
  spfOk: boolean | null;
  spfCheckedInclude: string | null;
  effectiveInclude: string | null;
  hasByoProvider: boolean;
}

// Whether a stored spf_ok reading still applies to the org's current effective SPF include.
// Returns null (pending recheck) when never checked, when spf_ok is null, when the check ran against
// a different include (after connecting, switching, or disconnecting a BYO provider), or when a legacy
// row (spf_checked_include === null) is viewed under an active BYO provider.
export function effectiveSpfOk(input: EffectiveSpfOkInput): boolean | null {
  if (input.checkedAt === null || input.spfOk === null) return null;
  if (input.spfCheckedInclude !== null) {
    return input.spfCheckedInclude.toLowerCase() === spfCheckedIncludeToken(input.effectiveInclude)
      ? input.spfOk
      : null;
  }
  return input.hasByoProvider ? null : input.spfOk;
}

export interface SpfRecheckRow {
  status: SenderDomainStatus;
  checkedAt: Date | string | null;
  spfOk: boolean | null;
  spfCheckedInclude: string | null;
  dkimOk: boolean | null;
  dmarcPresent: boolean | null;
}

// True when marketing currently has no eligible domain ONLY because at least one verified DMARC-ready
// domain with a prior passing SPF check is awaiting re-evaluation against the org's new non-null SPF include.
// When effectiveInclude is null (Resend BYO or unset MAIL_SPF_INCLUDE), SPF alone cannot restore marketing
// eligibility, so callers must not defer waiting for an SPF recheck.
export function hasPendingSpfRecheck(
  rows: readonly SpfRecheckRow[],
  effectiveInclude: string | null,
  hasByoProvider: boolean,
): boolean {
  if (effectiveInclude === null) return false;
  let hasPending = false;
  for (const r of rows) {
    const spfOk = effectiveSpfOk({
      checkedAt: r.checkedAt,
      spfOk: r.spfOk,
      spfCheckedInclude: r.spfCheckedInclude,
      effectiveInclude,
      hasByoProvider,
    });
    if (marketingEligible({ status: r.status, spfOk, dkimOk: r.dkimOk, dmarcPresent: r.dmarcPresent }, effectiveInclude)) {
      return false;
    }
    if (r.status === 'verified' && r.dmarcPresent === true && r.spfOk === true && spfOk === null) {
      hasPending = true;
    }
  }
  return hasPending;
}

export interface DomainFacts {
  domain: string;
  verifyToken: string;
  dkimSelector: string;
  dkimPublicKey: string;
}

// The records an org publishes for a domain, in the order the screen shows them: the proof of control, the SPF record, the DKIM key Ludy made for it
// and DMARC (a monitoring policy to start with: `p=none` still counts as present, the org tightens it when its reports are clean).
export function expectedRecords(facts: DomainFacts, include: string | null = spfInclude): DnsRecord[] {
  const names = dnsNames(facts.domain, facts.dkimSelector);
  return [
    { purpose: 'verify', type: 'TXT', name: names.verify, value: `ludy-verify=${facts.verifyToken}` },
    { purpose: 'spf', type: 'TXT', name: names.spf, value: include ? `v=spf1 include:${include} ~all` : 'v=spf1 include:<your sending provider> ~all' },
    { purpose: 'dkim', type: 'TXT', name: names.dkim, value: `v=DKIM1; k=rsa; p=${facts.dkimPublicKey}` },
    { purpose: 'dmarc', type: 'TXT', name: names.dmarc, value: `v=DMARC1; p=none; rua=mailto:dmarc@${facts.domain}` },
  ];
}

export interface DomainReads {
  verify: TxtAnswer;
  spf: TxtAnswer;
  dkim: TxtAnswer;
  dmarc: TxtAnswer;
}

export interface DomainEvaluation {
  txtOk: boolean;
  spfOk: boolean;
  dkimOk: boolean;
  dmarcPresent: boolean;
  dmarcPolicy?: EmailDmarcPolicy | null;
  // A lookup that decides the status (the proof, SPF or DKIM) the resolver did not answer: the status is indeterminate and does not move.
  unavailable: boolean;
  // Which of the four lookups the resolver answered (true) vs failed to answer (false).
  txtChecked?: boolean;
  spfChecked?: boolean;
  dkimChecked?: boolean;
  dmarcChecked?: boolean;
}

const tagsOf = (record: string): Map<string, string> => {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const at = part.indexOf('=');
    if (at > 0) tags.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).replace(/\s+/g, ''));
  }
  return tags;
};

const SPF_ALL = /^[+?~-]?all$/;
const SPF_ALLOW_MECHANISM = /^(?:\+?(?:ip4:.+|ip6:.+|include:.+|a(?:[:/]|$)|mx(?:[:/]|$)|ptr(?:[:/]|$)|exists:.+)|redirect=.+)/;

export function parseDmarcPolicy(records: readonly string[]): EmailDmarcPolicy | null {
  const dmarcRecords = records.filter((v) => /^v=dmarc1\s*(;|$)/i.test(v.trim()));
  if (dmarcRecords.length !== 1) return null;
  const policy = tagsOf(dmarcRecords[0]!).get('p')?.toLowerCase();
  if (policy === 'none' || policy === 'quarantine' || policy === 'reject') return policy;
  return null;
}

function isSpfValid(records: readonly string[], include: string | null): boolean {
  const spfRecords = records.filter((v) => /^v=spf1(\s|$)/i.test(v.trim()));
  if (spfRecords.length !== 1) return false;
  const tokens = spfRecords[0]!.trim().toLowerCase().split(/\s+/).slice(1);
  if (tokens.some((t) => t === 'all' || t === '+all')) return false;
  const allAt = tokens.findIndex((t) => SPF_ALL.test(t));
  const active = allAt >= 0 ? tokens.slice(0, allAt) : tokens;
  if (include !== null) {
    const target = include.toLowerCase();
    for (const token of active) {
      if (token === `include:${target}` || token === `+include:${target}`) return true;
      if (token === `-include:${target}` || token === `~include:${target}` || token === `?include:${target}`) return false;
    }
    return false;
  }
  return active.some((t) => SPF_ALLOW_MECHANISM.test(t));
}

// Judges what the four lookups found. Each field is a plain yes or no: the proof of control is present, there is exactly one SPF record, it names the
// deployment's include (when there is one) before any `all` directive and does not allow everyone (`+all` or a bare `all`), the DKIM record carries Ludy's
// public key, and a single valid DMARC policy record exists. When answered lookups already prove (TXT + SPF or TXT + DKIM) or disprove (missing TXT proof,
// or both SPF and DKIM answered negative) the domain, the status must still advance instead of freezing on an unrelated lookup timeout.
export function evaluateReads(reads: DomainReads, facts: DomainFacts, include: string | null = spfInclude): DomainEvaluation {
  const values = (a: TxtAnswer): readonly string[] => (a.ok ? a.values : []);
  const txtOk = reads.verify.ok && values(reads.verify).some((v) => v.trim() === `ludy-verify=${facts.verifyToken}`);
  const spfOk = reads.spf.ok && isSpfValid(values(reads.spf), include);
  const dkimOk =
    reads.dkim.ok &&
    values(reads.dkim).some((v) => {
      const tags = tagsOf(v);
      return tags.get('p') === facts.dkimPublicKey && (tags.get('v') === undefined || tags.get('v')!.toUpperCase() === 'DKIM1');
    });
  const dmarcPolicy = reads.dmarc.ok ? parseDmarcPolicy(values(reads.dmarc)) : null;
  const dmarcPresent = dmarcPolicy !== null;
  const provenTrue = txtOk && (spfOk || dkimOk);
  const provenFalse = (reads.verify.ok && !txtOk) || (reads.spf.ok && !spfOk && reads.dkim.ok && !dkimOk);
  // DMARC does not decide the status, so a DMARC lookup the resolver could not answer reads as "no record" (marketing stays off) and never freezes the others.
  const unavailable = !provenTrue && !provenFalse;
  return {
    txtOk,
    spfOk,
    dkimOk,
    dmarcPresent,
    dmarcPolicy,
    unavailable,
    txtChecked: reads.verify.ok,
    spfChecked: reads.spf.ok,
    dkimChecked: reads.dkim.ok,
    dmarcChecked: reads.dmarc.ok,
  };
}

// Whether the evidence proves the org controls the domain and has set it up to send: the proof of control, and SPF or DKIM.
export const proves = (e: Pick<DomainEvaluation, 'txtOk' | 'spfOk' | 'dkimOk'>): boolean => e.txtOk && (e.spfOk || e.dkimOk);

export interface StatusStep {
  status: SenderDomainStatus;
  // The domain stays unproven because another org holds it.
  heldElsewhere: boolean;
  // Seconds to the next check.
  nextCheckSeconds: number;
}

export interface StatusTiming {
  nowMs: number;
  unavailableSinceMs: number | null;
  failingSinceMs: number | null;
}

// The status a check leads to. A resolver that did not answer moves nothing until the outage exceeds DNS_UNAVAILABLE_LIMIT_SECONDS (24 hours),
// after which a verified domain turns failing so it cannot keep sending without proof. A failing domain keeps holding its name for up to
// FAILING_HOLD_LIMIT_SECONDS (7 days) before moving back to pending and releasing the hold. Proof makes a domain verified, unless another org
// already holds it: this org then waits, pending, with the reason.
export function nextStatus(previous: SenderDomainStatus, evaluation: DomainEvaluation, heldByAnotherOrg: boolean, timing?: StatusTiming): StatusStep {
  const failingElapsedMs = timing && timing.failingSinceMs !== null ? Math.max(0, timing.nowMs - timing.failingSinceMs) : 0;
  if (evaluation.unavailable) {
    if (previous === 'failing' && failingElapsedMs >= FAILING_HOLD_LIMIT_SECONDS * 1000) {
      return { status: 'pending', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
    }
    const unavailableElapsedMs = timing && timing.unavailableSinceMs !== null ? Math.max(0, timing.nowMs - timing.unavailableSinceMs) : 0;
    if (previous === 'verified' && unavailableElapsedMs >= DNS_UNAVAILABLE_LIMIT_SECONDS * 1000) {
      return { status: 'failing', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
    }
    if (previous === 'pending' && unavailableElapsedMs >= DNS_UNAVAILABLE_LIMIT_SECONDS * 1000) {
      return { status: 'pending', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
    }
    return { status: previous, heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.unavailable };
  }
  if (proves(evaluation)) {
    if (heldByAnotherOrg && previous === 'pending') return { status: 'pending', heldElsewhere: true, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
    return { status: 'verified', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.settled };
  }
  if (previous === 'pending') return { status: 'pending', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
  if (previous === 'failing' && failingElapsedMs >= FAILING_HOLD_LIMIT_SECONDS * 1000) {
    return { status: 'pending', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
  }
  // A failing domain is read again within the hour, so a one-off bad read does not stop marketing for a day.
  return { status: 'failing', heldElsewhere: false, nextCheckSeconds: NEXT_CHECK_SECONDS.pending };
}

export const MAIL_STREAMS = ['system', 'transactional', 'marketing'] as const;
export type MailStream = (typeof MAIL_STREAMS)[number];

export interface SenderDomainState {
  domain: string;
  status: SenderDomainStatus;
  isDefault?: boolean;
  spfOk: boolean | null;
  dkimOk: boolean | null;
  dmarcPresent: boolean | null;
}

export type FromDecision =
  | { ok: true; address: string; name: string; replyTo: string | null; domain: string | null }
  | { ok: false; code: 'MARKETING_DOMAIN_REQUIRED' };

// A domain may carry marketing mail when it is verified, aligned to the deployment (DKIM, or SPF when MAIL_SPF_INCLUDE names the deployment's
// sending include; without MAIL_SPF_INCLUDE an arbitrary non-+all SPF record does not prove alignment so DKIM is required) and a DMARC record is
// present (email plan 3.12, the bulk sender rules of the large mailbox providers).
export const marketingEligible = (
  d: Pick<SenderDomainState, 'status' | 'spfOk' | 'dkimOk' | 'dmarcPresent'>,
  include: string | null = spfInclude,
): boolean =>
  d.status === 'verified' && d.dmarcPresent === true && (include !== null ? d.spfOk === true || d.dkimOk === true : d.dkimOk === true);

export interface FromRequest {
  stream: MailStream;
  // The org's name, shown as the sender of mail that goes out from the deployment's address.
  orgName: string;
  // The org's own address that replies go to when the mail leaves from the deployment's sender, or null for none.
  orgReplyTo: string | null;
  // The local part to use on the org's own domain (`billing`, `no-reply`); the default is `no-reply`.
  localPart?: string;
  // The deployment's default sender address (SMTP_FROM).
  deploymentFrom: string;
  domains: readonly SenderDomainState[];
}

const LOCAL_PART = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;

// The From of a mail (email plan 3.4). Marketing goes only from a verified, aligned org domain with DMARC, and is refused otherwise. Transactional and
// system mail goes from a verified org domain when the org has one (the first, in name order), else from the deployment's sender with the org's name and
// the org's own address as Reply-To. An unverified or failing domain never appears in From.
export function resolveFrom(request: FromRequest, include: string | null = spfInclude): FromDecision {
  const local = request.localPart && LOCAL_PART.test(request.localPart) && !request.localPart.includes('..') ? request.localPart : 'no-reply';
  const sorted = [...request.domains].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) || a.domain.localeCompare(b.domain));
  if (request.stream === 'marketing') {
    const domain = sorted.find((d) => marketingEligible(d, include));
    if (!domain) return { ok: false, code: 'MARKETING_DOMAIN_REQUIRED' };
    return { ok: true, address: `${local}@${domain.domain}`, name: request.orgName, replyTo: request.orgReplyTo, domain: domain.domain };
  }
  const domain = sorted.find((d) => d.status === 'verified');
  if (domain) return { ok: true, address: `${local}@${domain.domain}`, name: request.orgName, replyTo: request.orgReplyTo, domain: domain.domain };
  return { ok: true, address: request.deploymentFrom, name: request.orgName, replyTo: request.orgReplyTo, domain: null };
}
