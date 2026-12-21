// SPDX-License-Identifier: AGPL-3.0-only
// Open, vendor-neutral HashAnchorProvider port, domain-separated SHA-256 Merkle engine,
// SSRF-hardened URL validators, and open-standard adapters for @ludy/sign (ADR-0069 Phase 1a).
// Zero DOS Chain URLs, keys, SDKs, or proprietary dependencies live in this open-source module.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { defaultPinnedCaFetch, isSafePublicFqdn } from './http.ts';

export const HASH_ANCHOR_KINDS = [
  'none',
  'opentimestamps',
  'rfc3161_tsa',
  'evm_json_rpc',
  'custom',
] as const;
export type HashAnchorKind = (typeof HASH_ANCHOR_KINDS)[number];

export function isHashAnchorKind(value: string): value is HashAnchorKind {
  return (HASH_ANCHOR_KINDS as readonly string[]).includes(value);
}

export interface MerkleProofStep {
  readonly position: 'left' | 'right';
  readonly siblingSha256: string;
}

export interface MerkleTree {
  readonly root: string;
  readonly leaves: readonly string[];
  getProof(index: number): MerkleProofStep[];
}

export interface HashAnchorProof {
  readonly txId: string | null;
  readonly blockRef: string | null;
  readonly merkleRoot: string;
  readonly merkleProof: readonly MerkleProofStep[];
  readonly anchoredAt: string;
  readonly explorerUrlTemplate: string | null;
}

export interface HashAnchorBatchResult {
  readonly providerId: string;
  readonly status: 'anchored' | 'disabled';
  readonly txId: string | null;
  readonly blockRef: string | null;
  readonly merkleRoot: string;
  readonly anchoredAt: string | null;
  readonly explorerUrlTemplate: string | null;
}

export interface HashAnchorVerifyResult {
  readonly valid: boolean;
  readonly merkleProofValid: boolean;
  readonly onChainChecked: boolean;
  readonly reason?: string;
}

export interface HashAnchorCallOptions {
  readonly signal?: AbortSignal;
  readonly idempotencyKey?: string;
}

export interface HashAnchorProvider {
  readonly id: string;
  readonly kind: HashAnchorKind;
  anchorBatch(merkleRoot: string, opts?: HashAnchorCallOptions): Promise<HashAnchorBatchResult>;
  verifyAnchor(
    digest: string,
    proof: HashAnchorProof,
    opts?: HashAnchorCallOptions,
  ): Promise<HashAnchorVerifyResult>;
}

export const HASH_ANCHOR_ERROR_KINDS = [
  'invalid_input',
  'unsafe_url',
  'timeout',
  'unreachable',
  'invalid_response',
  'unavailable',
] as const;
export type HashAnchorErrorKind = (typeof HASH_ANCHOR_ERROR_KINDS)[number];

// Anchor errors carry only typed failure categories and sanitized static context, never secrets or raw bodies.
export class HashAnchorError extends Error {
  readonly kind: HashAnchorErrorKind;

  constructor(kind: HashAnchorErrorKind, detail?: string) {
    super(detail ? `Hash anchor error (${kind}): ${detail}` : `Hash anchor error: ${kind}`);
    this.name = 'HashAnchorError';
    this.kind = kind;
  }
}

const STRICT_SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const MERKLE_LEAF_PREFIX = Buffer.from([0x00]);
const MERKLE_NODE_PREFIX = Buffer.from([0x01]);
const MAX_MERKLE_PROOF_DEPTH = 64;
const DEFAULT_HTTP_ANCHOR_TIMEOUT_MS = 10_000;
const MIN_HTTP_ANCHOR_TIMEOUT_MS = 100;
const MAX_HTTP_ANCHOR_TIMEOUT_MS = 60_000;
const MAX_ANCHOR_RESPONSE_BYTES = 64 * 1024;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && STRICT_SHA256_LOWER_HEX_RE.test(value);
}

function assertSha256Hex(value: unknown, fieldName: string): string {
  if (!isSha256Hex(value)) {
    throw new HashAnchorError('invalid_input', `${fieldName} must be a 64-character lowercase hex SHA-256 digest`);
  }
  return value;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeProviderId(raw: string | undefined, fallback: string): string {
  const candidate = (raw ?? fallback).trim();
  if (candidate.length === 0 || candidate.length > 64 || hasControlChars(candidate) || /\s/.test(candidate)) {
    throw new HashAnchorError('invalid_input', 'provider id must be 1..64 non-whitespace printable characters');
  }
  return candidate;
}

function normalizeOptionalRef(raw: unknown, fieldName: string, required: true): string;
function normalizeOptionalRef(raw: unknown, fieldName: string, required: false): string | null;
function normalizeOptionalRef(raw: unknown, fieldName: string, required: boolean): string | null {
  if (raw === undefined || raw === null) {
    if (required) {
      throw new HashAnchorError('invalid_response', `${fieldName} is required`);
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new HashAnchorError('invalid_response', `${fieldName} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || hasControlChars(trimmed)) {
    throw new HashAnchorError('invalid_response', `${fieldName} must be 1..256 printable characters`);
  }
  return trimmed;
}

// Domain-separated Merkle leaf hash: SHA-256(0x00 || raw32Bytes).
export function hashMerkleLeaf(digestHex: string): string {
  const valid = assertSha256Hex(digestHex, 'digestHex');
  return createHash('sha256')
    .update(MERKLE_LEAF_PREFIX)
    .update(Buffer.from(valid, 'hex'))
    .digest('hex');
}

// Domain-separated Merkle internal node hash: SHA-256(0x01 || left32Bytes || right32Bytes).
export function hashMerkleNode(leftHex: string, rightHex: string): string {
  const left = assertSha256Hex(leftHex, 'leftHex');
  const right = assertSha256Hex(rightHex, 'rightHex');
  return createHash('sha256')
    .update(MERKLE_NODE_PREFIX)
    .update(Buffer.from(left, 'hex'))
    .update(Buffer.from(right, 'hex'))
    .digest('hex');
}

// Generates a random 32-byte lowercase hex blinding digest for single-envelope batch privacy (ADR-0069 section 4.3).
export function createBlindingDigest(): string {
  return randomBytes(32).toString('hex');
}

// Builds a domain-separated SHA-256 Merkle tree from strict 64-char lowercase hex digests.
// Duplicates an odd trailing node cleanly at each level.
export function buildMerkleTree(digests: readonly string[]): MerkleTree {
  if (!Array.isArray(digests) || digests.length === 0) {
    throw new HashAnchorError('invalid_input', 'digests must be a non-empty array');
  }
  const leaves: string[] = [];
  for (let i = 0; i < digests.length; i += 1) {
    leaves.push(hashMerkleLeaf(assertSha256Hex(digests[i], `digests[${i}]`)));
  }

  const levels: string[][] = [leaves];
  let currentLevel = leaves;
  while (currentLevel.length > 1) {
    const nextLevel: string[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      const left = currentLevel[i]!;
      const right = currentLevel[i + 1] ?? left;
      nextLevel.push(hashMerkleNode(left, right));
    }
    levels.push(nextLevel);
    currentLevel = nextLevel;
  }

  const root = currentLevel[0]!;

  return {
    root,
    leaves: [...leaves],
    getProof(index: number): MerkleProofStep[] {
      if (!Number.isInteger(index) || index < 0 || index >= leaves.length) {
        throw new HashAnchorError('invalid_input', 'leaf index out of range');
      }
      const steps: MerkleProofStep[] = [];
      let cursor = index;
      for (let levelIdx = 0; levelIdx < levels.length - 1; levelIdx += 1) {
        const level = levels[levelIdx]!;
        const isRightNode = cursor % 2 === 1;
        if (isRightNode) {
          steps.push({ position: 'left', siblingSha256: level[cursor - 1]! });
        } else {
          steps.push({ position: 'right', siblingSha256: level[cursor + 1] ?? level[cursor]! });
        }
        cursor = Math.floor(cursor / 2);
      }
      return steps;
    },
  };
}

// Verifies a domain-separated Merkle inclusion proof in constant time without throwing on malformed input.
export function verifyMerkleProof(
  digestHex: string,
  proof: readonly MerkleProofStep[],
  expectedRoot: string,
): boolean {
  if (!isSha256Hex(digestHex) || !isSha256Hex(expectedRoot)) return false;
  if (!Array.isArray(proof) || proof.length > MAX_MERKLE_PROOF_DEPTH) return false;

  let current = hashMerkleLeaf(digestHex);
  for (let i = 0; i < proof.length; i += 1) {
    const step = proof[i];
    if (
      step === null ||
      typeof step !== 'object' ||
      (step.position !== 'left' && step.position !== 'right') ||
      !isSha256Hex(step.siblingSha256)
    ) {
      return false;
    }
    current =
      step.position === 'left'
        ? hashMerkleNode(step.siblingSha256, current)
        : hashMerkleNode(current, step.siblingSha256);
  }

  return timingSafeEqual(Buffer.from(current, 'hex'), Buffer.from(expectedRoot, 'hex'));
}

// Strict SSRF URL validator for anchor endpoints and explorer links:
// requires https:, default port 443, zero embedded credentials, and a public non-local FQDN
// (blocking localhost, 127.*, ::1, 169.254.*, fe80::, 10.*, 172.16-31.*, 192.168.*, 0.0.0.0, fc00::/7, and .local/.internal).
export function assertPublicHttpsAnchorUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string') {
    throw new HashAnchorError('unsafe_url', 'anchor URL must be a string');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasControlChars(trimmed)) {
    throw new HashAnchorError('unsafe_url', 'anchor URL is empty or contains control characters');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new HashAnchorError('unsafe_url', 'anchor URL is not a valid URL');
  }
  if (url.protocol !== 'https:') {
    throw new HashAnchorError('unsafe_url', 'anchor URL must use https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new HashAnchorError('unsafe_url', 'anchor URL must not contain embedded credentials');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new HashAnchorError('unsafe_url', 'anchor URL must use default HTTPS port 443');
  }
  const host = url.hostname.toLowerCase();
  if (!isSafePublicFqdn(host)) {
    throw new HashAnchorError('unsafe_url', 'anchor URL host must be a public non-local FQDN');
  }
  return url;
}

// Formats a safe HTTPS explorer URL from a template containing `{txId}`.
// Rejects non-HTTPS schemes, embedded credentials, private/loopback hosts, host injection, or malformed inputs by returning null.
export function formatSafeExplorerUrl(
  template: string | null | undefined,
  txId: string | null | undefined,
): string | null {
  if (typeof template !== 'string' || typeof txId !== 'string') return null;
  const trimmedTemplate = template.trim();
  const trimmedTxId = txId.trim();
  if (
    trimmedTemplate.length === 0 ||
    trimmedTxId.length === 0 ||
    trimmedTxId.length > 256 ||
    hasControlChars(trimmedTemplate) ||
    hasControlChars(trimmedTxId) ||
    !trimmedTemplate.includes('{txId}')
  ) {
    return null;
  }

  try {
    const probeUrl = assertPublicHttpsAnchorUrl(trimmedTemplate.replaceAll('{txId}', 'probe'));
    const encodedTxId = encodeURIComponent(trimmedTxId);
    const finalUrl = assertPublicHttpsAnchorUrl(trimmedTemplate.replaceAll('{txId}', encodedTxId));
    // Ensure `{txId}` could not alter origin (protocol, host, or port).
    if (probeUrl.origin !== finalUrl.origin) {
      return null;
    }
    return finalUrl.toString();
  } catch {
    return null;
  }
}

// Default OSS provider (`none`): performs zero network calls and keeps docker compose up 100% standalone.
export class NoopHashAnchorProvider implements HashAnchorProvider {
  readonly id = 'none';
  readonly kind: HashAnchorKind = 'none';

  async anchorBatch(merkleRoot: string, opts?: HashAnchorCallOptions): Promise<HashAnchorBatchResult> {
    const validRoot = assertSha256Hex(merkleRoot, 'merkleRoot');
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'anchor request aborted');
    }
    return {
      providerId: this.id,
      status: 'disabled',
      txId: null,
      blockRef: null,
      merkleRoot: validRoot,
      anchoredAt: null,
      explorerUrlTemplate: null,
    };
  }

  async verifyAnchor(
    digest: string,
    proof: HashAnchorProof,
    opts?: HashAnchorCallOptions,
  ): Promise<HashAnchorVerifyResult> {
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'verify request aborted');
    }
    const merkleProofValid = verifyMerkleProof(digest, proof.merkleProof, proof.merkleRoot);
    return {
      valid: false,
      merkleProofValid,
      onChainChecked: false,
      reason: 'hash_anchor_disabled',
    };
  }
}

export const DEFAULT_HASH_ANCHOR_PROVIDER: HashAnchorProvider = new NoopHashAnchorProvider();

export interface SandboxHashAnchorProviderOptions {
  readonly id?: string;
  readonly now?: () => Date;
  readonly explorerUrlTemplate?: string | null;
}

function deriveSandboxReceipt(merkleRoot: string, now?: () => Date): {
  readonly txId: string;
  readonly blockRef: string;
  readonly anchoredAt: string;
} {
  const tag = createHash('sha256')
    .update('ludy:sandbox-anchor:v1:', 'utf8')
    .update(Buffer.from(merkleRoot, 'hex'))
    .digest();
  const txId = `sbx-anchor-${tag.subarray(0, 16).toString('hex')}`;
  const blockNum = 1_000_000 + (tag.readUInt32BE(16) % 9_000_000);
  const blockRef = `block:${blockNum}`;
  const anchoredAt = now
    ? now().toISOString()
    : new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (tag.readUInt32BE(20) % 31_536_000) * 1000).toISOString();
  return { txId, blockRef, anchoredAt };
}

// Deterministic offline provider for CI, unit, and E2E testing with zero network I/O.
export class SandboxHashAnchorProvider implements HashAnchorProvider {
  readonly id: string;
  readonly kind: HashAnchorKind = 'custom';
  private readonly now: (() => Date) | undefined;
  private readonly explorerUrlTemplate: string | null;

  constructor(options: SandboxHashAnchorProviderOptions = {}) {
    this.id = normalizeProviderId(options.id, 'sandbox');
    this.now = options.now;
    if (options.explorerUrlTemplate !== undefined && options.explorerUrlTemplate !== null) {
      if (formatSafeExplorerUrl(options.explorerUrlTemplate, 'probe') === null) {
        throw new HashAnchorError('unsafe_url', 'sandbox explorerUrlTemplate must be a safe HTTPS URL template');
      }
      this.explorerUrlTemplate = options.explorerUrlTemplate.trim();
    } else {
      this.explorerUrlTemplate = null;
    }
  }

  async anchorBatch(merkleRoot: string, opts?: HashAnchorCallOptions): Promise<HashAnchorBatchResult> {
    const validRoot = assertSha256Hex(merkleRoot, 'merkleRoot');
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'anchor request aborted');
    }
    const receipt = deriveSandboxReceipt(validRoot, this.now);
    return {
      providerId: this.id,
      status: 'anchored',
      txId: receipt.txId,
      blockRef: receipt.blockRef,
      merkleRoot: validRoot,
      anchoredAt: receipt.anchoredAt,
      explorerUrlTemplate: this.explorerUrlTemplate,
    };
  }

  async verifyAnchor(
    digest: string,
    proof: HashAnchorProof,
    opts?: HashAnchorCallOptions,
  ): Promise<HashAnchorVerifyResult> {
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'verify request aborted');
    }
    const merkleProofValid = verifyMerkleProof(digest, proof.merkleProof, proof.merkleRoot);
    if (!merkleProofValid) {
      return {
        valid: false,
        merkleProofValid: false,
        onChainChecked: false,
        reason: 'invalid_merkle_proof',
      };
    }
    const expected = deriveSandboxReceipt(proof.merkleRoot, this.now);
    const matches = proof.txId === expected.txId && proof.blockRef === expected.blockRef;
    if (!matches) {
      return {
        valid: false,
        merkleProofValid: true,
        onChainChecked: true,
        reason: 'sandbox_receipt_mismatch',
      };
    }
    return {
      valid: true,
      merkleProofValid: true,
      onChainChecked: true,
    };
  }
}

export interface HttpHashAnchorProviderOptions {
  readonly id?: string;
  readonly kind?: Exclude<HashAnchorKind, 'none'>;
  readonly endpointUrl: string;
  readonly verifyUrl?: string;
  readonly explorerUrlTemplate?: string | null;
  readonly authHeader?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new HashAnchorError('timeout', 'anchor response read timed out or was aborted');
  }
  if (!response.body) {
    const text = await response.text();
    if (signal.aborted) {
      throw new HashAnchorError('timeout', 'anchor response read timed out or was aborted');
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new HashAnchorError('invalid_response', 'anchor response exceeded size limit');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel(new HashAnchorError('timeout', 'anchor response read timed out or was aborted'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel();
        throw new HashAnchorError('timeout', 'anchor response read timed out or was aborted');
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw new HashAnchorError('timeout', 'anchor response read timed out or was aborted');
      }
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new HashAnchorError('invalid_response', 'anchor response exceeded size limit');
        }
        chunks.push(value);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Generic open-standard HTTPS anchor adapter with strict SSRF validation, bounded timeout,
// no redirects, and strict JSON response validation. Sends only `{ merkleRoot }` (zero PII).
export class HttpHashAnchorProvider implements HashAnchorProvider {
  readonly id: string;
  readonly kind: HashAnchorKind;
  private readonly endpointUrl: string;
  private readonly verifyUrl: string | null;
  private readonly explorerUrlTemplate: string | null;
  private readonly authHeader: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpHashAnchorProviderOptions) {
    this.id = normalizeProviderId(options.id, 'http');
    const kind: string = options.kind ?? 'custom';
    if (!isHashAnchorKind(kind) || kind === 'none') {
      throw new HashAnchorError('invalid_input', 'HttpHashAnchorProvider kind must be a non-none HashAnchorKind');
    }
    this.kind = kind;
    this.endpointUrl = assertPublicHttpsAnchorUrl(options.endpointUrl).toString();
    this.verifyUrl =
      options.verifyUrl !== undefined ? assertPublicHttpsAnchorUrl(options.verifyUrl).toString() : null;

    if (options.explorerUrlTemplate !== undefined && options.explorerUrlTemplate !== null) {
      if (formatSafeExplorerUrl(options.explorerUrlTemplate, 'probe') === null) {
        throw new HashAnchorError('unsafe_url', 'explorerUrlTemplate must be a safe HTTPS URL template');
      }
      this.explorerUrlTemplate = options.explorerUrlTemplate.trim();
    } else {
      this.explorerUrlTemplate = null;
    }

    if (options.authHeader !== undefined) {
      if (typeof options.authHeader !== 'string' || options.authHeader.trim().length === 0 || hasControlChars(options.authHeader)) {
        throw new HashAnchorError('invalid_input', 'authHeader must be a non-empty printable string');
      }
      this.authHeader = options.authHeader.trim();
    } else {
      this.authHeader = null;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_ANCHOR_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_HTTP_ANCHOR_TIMEOUT_MS || timeoutMs > MAX_HTTP_ANCHOR_TIMEOUT_MS) {
      throw new HashAnchorError(
        'invalid_input',
        `timeoutMs must be an integer between ${MIN_HTTP_ANCHOR_TIMEOUT_MS} and ${MAX_HTTP_ANCHOR_TIMEOUT_MS}`,
      );
    }
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetch ?? defaultPinnedCaFetch;
  }

  private async postJson(
    url: string,
    payload: Record<string, unknown>,
    opts?: HashAnchorCallOptions,
  ): Promise<Record<string, unknown>> {
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'anchor request aborted');
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new HashAnchorError('timeout', 'anchor request timed out'));
    }, this.timeoutMs);

    const onExternalAbort = () => {
      controller.abort(new HashAnchorError('timeout', 'anchor request aborted'));
    };
    if (opts?.signal) {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.authHeader !== null) {
      headers.authorization = this.authHeader;
    }
    if (opts?.idempotencyKey !== undefined) {
      const key = opts.idempotencyKey.trim();
      if (key.length > 0 && key.length <= 128 && !hasControlChars(key)) {
        headers['idempotency-key'] = key;
      }
    }

    let rawText: string;
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new HashAnchorError('unsafe_url', 'anchor HTTP redirects are forbidden');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new HashAnchorError('unavailable', `anchor endpoint returned HTTP ${response.status}`);
      }
      rawText = await readBoundedText(response, MAX_ANCHOR_RESPONSE_BYTES, controller.signal);
    } catch (err: unknown) {
      if (err instanceof HashAnchorError) throw err;
      if (timedOut || controller.signal.aborted) {
        throw new HashAnchorError('timeout', 'anchor request timed out or was aborted');
      }
      if (err instanceof Error && err.name === 'CaProviderError' && 'kind' in err && (err as { kind?: unknown }).kind === 'unsafe_url') {
        throw new HashAnchorError('unsafe_url', 'anchor transport rejected an unsafe URL or redirect');
      }
      throw new HashAnchorError('unreachable', 'anchor endpoint could not be reached');
    } finally {
      clearTimeout(timer);
      if (opts?.signal) {
        opts.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new HashAnchorError('invalid_response', 'anchor endpoint returned invalid JSON');
    }
    if (!isPlainObject(parsed)) {
      throw new HashAnchorError('invalid_response', 'anchor endpoint response must be a JSON object');
    }
    return parsed;
  }

  async anchorBatch(merkleRoot: string, opts?: HashAnchorCallOptions): Promise<HashAnchorBatchResult> {
    const validRoot = assertSha256Hex(merkleRoot, 'merkleRoot');
    const data = await this.postJson(this.endpointUrl, { merkleRoot: validRoot }, opts);

    const txId = normalizeOptionalRef(data.txId, 'txId', true);
    const blockRef = normalizeOptionalRef(data.blockRef, 'blockRef', false);

    if (data.merkleRoot !== undefined && data.merkleRoot !== validRoot) {
      throw new HashAnchorError('invalid_response', 'response merkleRoot does not match requested merkleRoot');
    }

    const anchoredAtRaw = normalizeOptionalRef(data.anchoredAt, 'anchoredAt', true);
    const parsedTime = parseStrictIso8601(anchoredAtRaw);
    if (Number.isNaN(parsedTime)) {
      throw new HashAnchorError('invalid_response', 'anchoredAt must be a valid ISO-8601 timestamp');
    }

    let explorerUrlTemplate = this.explorerUrlTemplate;
    if (data.explorerUrlTemplate !== undefined && data.explorerUrlTemplate !== null) {
      if (typeof data.explorerUrlTemplate !== 'string') {
        throw new HashAnchorError('invalid_response', 'explorerUrlTemplate must be a string or null');
      }
      if (formatSafeExplorerUrl(data.explorerUrlTemplate, txId) === null) {
        throw new HashAnchorError('unsafe_url', 'response explorerUrlTemplate failed safety validation');
      }
      explorerUrlTemplate = data.explorerUrlTemplate.trim();
    }

    return {
      providerId: this.id,
      status: 'anchored',
      txId,
      blockRef,
      merkleRoot: validRoot,
      anchoredAt: new Date(parsedTime).toISOString(),
      explorerUrlTemplate,
    };
  }

  async verifyAnchor(
    digest: string,
    proof: HashAnchorProof,
    opts?: HashAnchorCallOptions,
  ): Promise<HashAnchorVerifyResult> {
    if (opts?.signal?.aborted) {
      throw new HashAnchorError('timeout', 'verify request aborted');
    }
    const merkleProofValid = verifyMerkleProof(digest, proof.merkleProof, proof.merkleRoot);
    if (!merkleProofValid) {
      return {
        valid: false,
        merkleProofValid: false,
        onChainChecked: false,
        reason: 'invalid_merkle_proof',
      };
    }

    if (this.verifyUrl === null) {
      return {
        valid: true,
        merkleProofValid: true,
        onChainChecked: false,
      };
    }

    const data = await this.postJson(
      this.verifyUrl,
      {
        merkleRoot: proof.merkleRoot,
        txId: proof.txId,
        blockRef: proof.blockRef,
      },
      opts,
    );

    if (typeof data.valid !== 'boolean') {
      throw new HashAnchorError('invalid_response', 'verify response must include boolean valid field');
    }
    const reason =
      typeof data.reason === 'string' && data.reason.trim().length > 0 && !hasControlChars(data.reason)
        ? data.reason.trim().slice(0, 128)
        : undefined;

    return {
      valid: data.valid,
      merkleProofValid: true,
      onChainChecked: true,
      ...(reason !== undefined ? { reason } : {}),
    };
  }
}

export function parseStrictIso8601(raw: string | undefined | null): number {
  if (!raw) return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!match) return NaN;

  const year = parseInt(match[1] || '', 10);
  const month = parseInt(match[2] || '', 10);
  const day = parseInt(match[3] || '', 10);
  const hour = parseInt(match[4] || '', 10);
  const minute = parseInt(match[5] || '', 10);
  const second = parseInt(match[6] || '', 10);
  const tz = match[7] || '';

  if (tz !== 'Z') {
    const tzHours = parseInt(tz.slice(1, 3), 10);
    const tzMinutes = parseInt(tz.slice(4, 6), 10);
    if (tzHours > 23 || tzMinutes > 59) return NaN;
  }

  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (year >= 0 && year < 100) {
    checkDate.setUTCFullYear(year);
  }
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day ||
    checkDate.getUTCHours() !== hour ||
    checkDate.getUTCMinutes() !== minute ||
    checkDate.getUTCSeconds() !== second
  ) {
    return NaN;
  }

  return Date.parse(raw);
}


export function isSimulatedSandboxAnchorReceipt(receipt: { providerId?: string | null; txId?: string | null }): boolean {
  return receipt.providerId === 'sandbox' || (typeof receipt.txId === 'string' && receipt.txId.startsWith('sbx-anchor-'));
}
