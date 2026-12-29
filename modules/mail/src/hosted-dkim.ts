// SPDX-License-Identifier: AGPL-3.0-only
// Pure DKIM keypair generation, domain normalization, expected DNS record builder, and DNS verification
// state machine for Ludy Mail Phase 2 hosted custom domains (#13551, Refs #13355, ADR-0071).
import { generateKeyPair } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';
import type {
  MailHostedDmarcPolicy,
  MailHostedDnsRecordStatus,
  MailHostedDnsRecordView,
  MailHostedDomainStatus,
} from '@ludy/kernel-contract';

const generateKeyPairAsync = promisify(generateKeyPair);

export const MAX_HOSTED_DOMAINS_PER_ORG = 20;
export const HOSTED_RECHECK_MIN_SECONDS = 60;
export const HOSTED_NEXT_CHECK_SECONDS = {
  pending: 3600,
  settled: 86_400,
  unavailable: 900,
} as const;
export const HOSTED_DNS_UNAVAILABLE_LIMIT_SECONDS = 86_400;
export const HOSTED_FAILING_HOLD_LIMIT_SECONDS = 7 * 86_400;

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

const ASCII_FQDN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ASCII_SPF_TARGET_RE = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const LOCAL_PART_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;

function hasWhitespaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function normalizeHostedMailDomain(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  if (raw.includes('*') || raw.includes('..') || /[/@:?#\\[\]%]/.test(raw)) return null;
  const trimmed = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (trimmed.length === 0 || trimmed.length > 253 || trimmed.startsWith('.')) return null;
  const ascii = domainToASCII(trimmed.toLowerCase());
  if (!ascii || ascii.length > 253 || !ASCII_FQDN_RE.test(ascii)) return null;
  const tld = ascii.slice(ascii.lastIndexOf('.') + 1);
  if (RESERVED_TLDS.has(tld)) return null;
  return ascii;
}

export function normalizeHostedSpfInclude(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 255) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  if (raw.includes('*') || raw.includes('..') || /[/@:?#\\[\]%]/.test(raw)) return null;
  const trimmed = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (trimmed.length === 0 || trimmed.length > 253 || trimmed.startsWith('.')) return null;
  const labels = trimmed.toLowerCase().split('.');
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
  if (ascii.length > 253 || !ASCII_SPF_TARGET_RE.test(ascii)) return null;
  const tld = asciiLabels[asciiLabels.length - 1]!;
  if (RESERVED_TLDS.has(tld)) return null;
  return ascii;
}

export function normalizeHostedEmailAddress(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length < 5 || raw.length > 254) return null;
  if (hasWhitespaceOrControl(raw)) return null;
  const at = raw.indexOf('@');
  if (at <= 0 || at !== raw.lastIndexOf('@') || at >= raw.length - 1) return null;
  const local = raw.slice(0, at).toLowerCase();
  if (local.length === 0 || local.length > 64 || local.includes('..') || !LOCAL_PART_RE.test(local)) return null;
  const domain = normalizeHostedMailDomain(raw.slice(at + 1));
  if (!domain) return null;
  const address = `${local}@${domain}`;
  return address.length <= 254 ? address : null;
}

export function defaultMxTargetForDomain(domain: string, configuredMxTarget?: string | null): string {
  if (configuredMxTarget) {
    const normalized = normalizeHostedMailDomain(configuredMxTarget);
    if (normalized) return normalized;
  }
  return `mx.${domain}`;
}

export interface HostedDkimMaterial {
  dkimSelector: string;
  dkimPublicKey: string;
  privateKeyPem: string;
}

export const hostedDkimSelectorFor = (now: Date): string =>
  `ludy${now.toISOString().slice(0, 7).replace('-', '')}`;

export async function generateHostedDkimMaterial(now: Date = new Date()): Promise<HostedDkimMaterial> {
  const { publicKey, privateKey } = await generateKeyPairAsync('rsa', { modulusLength: 2048 });
  return {
    dkimSelector: hostedDkimSelectorFor(now),
    dkimPublicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export interface HostedDomainRecordFacts {
  domain: string;
  dkimSelector: string;
  dkimPublicKey: string;
  mxTarget: string;
  spfInclude: string | null;
  checkedAt: string | null;
  mxVerified: boolean;
  spfVerified: boolean;
  dkimVerified: boolean;
  dmarcVerified: boolean;
  mxVerifiedAt: string | null;
  spfVerifiedAt: string | null;
  dkimVerifiedAt: string | null;
  dmarcVerifiedAt: string | null;
  mxDiagnostic: string | null;
  spfDiagnostic: string | null;
  dkimDiagnostic: string | null;
  dmarcDiagnostic: string | null;
}

function recordStatusFrom(checkedAt: string | null, verified: boolean, diagnostic: string | null): MailHostedDnsRecordStatus {
  if (verified) return 'verified';
  if (checkedAt === null && diagnostic === null) return 'unchecked';
  if (diagnostic && (diagnostic.endsWith('_MISSING') || diagnostic === 'DNS_LOOKUP_FAILED')) return 'missing';
  return 'mismatch';
}

function guidanceKeyFor(purpose: 'mx' | 'spf' | 'dkim' | 'dmarc', verified: boolean, diagnostic: string | null): string | null {
  if (verified) return `mail.dns.${purpose}.verified`;
  if (!diagnostic) return null;
  if (diagnostic === 'DNS_LOOKUP_FAILED') return `mail.dns.${purpose}.lookup_failed`;
  if (diagnostic === `${purpose.toUpperCase()}_MISSING`) return `mail.dns.${purpose}.missing`;
  if (diagnostic === 'SPF_MULTIPLE_RECORDS') return 'mail.dns.spf.multiple';
  if (diagnostic === 'SPF_PERMISSIVE_ALL') return 'mail.dns.spf.permissive';
  if (diagnostic === 'DMARC_MULTIPLE_RECORDS') return 'mail.dns.dmarc.multiple';
  return `mail.dns.${purpose}.mismatch`;
}

export function buildHostedDomainRecordViews(facts: HostedDomainRecordFacts): MailHostedDnsRecordView[] {
  const spfValue = facts.spfInclude ? `v=spf1 include:${facts.spfInclude} ~all` : 'v=spf1 mx ~all';
  return [
    {
      purpose: 'mx',
      type: 'MX',
      name: facts.domain,
      value: facts.mxTarget,
      priority: 10,
      status: recordStatusFrom(facts.checkedAt, facts.mxVerified, facts.mxDiagnostic),
      verified: facts.mxVerified,
      verifiedAt: facts.mxVerifiedAt,
      diagnosticCode: facts.mxDiagnostic,
      guidanceKey: guidanceKeyFor('mx', facts.mxVerified, facts.mxDiagnostic),
    },
    {
      purpose: 'spf',
      type: 'TXT',
      name: facts.domain,
      value: spfValue,
      priority: null,
      status: recordStatusFrom(facts.checkedAt, facts.spfVerified, facts.spfDiagnostic),
      verified: facts.spfVerified,
      verifiedAt: facts.spfVerifiedAt,
      diagnosticCode: facts.spfDiagnostic,
      guidanceKey: guidanceKeyFor('spf', facts.spfVerified, facts.spfDiagnostic),
    },
    {
      purpose: 'dkim',
      type: 'TXT',
      name: `${facts.dkimSelector}._domainkey.${facts.domain}`,
      value: `v=DKIM1; k=rsa; p=${facts.dkimPublicKey}`,
      priority: null,
      status: recordStatusFrom(facts.checkedAt, facts.dkimVerified, facts.dkimDiagnostic),
      verified: facts.dkimVerified,
      verifiedAt: facts.dkimVerifiedAt,
      diagnosticCode: facts.dkimDiagnostic,
      guidanceKey: guidanceKeyFor('dkim', facts.dkimVerified, facts.dkimDiagnostic),
    },
    {
      purpose: 'dmarc',
      type: 'TXT',
      name: `_dmarc.${facts.domain}`,
      value: `v=DMARC1; p=none; rua=mailto:dmarc@${facts.domain}`,
      priority: null,
      status: recordStatusFrom(facts.checkedAt, facts.dmarcVerified, facts.dmarcDiagnostic),
      verified: facts.dmarcVerified,
      verifiedAt: facts.dmarcVerifiedAt,
      diagnosticCode: facts.dmarcDiagnostic,
      guidanceKey: guidanceKeyFor('dmarc', facts.dmarcVerified, facts.dmarcDiagnostic),
    },
  ];
}

export interface HostedDomainCheckEval {
  mxVerified: boolean;
  spfVerified: boolean;
  dkimVerified: boolean;
  dmarcVerified: boolean;
  dmarcPolicy?: MailHostedDmarcPolicy | null | undefined;
  unavailable: boolean;
}

export interface HostedDomainStatusStep {
  status: MailHostedDomainStatus;
  heldElsewhere: boolean;
  nextCheckSeconds: number;
}

export interface HostedDomainStatusTiming {
  nowMs: number;
  unavailableSinceMs: number | null;
  failingSinceMs: number | null;
  ownershipLostSinceMs?: number | null | undefined;
  ownershipLostConclusively?: boolean | undefined;
}

export function provesHostedDomain(evalResult: Pick<HostedDomainCheckEval, 'mxVerified' | 'spfVerified' | 'dkimVerified' | 'dmarcVerified'>): boolean {
  return evalResult.mxVerified && evalResult.spfVerified && evalResult.dkimVerified && evalResult.dmarcVerified;
}

export function nextHostedDomainStatus(
  previous: MailHostedDomainStatus,
  evaluation: HostedDomainCheckEval,
  heldByAnotherOrg: boolean,
  timing?: HostedDomainStatusTiming,
): HostedDomainStatusStep {
  if (evaluation.unavailable) {
    // Never release a failing domain claim on a transient/prolonged DNS resolver outage;
    // only a conclusive ownership failure (both MX and DKIM failing for 7 days) may expire the hold (#13566).
    const unavailableElapsedMs =
      timing && timing.unavailableSinceMs !== null ? Math.max(0, timing.nowMs - timing.unavailableSinceMs) : 0;
    if (previous === 'verified' && unavailableElapsedMs >= HOSTED_DNS_UNAVAILABLE_LIMIT_SECONDS * 1000) {
      return { status: 'failing', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
    }
    if (previous === 'pending' && unavailableElapsedMs >= HOSTED_DNS_UNAVAILABLE_LIMIT_SECONDS * 1000) {
      return { status: 'pending', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
    }
    return { status: previous, heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.unavailable };
  }
  if (provesHostedDomain(evaluation)) {
    if (heldByAnotherOrg && previous === 'pending') {
      return { status: 'pending', heldElsewhere: true, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
    }
    return { status: 'verified', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.settled };
  }
  if (previous === 'pending') {
    return { status: 'pending', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
  }
  // Only expire the 7-day hold into 'pending' when domain ownership is conclusively lost
  // (both MX and DKIM failing for >= 7 days from ownershipLostSinceMs), never for SPF/DMARC-only hygiene issues
  // or time spent in resolver outage (#13566).
  const ownershipLost =
    timing?.ownershipLostConclusively !== undefined
      ? timing.ownershipLostConclusively
      : !evaluation.mxVerified && !evaluation.dkimVerified;
  const ownershipElapsedMs =
    timing && timing.ownershipLostSinceMs !== undefined && timing.ownershipLostSinceMs !== null
      ? Math.max(0, timing.nowMs - timing.ownershipLostSinceMs)
      : 0;
  if (previous === 'failing' && ownershipLost && ownershipElapsedMs >= HOSTED_FAILING_HOLD_LIMIT_SECONDS * 1000) {
    return { status: 'pending', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
  }
  return { status: 'failing', heldElsewhere: false, nextCheckSeconds: HOSTED_NEXT_CHECK_SECONDS.pending };
}

export function archiveFolderNameForAddress(sourceAddress: string): string {
  const at = sourceAddress.indexOf('@');
  const local = at > 0 ? sourceAddress.slice(0, at) : sourceAddress;
  return `Archive/${local}`;
}
