// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic DNS verification helper for Ludy Mail Phase 2 hosted custom domains
// (Ludy Mail plan §8, ADR-0071, #13489): verifies MX, SPF, DKIM, and DMARC via resolver lookups only
// (zero HTTP calls) and returns structured statuses, diagnostic codes, and i18n setup guidance keys.
import type { DnsMxRecord, DnsRecordReader } from './dns.ts';
import { normalizeDnsHostname } from './dns.ts';
import {
  ProvisioningError,
  hasWhitespaceOrControl,
  normalizeDkimSelector,
  normalizeHostedDomain,
  normalizeSpfIncludeDomain,
} from './provisioning/types.ts';

export const HOSTED_DNS_RECORD_STATUSES = ['verified', 'missing', 'mismatch'] as const;
export type HostedDnsRecordStatus = (typeof HOSTED_DNS_RECORD_STATUSES)[number];

export const HOSTED_DMARC_POLICIES = ['none', 'quarantine', 'reject'] as const;
export type HostedDmarcPolicy = (typeof HOSTED_DMARC_POLICIES)[number];

export const HOSTED_DNS_DIAGNOSTIC_CODES = [
  'OK',
  'DNS_LOOKUP_FAILED',
  'MX_MISSING',
  'MX_MISMATCH',
  'SPF_MISSING',
  'SPF_MULTIPLE_RECORDS',
  'SPF_PERMISSIVE_ALL',
  'SPF_INCLUDE_MISMATCH',
  'SPF_MECHANISM_MISSING',
  'DKIM_MISSING',
  'DKIM_VERSION_MISMATCH',
  'DKIM_KEY_MISMATCH',
  'DMARC_MISSING',
  'DMARC_MULTIPLE_RECORDS',
  'DMARC_POLICY_INVALID',
  'DMARC_POLICY_MISMATCH',
] as const;
export type HostedDnsDiagnosticCode = (typeof HOSTED_DNS_DIAGNOSTIC_CODES)[number];

export type HostedDnsGuidanceKey =
  | 'mail.dns.mx.verified'
  | 'mail.dns.mx.missing'
  | 'mail.dns.mx.mismatch'
  | 'mail.dns.mx.lookup_failed'
  | 'mail.dns.spf.verified'
  | 'mail.dns.spf.missing'
  | 'mail.dns.spf.multiple'
  | 'mail.dns.spf.permissive'
  | 'mail.dns.spf.mismatch'
  | 'mail.dns.spf.lookup_failed'
  | 'mail.dns.dkim.verified'
  | 'mail.dns.dkim.missing'
  | 'mail.dns.dkim.mismatch'
  | 'mail.dns.dkim.lookup_failed'
  | 'mail.dns.dmarc.verified'
  | 'mail.dns.dmarc.missing'
  | 'mail.dns.dmarc.multiple'
  | 'mail.dns.dmarc.mismatch'
  | 'mail.dns.dmarc.lookup_failed';

export interface HostedDnsExpectedMx {
  exchange: string;
  priority?: number | undefined;
}

export interface HostedDnsExpectedSpf {
  include?: string | undefined;
  mechanisms?: readonly string[] | undefined;
}

export interface HostedDnsExpectedDkim {
  selector: string;
  publicKey: string;
}

export interface HostedDnsExpectedDmarc {
  minPolicy?: HostedDmarcPolicy | undefined;
}

export interface HostedDnsExpectedRecords {
  mx: HostedDnsExpectedMx | readonly HostedDnsExpectedMx[];
  /** When false (default), fails MX verification if extra unrecognized MX records exist alongside expected ones. */
  allowExtraMx?: boolean | undefined;
  spf?: HostedDnsExpectedSpf | undefined;
  dkim: HostedDnsExpectedDkim;
  dmarc?: HostedDnsExpectedDmarc | undefined;
}

export interface HostedDnsRecordCheck {
  recordType: 'MX' | 'TXT';
  recordName: string;
  status: HostedDnsRecordStatus;
  checked: boolean;
  diagnosticCode: HostedDnsDiagnosticCode;
  guidanceKey: HostedDnsGuidanceKey;
}

export interface HostedDnsDmarcCheck extends HostedDnsRecordCheck {
  observedPolicy: HostedDmarcPolicy | null;
}

export interface HostedDnsVerificationResult {
  domain: string;
  allVerified: boolean;
  unavailable: boolean;
  records: {
    mx: HostedDnsRecordCheck;
    spf: HostedDnsRecordCheck;
    dkim: HostedDnsRecordCheck;
    dmarc: HostedDnsDmarcCheck;
  };
}

export interface HostedDnsPublishRecord {
  purpose: 'mx' | 'spf' | 'dkim' | 'dmarc';
  type: 'MX' | 'TXT';
  name: string;
  value: string;
  priority?: number | undefined;
}

const DMARC_POLICY_RANK: Readonly<Record<HostedDmarcPolicy, number>> = {
  none: 0,
  quarantine: 1,
  reject: 2,
};

const SPF_ALL_RE = /^[+?~-]?all$/;
// Per RFC 7208 sections 5.3-5.5, `a` and `mx` accept optional `:<domain-spec>` and/or `/<cidr>`, and `ptr` accepts optional `:<domain-spec>`.
const SPF_ALLOW_MECHANISM_RE =
  /^(?:\+?(?:ip4:.+|ip6:.+|include:.+|a(?:[:/].+)?|mx(?:[:/].+)?|ptr(?::.+)?|exists:.+)|redirect=.+)$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizeExpectedMxList(
  raw: HostedDnsExpectedMx | readonly HostedDnsExpectedMx[],
): Array<{ exchange: string; priority: number | undefined }> {
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected MX records must contain at least one entry');
  }
  return list.map((item) => {
    const normalizedExchange = normalizeHostedDomain(item.exchange);
    if (!normalizedExchange) {
      throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected MX exchange must be a valid public FQDN');
    }
    if (
      item.priority !== undefined &&
      (!Number.isInteger(item.priority) || item.priority < 0 || item.priority > 65535)
    ) {
      throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected MX priority must be an integer between 0 and 65535');
    }
    return { exchange: normalizedExchange, priority: item.priority };
  });
}

function normalizeBase64Key(raw: string): string | null {
  const stripped = raw.replace(/\s+/g, '');
  if (stripped.length === 0 || stripped.length > 4096 || stripped.length % 4 !== 0) return null;
  return BASE64_RE.test(stripped) ? stripped : null;
}

function normalizeSpfMechanism(raw: string): string | null {
  if (hasWhitespaceOrControl(raw) || raw.length === 0 || raw.length > 255) return null;
  const lower = raw.toLowerCase();
  return lower.startsWith('+') ? lower.slice(1) : lower;
}

function parseSemicolonTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const segment of record.split(';')) {
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    if (key.length === 0 || tags.has(key)) continue;
    const value = segment.slice(eq + 1).replace(/\s+/g, '');
    tags.set(key, value);
  }
  return tags;
}

function verifyMxAnswer(
  domain: string,
  expected: readonly { exchange: string; priority: number | undefined }[],
  answer: { ok: true; records: readonly DnsMxRecord[] } | { ok: false },
  allowExtraMx: boolean,
): HostedDnsRecordCheck {
  if (!answer.ok) {
    return {
      recordType: 'MX',
      recordName: domain,
      status: 'missing',
      checked: false,
      diagnosticCode: 'DNS_LOOKUP_FAILED',
      guidanceKey: 'mail.dns.mx.lookup_failed',
    };
  }
  if (answer.records.length === 0) {
    return {
      recordType: 'MX',
      recordName: domain,
      status: 'missing',
      checked: true,
      diagnosticCode: 'MX_MISSING',
      guidanceKey: 'mail.dns.mx.missing',
    };
  }
  const normalizedObserved = answer.records.map((record) => ({
    priority: record.priority,
    exchange: normalizeDnsHostname(record.exchange),
  }));
  const allExpectedPresent = expected.every((exp) =>
    normalizedObserved.some(
      (obs) => obs.exchange === exp.exchange && (exp.priority === undefined || obs.priority === exp.priority),
    ),
  );
  const noUnexpectedObserved =
    allowExtraMx ||
    normalizedObserved.every((obs) =>
      expected.some(
        (exp) => obs.exchange === exp.exchange && (exp.priority === undefined || obs.priority === exp.priority),
      ),
    );
  if (allExpectedPresent && noUnexpectedObserved) {
    return {
      recordType: 'MX',
      recordName: domain,
      status: 'verified',
      checked: true,
      diagnosticCode: 'OK',
      guidanceKey: 'mail.dns.mx.verified',
    };
  }
  return {
    recordType: 'MX',
    recordName: domain,
    status: 'mismatch',
    checked: true,
    diagnosticCode: 'MX_MISMATCH',
    guidanceKey: 'mail.dns.mx.mismatch',
  };
}

function verifySpfAnswer(
  domain: string,
  expectedInclude: string | null,
  expectedMechanisms: readonly string[],
  answer: { ok: true; values: readonly string[] } | { ok: false },
): HostedDnsRecordCheck {
  if (!answer.ok) {
    return {
      recordType: 'TXT',
      recordName: domain,
      status: 'missing',
      checked: false,
      diagnosticCode: 'DNS_LOOKUP_FAILED',
      guidanceKey: 'mail.dns.spf.lookup_failed',
    };
  }
  const spfRecords = answer.values.filter((value) => /^v=spf1(?:\s|$)/i.test(value.trim()));
  if (spfRecords.length === 0) {
    return {
      recordType: 'TXT',
      recordName: domain,
      status: 'missing',
      checked: true,
      diagnosticCode: 'SPF_MISSING',
      guidanceKey: 'mail.dns.spf.missing',
    };
  }
  if (spfRecords.length > 1) {
    return {
      recordType: 'TXT',
      recordName: domain,
      status: 'mismatch',
      checked: true,
      diagnosticCode: 'SPF_MULTIPLE_RECORDS',
      guidanceKey: 'mail.dns.spf.multiple',
    };
  }
  const tokens = spfRecords[0]!.trim().toLowerCase().split(/\s+/).slice(1);
  if (tokens.some((token) => token === 'all' || token === '+all')) {
    return {
      recordType: 'TXT',
      recordName: domain,
      status: 'mismatch',
      checked: true,
      diagnosticCode: 'SPF_PERMISSIVE_ALL',
      guidanceKey: 'mail.dns.spf.permissive',
    };
  }
  const allIndex = tokens.findIndex((token) => SPF_ALL_RE.test(token));
  // Per RFC 7208 section 6.1, `redirect=` is ignored whenever any `all` mechanism is present in the SPF record.
  const rawActiveTokens = allIndex >= 0 ? tokens.slice(0, allIndex) : tokens;
  const activeTokens =
    allIndex >= 0 ? rawActiveTokens.filter((token) => !token.startsWith('redirect=')) : rawActiveTokens;

  if (expectedInclude !== null) {
    let matchedInclude = false;
    for (const token of activeTokens) {
      const normalizedToken = token.startsWith('+') ? token.slice(1) : token;
      if (normalizedToken.startsWith('include:')) {
        const target = normalizeDnsHostname(normalizedToken.slice('include:'.length));
        if (target === expectedInclude) {
          matchedInclude = true;
          break;
        }
      }
      if (
        (token.startsWith('-include:') || token.startsWith('~include:') || token.startsWith('?include:')) &&
        normalizeDnsHostname(token.slice(9)) === expectedInclude
      ) {
        matchedInclude = false;
        break;
      }
    }
    if (!matchedInclude) {
      return {
        recordType: 'TXT',
        recordName: domain,
        status: 'mismatch',
        checked: true,
        diagnosticCode: 'SPF_INCLUDE_MISMATCH',
        guidanceKey: 'mail.dns.spf.mismatch',
      };
    }
  }

  if (expectedMechanisms.length > 0) {
    for (const expectedMech of expectedMechanisms) {
      let matched = false;
      for (const token of activeTokens) {
        if (token === expectedMech || token === `+${expectedMech}`) {
          matched = true;
          break;
        }
        if (token === `-${expectedMech}` || token === `~${expectedMech}` || token === `?${expectedMech}`) {
          matched = false;
          break;
        }
      }
      if (!matched) {
        return {
          recordType: 'TXT',
          recordName: domain,
          status: 'mismatch',
          checked: true,
          diagnosticCode: 'SPF_MECHANISM_MISSING',
          guidanceKey: 'mail.dns.spf.mismatch',
        };
      }
    }
  } else if (expectedInclude === null) {
    if (!activeTokens.some((token) => SPF_ALLOW_MECHANISM_RE.test(token))) {
      return {
        recordType: 'TXT',
        recordName: domain,
        status: 'mismatch',
        checked: true,
        diagnosticCode: 'SPF_MECHANISM_MISSING',
        guidanceKey: 'mail.dns.spf.mismatch',
      };
    }
  }

  return {
    recordType: 'TXT',
    recordName: domain,
    status: 'verified',
    checked: true,
    diagnosticCode: 'OK',
    guidanceKey: 'mail.dns.spf.verified',
  };
}

function verifyDkimAnswer(
  recordName: string,
  expectedPublicKey: string,
  answer: { ok: true; values: readonly string[] } | { ok: false },
): HostedDnsRecordCheck {
  if (!answer.ok) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'missing',
      checked: false,
      diagnosticCode: 'DNS_LOOKUP_FAILED',
      guidanceKey: 'mail.dns.dkim.lookup_failed',
    };
  }
  if (answer.values.length === 0) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'missing',
      checked: true,
      diagnosticCode: 'DKIM_MISSING',
      guidanceKey: 'mail.dns.dkim.missing',
    };
  }

  let sawVersionMismatch = false;
  for (const value of answer.values) {
    const tags = parseSemicolonTags(value);
    const version = tags.get('v');
    if (version !== undefined && version.toUpperCase() !== 'DKIM1') {
      sawVersionMismatch = true;
      continue;
    }
    const keyType = tags.get('k');
    if (keyType !== undefined && keyType.toLowerCase() !== 'rsa' && keyType.toLowerCase() !== 'ed25519') {
      continue;
    }
    if (tags.get('p') === expectedPublicKey) {
      return {
        recordType: 'TXT',
        recordName,
        status: 'verified',
        checked: true,
        diagnosticCode: 'OK',
        guidanceKey: 'mail.dns.dkim.verified',
      };
    }
  }

  return {
    recordType: 'TXT',
    recordName,
    status: 'mismatch',
    checked: true,
    diagnosticCode: sawVersionMismatch ? 'DKIM_VERSION_MISMATCH' : 'DKIM_KEY_MISMATCH',
    guidanceKey: 'mail.dns.dkim.mismatch',
  };
}

function verifyDmarcAnswer(
  recordName: string,
  minPolicy: HostedDmarcPolicy,
  answer: { ok: true; values: readonly string[] } | { ok: false },
): HostedDnsDmarcCheck {
  if (!answer.ok) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'missing',
      checked: false,
      diagnosticCode: 'DNS_LOOKUP_FAILED',
      guidanceKey: 'mail.dns.dmarc.lookup_failed',
      observedPolicy: null,
    };
  }
  const dmarcRecords = answer.values.filter((value) => /^v=dmarc1\s*(?:;|$)/i.test(value.trim()));
  if (dmarcRecords.length === 0) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'missing',
      checked: true,
      diagnosticCode: 'DMARC_MISSING',
      guidanceKey: 'mail.dns.dmarc.missing',
      observedPolicy: null,
    };
  }
  if (dmarcRecords.length > 1) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'mismatch',
      checked: true,
      diagnosticCode: 'DMARC_MULTIPLE_RECORDS',
      guidanceKey: 'mail.dns.dmarc.multiple',
      observedPolicy: null,
    };
  }
  const policyRaw = parseSemicolonTags(dmarcRecords[0]!).get('p')?.toLowerCase();
  if (policyRaw !== 'none' && policyRaw !== 'quarantine' && policyRaw !== 'reject') {
    return {
      recordType: 'TXT',
      recordName,
      status: 'mismatch',
      checked: true,
      diagnosticCode: 'DMARC_POLICY_INVALID',
      guidanceKey: 'mail.dns.dmarc.mismatch',
      observedPolicy: null,
    };
  }
  if (DMARC_POLICY_RANK[policyRaw] < DMARC_POLICY_RANK[minPolicy]) {
    return {
      recordType: 'TXT',
      recordName,
      status: 'mismatch',
      checked: true,
      diagnosticCode: 'DMARC_POLICY_MISMATCH',
      guidanceKey: 'mail.dns.dmarc.mismatch',
      observedPolicy: policyRaw,
    };
  }
  return {
    recordType: 'TXT',
    recordName,
    status: 'verified',
    checked: true,
    diagnosticCode: 'OK',
    guidanceKey: 'mail.dns.dmarc.verified',
    observedPolicy: policyRaw,
  };
}

/**
 * Builds the expected DNS records (MX, SPF, DKIM, DMARC) an org must publish for a hosted custom domain.
 * Validates all inputs strictly so no unvalidated or malformed values reach DNS instructions.
 */
export function buildExpectedHostedDnsRecords(
  rawDomain: string,
  expected: HostedDnsExpectedRecords,
): HostedDnsPublishRecord[] {
  const domain = normalizeHostedDomain(rawDomain);
  if (!domain) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Domain must be a valid public FQDN');
  }
  const mxList = normalizeExpectedMxList(expected.mx);
  const selector = normalizeDkimSelector(expected.dkim.selector);
  if (!selector) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM selector must be a valid DNS label');
  }
  const dkimRecordName = `${selector}._domainkey.${domain}`;
  if (dkimRecordName.length > 253) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM record name exceeds DNS length limit');
  }
  const publicKey = normalizeBase64Key(expected.dkim.publicKey);
  if (!publicKey) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM public key must be valid base64');
  }
  let spfInclude: string | null = null;
  if (expected.spf?.include !== undefined) {
    spfInclude = normalizeSpfIncludeDomain(expected.spf.include);
    if (!spfInclude) {
      throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected SPF include must be a valid public DNS name');
    }
  }
  const minPolicy = expected.dmarc?.minPolicy ?? 'none';
  if (!(minPolicy in DMARC_POLICY_RANK)) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected DMARC policy must be none, quarantine, or reject');
  }

  const records: HostedDnsPublishRecord[] = mxList.map((mx) => ({
    purpose: 'mx',
    type: 'MX',
    name: domain,
    value: mx.exchange,
    priority: mx.priority ?? 10,
  }));

  const spfParts = ['v=spf1'];
  if (spfInclude) spfParts.push(`include:${spfInclude}`);
  let hasRedirect = false;
  if (expected.spf?.mechanisms) {
    for (const mech of expected.spf.mechanisms) {
      const normalized = normalizeSpfMechanism(mech);
      if (!normalized) {
        throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected SPF mechanism contains invalid characters');
      }
      if (normalized.startsWith('redirect=')) hasRedirect = true;
      spfParts.push(normalized);
    }
  }
  if (spfParts.length === 1) spfParts.push('mx');
  // Per RFC 7208 section 6.1, omit `~all` when `redirect=` is present because `all` disables redirect.
  if (!hasRedirect) spfParts.push('~all');

  records.push(
    {
      purpose: 'spf',
      type: 'TXT',
      name: domain,
      value: spfParts.join(' '),
    },
    {
      purpose: 'dkim',
      type: 'TXT',
      name: dkimRecordName,
      value: `v=DKIM1; k=rsa; p=${publicKey}`,
    },
    {
      purpose: 'dmarc',
      type: 'TXT',
      name: `_dmarc.${domain}`,
      value: `v=DMARC1; p=${minPolicy}; rua=mailto:dmarc@${domain}`,
    },
  );
  return records;
}

/**
 * Pure deterministic hosted-mail DNS verifier: validates domain and expected targets up front (zero DNS
 * lookups on invalid inputs), performs MX and TXT lookups through the injected resolver (zero HTTP calls),
 * and returns structured per-record statuses, diagnostic codes, and i18n setup guidance keys.
 */
export async function verifyHostedMailDnsRecords(
  rawDomain: string,
  expected: HostedDnsExpectedRecords,
  resolver: DnsRecordReader,
): Promise<HostedDnsVerificationResult> {
  const domain = normalizeHostedDomain(rawDomain);
  if (!domain) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Domain must be a valid public FQDN');
  }
  const expectedMx = normalizeExpectedMxList(expected.mx);
  const selector = normalizeDkimSelector(expected.dkim.selector);
  if (!selector) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM selector must be a valid DNS label');
  }
  const expectedPublicKey = normalizeBase64Key(expected.dkim.publicKey);
  if (!expectedPublicKey) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM public key must be valid base64');
  }
  let expectedSpfInclude: string | null = null;
  if (expected.spf?.include !== undefined) {
    expectedSpfInclude = normalizeSpfIncludeDomain(expected.spf.include);
    if (!expectedSpfInclude) {
      throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected SPF include must be a valid public DNS name');
    }
  }
  const expectedSpfMechanisms: string[] = [];
  if (expected.spf?.mechanisms) {
    for (const mech of expected.spf.mechanisms) {
      const normalized = normalizeSpfMechanism(mech);
      if (!normalized) {
        throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected SPF mechanism contains invalid characters');
      }
      expectedSpfMechanisms.push(normalized);
    }
  }
  const minDmarcPolicy = expected.dmarc?.minPolicy ?? 'none';
  if (!(minDmarcPolicy in DMARC_POLICY_RANK)) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'Expected DMARC policy must be none, quarantine, or reject');
  }

  const dkimName = `${selector}._domainkey.${domain}`;
  if (dkimName.length > 253) {
    throw new ProvisioningError('BAD_REQUEST', 'sandbox', 'DKIM record name exceeds DNS length limit');
  }
  const dmarcName = `_dmarc.${domain}`;

  const [mxAnswer, spfAnswer, dkimAnswer, dmarcAnswer] = await Promise.all([
    resolver.readMx(domain),
    resolver.readTxt(domain),
    resolver.readTxt(dkimName),
    resolver.readTxt(dmarcName),
  ]);

  const mx = verifyMxAnswer(domain, expectedMx, mxAnswer, expected.allowExtraMx ?? false);
  const spf = verifySpfAnswer(domain, expectedSpfInclude, expectedSpfMechanisms, spfAnswer);
  const dkim = verifyDkimAnswer(dkimName, expectedPublicKey, dkimAnswer);
  const dmarc = verifyDmarcAnswer(dmarcName, minDmarcPolicy, dmarcAnswer);

  const unavailable = !mx.checked || !spf.checked || !dkim.checked || !dmarc.checked;
  const allVerified =
    mx.status === 'verified' &&
    spf.status === 'verified' &&
    dkim.status === 'verified' &&
    dmarc.status === 'verified';

  return {
    domain,
    allVerified,
    unavailable,
    records: { mx, spf, dkim, dmarc },
  };
}
