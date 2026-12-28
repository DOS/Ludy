// SPDX-License-Identifier: AGPL-3.0-only
// Shared zero-dependency URL safety and ad-policy lint helpers for @ludy/agent ads drafters (#13370).
// Kept separate from ads-campaign.ts and ads-campaign-draft.ts to prevent circular module initialization.

export type AutopilotPolicyLintCode = 'policy_prohibited_claim' | 'policy_excessive_caps';

const PRIVATE_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'] as const;

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const lower = bare.toLowerCase();
  // Reject unspecified, loopback, IPv4-mapped (::ffff:), and deprecated IPv4-compatible (::/96, e.g. ::7f00:1).
  if (lower.startsWith('::') || lower === '0:0:0:0:0:0:0:0' || lower === '0:0:0:0:0:0:0:1') return true;
  // Reject NAT64 (64:ff9b::/96), discard (100::/64), Teredo (2001::/32), documentation (2001:db8::/32), 6to4 (2002::/16).
  if (
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('100::') ||
    lower.startsWith('2001::') ||
    lower.startsWith('2001:db8:') ||
    lower.startsWith('2002:')
  ) {
    return true;
  }
  // Reject ULA (fc00::/7), link-local (fe80::/10), and multicast (ff00::/8).
  if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]|ff[0-9a-f]{2}):/i.test(lower)) return true;
  return false;
}

export function isSafePublicHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 2000) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname === '' || parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host === '' || host === 'localhost') return false;
    if (PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
    if (host.startsWith('[') || host.includes(':')) return !isPrivateOrReservedIpv6(host);
    if (!host.includes('.')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return !isPrivateOrReservedIpv4(host);
    return true;
  } catch {
    return false;
  }
}

// Unicode-aware boundaries so Vietnamese diacritics (e.g. "đặc trị dứt điểm", "không bao giờ thua lỗ") and
// trailing "%" (e.g. "lãi suất 100%") match reliably where ASCII \b fails.
const PROHIBITED_CLAIM_PATTERNS: readonly RegExp[] = [
  /(?<![\p{L}\p{N}])(?:chữa\s*khỏi|khỏi\s*bệnh|chữa\s*dứt\s*điểm|trị\s*dứt\s*điểm|đặc\s*trị\s*dứt\s*điểm|chua\s*khoi|khoi\s*benh|chua\s*dut\s*diem|tri\s*dut\s*diem|dac\s*tri\s*dut\s*diem)(?:\s*(?:100%|hoàn\s*toàn|vĩnh\s*viễn|hoan\s*toan|vinh\s*vien))?(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:100%\s*cure|miracle\s*cure|guaranteed\s*cure|cure\s*cancer|cure\s*diabetes)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:cam\s*kết\s*lãi|lãi\s*suất\s*100%|làm\s*giàu\s*nhanh|không\s*bao\s*giờ\s*thua\s*lỗ|thu\s*nhập\s*thụ\s*động\s*đảm\s*bảo|cam\s*ket\s*lai|lai\s*suat\s*100%|lam\s*giau\s*nhanh|khong\s*bao\s*gio\s*thua\s*lo|thu\s*nhap\s*thu\s*dong\s*dam\s*bao)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])(?:guaranteed\s*(?:profit|returns?|roi|income)|get\s*rich\s*quick|zero\s*risk\s*guaranteed|100%\s*roi\s*guaranteed)(?![\p{L}\p{N}])/iu,
];

const SPAM_PUNCTUATION = /(?:!{3,}|\?{3,}|\${3,})/;

function hasExcessiveAllCapsWords(text: string): boolean {
  const words = text
    .split(/\s+/)
    .map((token) => token.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
    .filter((token) => [...token].length >= 2 && /^\p{L}+$/u.test(token));
  if (words.length < 3) return false;
  const allCapsWords = words.filter((w) => w === w.toUpperCase() && w !== w.toLowerCase());
  return allCapsWords.length >= 3 && allCapsWords.length / words.length >= 0.75;
}

export function lintAutopilotCopyPolicy(text: string): AutopilotPolicyLintCode[] {
  const hits: AutopilotPolicyLintCode[] = [];
  if (PROHIBITED_CLAIM_PATTERNS.some((re) => re.test(text))) {
    hits.push('policy_prohibited_claim');
  }
  if (SPAM_PUNCTUATION.test(text) || hasExcessiveAllCapsWords(text)) {
    hits.push('policy_excessive_caps');
  }
  return hits;
}
