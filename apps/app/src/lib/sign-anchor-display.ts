// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic display, URL sanitization, and plain-text receipt helpers
// for ADR-0069 Phase 1c (Slice 95c, #9181): optional Independent Hash Anchor block
// on SignVerifyProofCard (/sign/verify and public /-/sign/verify).

export const SIGN_HASH_ANCHOR_PROVIDER_KINDS = [
  'none',
  'opentimestamps',
  'rfc3161_tsa',
  'evm_json_rpc',
  'custom',
] as const;

export type SignHashAnchorProviderKind = (typeof SIGN_HASH_ANCHOR_PROVIDER_KINDS)[number];

export const SIGN_HASH_ANCHOR_STATUSES = [
  'pending',
  'anchored',
  'failed',
  'skipped',
] as const;

export type SignHashAnchorStatus = (typeof SIGN_HASH_ANCHOR_STATUSES)[number];

export interface SignHashAnchorReceipt {
  readonly providerId: string;
  readonly providerKind: SignHashAnchorProviderKind;
  readonly status: SignHashAnchorStatus;
  readonly txId?: string | null | undefined;
  readonly blockRef?: string | null | undefined;
  readonly merkleRoot?: string | null | undefined;
  readonly anchoredAt?: string | null | undefined;
  readonly explorerUrl?: string | null | undefined;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isPrivateOrLocalIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved
  return false;
}

function isPrivateOrLocalIpv6(host: string): boolean {
  if (!host.startsWith('[') || !host.endsWith(']')) return false;
  const inner = host.slice(1, -1).toLowerCase();
  if (!inner) return true;
  if (inner === '::' || inner === '::1' || inner === '0:0:0:0:0:0:0:0' || inner === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (inner.includes('%')) return true; // Zone ID (link-local)
  if (inner.startsWith('::ffff:')) return true; // IPv4-mapped IPv6
  if (inner.startsWith('fc') || inner.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(inner)) return true; // Link-local fe80::/10
  if (inner.startsWith('ff')) return true; // Multicast ff00::/8
  if (inner.startsWith('2001:db8:')) return true; // Documentation prefix
  return false;
}

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (
    normalized === 'localhost' ||
    normalized === 'ip6-localhost' ||
    normalized === 'ip6-loopback' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.localdomain') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.home.arpa')
  ) {
    return true;
  }
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    return isPrivateOrLocalIpv6(normalized);
  }
  if (IPV4_RE.test(normalized)) {
    return isPrivateOrLocalIpv4(normalized);
  }
  // Reject bare single-label hostnames (e.g. "metadata", "intranet", "db").
  if (!normalized.includes('.')) {
    return true;
  }
  return false;
}

// Validates that an external anchor explorer URL uses strict https:// with a public, non-local host.
// Rejects javascript:, http:, data:, credentials, loopback, link-local, metadata, and private hosts.
export function sanitizeAnchorExplorerUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isLocalHostname(parsed.hostname)) return null;

  return parsed.href;
}

// Formats long hex transaction IDs or Merkle roots into compact head...tail form while keeping
// short strings intact. Always use the full raw value when copying to clipboard.
export function truncateAnchorHex(
  value: string | null | undefined,
  head = 10,
  tail = 8,
): string {
  const clean = (value ?? '').trim();
  if (!clean) return '';
  const safeHead = Math.max(0, Math.floor(head));
  const safeTail = Math.max(0, Math.floor(tail));
  if (safeHead === 0 && safeTail === 0) return clean;
  if (clean.length <= safeHead + safeTail + 3) return clean;
  if (safeTail === 0) return `${clean.slice(0, safeHead)}...`;
  return `${clean.slice(0, safeHead)}...${clean.slice(-safeTail)}`;
}

// Returns true only when the anchor receipt should render visible UI on SignVerifyProofCard.
export function shouldDisplayAnchorReceipt(
  receipt: SignHashAnchorReceipt | null | undefined,
): receipt is SignHashAnchorReceipt {
  if (!receipt) return false;
  if (receipt.providerKind === 'none') return false;
  return receipt.status === 'anchored' || receipt.status === 'pending';
}

// Safely formats an external anchor timestamp without throwing on malformed date strings.
export function formatAnchorTimestampSafe(
  value: string | null | undefined,
  formatter: (iso: string) => string,
): string {
  const clean = (value ?? '').trim();
  if (!clean) return '';
  if (Number.isNaN(Date.parse(clean))) return clean;
  try {
    return formatter(clean);
  } catch {
    return clean;
  }
}

// Formats a calm, Web2-friendly provider label without crypto wallet jargon.
export function formatAnchorProviderLabel(
  receipt: Pick<SignHashAnchorReceipt, 'providerId' | 'providerKind'>,
  locale: 'vi' | 'en',
): string {
  const rawId = receipt.providerId.trim();
  const lowerId = rawId.toLowerCase();

  if (receipt.providerKind === 'opentimestamps' && (!rawId || lowerId === 'opentimestamps')) {
    return 'OpenTimestamps';
  }
  if (receipt.providerKind === 'rfc3161_tsa' && (!rawId || lowerId === 'rfc3161_tsa' || lowerId === 'rfc3161-tsa')) {
    return locale === 'vi' ? 'Dấu thời gian RFC 3161 (TSA)' : 'RFC 3161 Timestamp (TSA)';
  }
  if (receipt.providerKind === 'evm_json_rpc' && (!rawId || lowerId === 'evm_json_rpc' || lowerId === 'evm-json-rpc')) {
    return locale === 'vi' ? 'Sổ cái công khai (EVM)' : 'Public Ledger (EVM)';
  }
  if (rawId && lowerId !== 'none') {
    return rawId;
  }
  return locale === 'vi' ? 'Nhà cung cấp neo độc lập' : 'Independent anchor provider';
}

// Builds clean plain-text lines appended to the 1-click Copy Verification Receipt export
// when an anchor receipt is anchored. Returns an empty array for all other states.
export function buildAnchorProofSummaryLines(
  receipt: SignHashAnchorReceipt | null | undefined,
  locale: 'vi' | 'en',
): string[] {
  if (!receipt || receipt.providerKind === 'none' || receipt.status !== 'anchored') {
    return [];
  }

  const isVi = locale === 'vi';
  const providerLabel = formatAnchorProviderLabel(receipt, locale);
  const lines: string[] = [
    isVi ? 'Neo mã băm độc lập: Đã xác nhận' : 'Independent hash anchor: Anchored',
    isVi ? `Nhà cung cấp neo: ${providerLabel}` : `Anchor provider: ${providerLabel}`,
  ];

  const cleanTxId = receipt.txId?.trim();
  if (cleanTxId) {
    lines.push(isVi ? `Mã tham chiếu neo: ${cleanTxId}` : `Anchor reference ID: ${cleanTxId}`);
  }

  const cleanBlockRef = receipt.blockRef?.trim();
  if (cleanBlockRef) {
    lines.push(isVi ? `Tham chiếu khối: ${cleanBlockRef}` : `Block reference: ${cleanBlockRef}`);
  }

  const cleanMerkleRoot = receipt.merkleRoot?.trim();
  if (cleanMerkleRoot) {
    lines.push(isVi ? `Gốc Merkle: ${cleanMerkleRoot}` : `Merkle root: ${cleanMerkleRoot}`);
  }

  const cleanAnchoredAt = receipt.anchoredAt?.trim();
  if (cleanAnchoredAt) {
    lines.push(isVi ? `Thời điểm neo: ${cleanAnchoredAt}` : `Anchored at: ${cleanAnchoredAt}`);
  }

  const safeExplorerUrl = sanitizeAnchorExplorerUrl(receipt.explorerUrl);
  if (safeExplorerUrl) {
    lines.push(
      isVi ? `Liên kết tra cứu độc lập: ${safeExplorerUrl}` : `Independent verification record: ${safeExplorerUrl}`,
    );
  }

  lines.push(
    isVi
      ? 'Lưu ý pháp lý: Neo mã băm độc lập cung cấp bằng chứng toàn vẹn chống sửa đổi bổ sung, không thay thế chữ ký số CA công cộng hoặc dấu thời gian TSA theo quy định pháp luật Việt Nam.'
      : 'Legal note: Independent hash anchoring provides complementary tamper-evident proof and never replaces licensed public CA digital signatures or statutory TSA timestamps under Vietnam law.',
  );

  return lines;
}
