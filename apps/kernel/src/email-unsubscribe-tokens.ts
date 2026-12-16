// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated HMAC-SHA256 key ring and token codec for Email E6 one-click unsubscribe and preference links
// (#543, Email plan 3.8 & 3.11).
//
// Tokens carry zero PII (no email address, no person name):
// - URL tokens (`/-/u/<token>`): 105 bytes as 140-char base64url (v1 | kid | exp | orgId | contactPointId | topicId | mailId | hmac32).
// - Mailto tokens (`mailto:unsubscribe+<token>@INBOUND_DOMAIN`): 32 bytes as 52-char lowercase base32 (v2 | exp | mailId | hmac11),
//   fitting RFC 5321 64-octet local-part limits (`unsubscribe+` + 52 = 64) and surviving envelope recipient lowercasing.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { contextTokenKeyBytes } from '@ludy/kernel-runtime';
import type { Config } from './config.ts';
import { resolveContextTokenKey } from './context-token-key.ts';
import { keyFromFile } from './key-file.ts';

export const EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS = 400 * 86_400; // > 12 months rotation & validity overlap.
const URL_TOKEN_VERSION = 1;
const MAILTO_TOKEN_VERSION = 2;
const CLICK_TOKEN_VERSION = 3;
const OPEN_TOKEN_VERSION = 4;
const URL_TOKEN_BYTES = 105; // 1 + 4 + 4 + 16*4 + 32
const URL_TOKEN_RE = /^[A-Za-z0-9_-]{140}$/;
const MAILTO_TOKEN_BYTES = 32; // 1 + 4 + 16 + 11
const MAILTO_TOKEN_RE = /^[a-z2-7]{52}$/;
const CLICK_TOKEN_BYTES = 121; // 1 + 4 + 4 + 16*3 + 32 + 32
const CLICK_TOKEN_RE = /^[A-Za-z0-9_-]{162}$/;
const OPEN_TOKEN_BYTES = 77; // 1 + 4 + 4 + 16*2 + 4 + 32
const OPEN_TOKEN_RE = /^[A-Za-z0-9_-]{103}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// Per-process ephemeral fallback key used only on local URLs when neither EMAIL_UNSUBSCRIBE_KEY nor
// EMAIL_UNSUBSCRIBE_KEY_FILE is configured; never derived from any public constant.
let ephemeralLocalKey: Buffer | undefined;

function getOrCreateEphemeralLocalKey(): Buffer {
  ephemeralLocalKey ??= randomBytes(32);
  return ephemeralLocalKey;
}

export interface UnsubscribeKey {
  readonly id: string;
  readonly kidBytes: Buffer;
  readonly key: Buffer;
}

export interface UnsubscribeKeyRing {
  readonly current: UnsubscribeKey | null;
  readonly keys: readonly UnsubscribeKey[];
  readonly isLocalDevFallback: boolean;
}

export interface UnsubscribeTokenPayload {
  readonly orgId: string;
  readonly contactPointId: string;
  readonly topicId: string;
  readonly mailId: string;
}

export interface VerifiedUnsubscribeToken extends UnsubscribeTokenPayload {
  readonly exp: number;
  readonly tokenSha256: string;
}

export interface VerifiedMailtoUnsubscribeToken {
  readonly mailId: string;
  readonly exp: number;
  readonly tokenSha256: string;
}

export interface CampaignClickTokenPayload {
  readonly orgId: string;
  readonly campaignId: string;
  readonly linkId: string;
  readonly urlHash: string;
}

export interface VerifiedCampaignClickToken extends CampaignClickTokenPayload {
  readonly exp: number;
}

export interface CampaignOpenTokenPayload {
  readonly orgId: string;
  readonly campaignId: string;
  readonly revision: number;
}

export interface VerifiedCampaignOpenToken extends CampaignOpenTokenPayload {
  readonly exp: number;
}

let configuredUnsubscribeKeyRing: UnsubscribeKeyRing | undefined;

export function setUnsubscribeKeyRing(ring: UnsubscribeKeyRing | undefined): void {
  configuredUnsubscribeKeyRing = ring;
}

export function getConfiguredUnsubscribeKeyRing(): UnsubscribeKeyRing | undefined {
  return configuredUnsubscribeKeyRing;
}

export function unsubscribeUrl(token: string, publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, '')}/-/u/${token}`;
}

export function campaignClickUrl(token: string, publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, '')}/-/c/${token}`;
}

export function campaignOpenUrl(token: string, publicUrl: string): string {
  return `${publicUrl.replace(/\/$/, '')}/-/o/${token}`;
}

export function unsubscribeMailtoAddress(token: string, domain: string): string {
  return `mailto:unsubscribe+${token}@${domain.toLowerCase()}`;
}

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function parseUnsubscribeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  const isHex = /^[0-9a-fA-F]{64}$/.test(trimmed);
  const key = isHex ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64');
  if (key.byteLength !== 32 || (!isHex && key.toString('base64') !== trimmed)) {
    throw new Error('an unsubscribe key is 32 random bytes as base64 (44 characters) or hex (64 characters)');
  }
  return key;
}

function makeKey(key: Buffer): UnsubscribeKey {
  const digest = createHash('sha256').update('ludy.email.unsub.kid|').update(key).digest();
  const kidBytes = digest.subarray(0, 4);
  return { id: kidBytes.toString('hex'), kidBytes, key };
}

function readKeyFile(path: string): string {
  return keyFromFile(
    path,
    () => randomBytes(32).toString('base64'),
    (created) =>
      console.warn(
        `[email-unsubscribe] created a new unsubscribe HMAC key at ${created}. Back it up apart from the database so active 12-month links remain valid.`,
      ),
  );
}

export function parseUnsubscribeKeyRing(
  config: Pick<Config, 'PUBLIC_URL' | 'EMAIL_UNSUBSCRIBE_KEY' | 'EMAIL_UNSUBSCRIBE_KEY_FILE' | 'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS'>,
): UnsubscribeKeyRing {
  let current: UnsubscribeKey | null = null;
  let isLocalDevFallback = false;
  if (config.EMAIL_UNSUBSCRIBE_KEY) {
    current = makeKey(parseUnsubscribeKey(config.EMAIL_UNSUBSCRIBE_KEY));
  } else if (config.EMAIL_UNSUBSCRIBE_KEY_FILE) {
    current = makeKey(parseUnsubscribeKey(readKeyFile(config.EMAIL_UNSUBSCRIBE_KEY_FILE)));
  } else if (isLocalUrl(config.PUBLIC_URL)) {
    current = makeKey(getOrCreateEphemeralLocalKey());
    isLocalDevFallback = true;
  }
  const seen = new Set<string>();
  const keys: UnsubscribeKey[] = [];
  if (current) {
    seen.add(current.id);
    keys.push(current);
  }
  const previousList = (config.EMAIL_UNSUBSCRIBE_KEY_PREVIOUS ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  for (const rawPrev of previousList) {
    const parsed = makeKey(parseUnsubscribeKey(rawPrev));
    if (!seen.has(parsed.id)) {
      seen.add(parsed.id);
      keys.push(parsed);
    }
  }
  return { current, keys, isLocalDevFallback };
}

function tryDecodeKeyBytes(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
  const decoded = Buffer.from(trimmed, 'base64');
  return decoded.byteLength === 32 && decoded.toString('base64') === trimmed ? decoded : null;
}

function tryDecodeContextKeyBytes(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  try {
    return contextTokenKeyBytes(raw);
  } catch {
    return null;
  }
}

function readExistingKeyFile(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  return readFileSync(path, 'utf8').trim() || undefined;
}

// Verifies resolved unsubscribe keys (including file-backed keys) are strictly distinct from other deployment secrets.
export function assertUnsubscribeKeySeparation(
  config: Pick<
    Config,
    | 'PUBLIC_URL'
    | 'EMAIL_UNSUBSCRIBE_KEY'
    | 'EMAIL_UNSUBSCRIBE_KEY_FILE'
    | 'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS'
    | 'EXPORT_ENCRYPTION_KEY'
    | 'EXPORT_ENCRYPTION_KEY_PREVIOUS'
    | 'CREDENTIAL_KEY'
    | 'CREDENTIAL_KEY_FILE'
    | 'CREDENTIAL_KEY_PREVIOUS'
    | 'LUDY_CONTEXT_TOKEN_KEY'
    | 'LUDY_CONTEXT_TOKEN_KEY_FILE'
    | 'AUTH_JWT_SECRET'
    | 'INBOUND_SECRET'
  >,
  ring: UnsubscribeKeyRing,
): void {
  if (ring.keys.length === 0 || (ring.isLocalDevFallback && !config.EMAIL_UNSUBSCRIBE_KEY_PREVIOUS)) return;

  const contextKey = resolveContextTokenKey(config, { create: false });
  const credentialKey = config.CREDENTIAL_KEY ?? readExistingKeyFile(config.CREDENTIAL_KEY_FILE);
  const otherKeys: Array<[string, Buffer | null]> = [
    ['EXPORT_ENCRYPTION_KEY', tryDecodeKeyBytes(config.EXPORT_ENCRYPTION_KEY)],
    ['CREDENTIAL_KEY', tryDecodeKeyBytes(credentialKey)],
    ['CREDENTIAL_KEY_PREVIOUS', tryDecodeKeyBytes(config.CREDENTIAL_KEY_PREVIOUS)],
    ['LUDY_CONTEXT_TOKEN_KEY', tryDecodeContextKeyBytes(contextKey)],
    ['AUTH_JWT_SECRET', tryDecodeKeyBytes(config.AUTH_JWT_SECRET)],
    ['INBOUND_SECRET', tryDecodeKeyBytes(config.INBOUND_SECRET)],
  ];
  for (const prevExport of (config.EXPORT_ENCRYPTION_KEY_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    otherKeys.push(['EXPORT_ENCRYPTION_KEY_PREVIOUS', tryDecodeKeyBytes(prevExport)]);
  }

  for (const unsubKey of ring.keys) {
    for (const [otherName, otherBytes] of otherKeys) {
      if (otherBytes !== null && unsubKey.key.equals(otherBytes)) {
        throw new Error(`EMAIL_UNSUBSCRIBE_KEY must be separate from ${otherName}`);
      }
    }
  }
}

function uuidToBytes(uuid: string): Buffer {
  if (!UUID_RE.test(uuid)) throw new Error('invalid UUID');
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  return out;
}

function decodeBase32(input: string, expectedBytes: number): Buffer | null {
  let bits = 0;
  let value = 0;
  const out = Buffer.alloc(expectedBytes);
  let pos = 0;
  for (let i = 0; i < input.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(input[i]!);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      if (pos >= expectedBytes) return null;
      out[pos++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  if (pos !== expectedBytes) return null;
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return out;
}

function urlMac(key: Buffer, body: Uint8Array): Buffer {
  return createHmac('sha256', key).update('ludy.email.unsub.v1|').update(body).digest();
}

function mailtoMac(key: Buffer, body: Uint8Array): Buffer {
  return createHmac('sha256', key).update('ludy.email.unsub.mailto.v2|').update(body).digest().subarray(0, 11);
}

function clickMac(key: Buffer, body: Uint8Array): Buffer {
  return createHmac('sha256', key).update('ludy.email.click.v1|').update(body).digest();
}

function openMac(key: Buffer, body: Uint8Array): Buffer {
  return createHmac('sha256', key).update('ludy.email.open.v1|').update(body).digest();
}

export function unsubscribeTokenSha256(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function signUnsubscribeToken(
  payload: UnsubscribeTokenPayload,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
  ttlSeconds: number = EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
): string | null {
  if (!ring.current) return null;
  const exp = Math.min(Math.floor(nowMs / 1000) + Math.max(1, Math.trunc(ttlSeconds)), 0xffffffff);
  const body = Buffer.alloc(73);
  body[0] = URL_TOKEN_VERSION;
  ring.current.kidBytes.copy(body, 1);
  body.writeUInt32BE(exp, 5);
  uuidToBytes(payload.orgId).copy(body, 9);
  uuidToBytes(payload.contactPointId).copy(body, 25);
  uuidToBytes(payload.topicId).copy(body, 41);
  uuidToBytes(payload.mailId).copy(body, 57);
  const mac = urlMac(ring.current.key, body);
  return Buffer.concat([body, mac]).toString('base64url');
}

export function verifyUnsubscribeToken(
  token: string,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
): VerifiedUnsubscribeToken | null {
  if (!URL_TOKEN_RE.test(token) || ring.keys.length === 0) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.byteLength !== URL_TOKEN_BYTES || raw[0] !== URL_TOKEN_VERSION) return null;
  const body = raw.subarray(0, 73);
  const mac = raw.subarray(73, URL_TOKEN_BYTES);
  let matched = false;
  for (const candidate of ring.keys) {
    matched = timingSafeEqual(mac, urlMac(candidate.key, body)) || matched;
  }
  if (!matched) return null;
  const exp = body.readUInt32BE(5);
  if (exp <= Math.floor(nowMs / 1000)) return null;
  return {
    orgId: bytesToUuid(body.subarray(9, 25)),
    contactPointId: bytesToUuid(body.subarray(25, 41)),
    topicId: bytesToUuid(body.subarray(41, 57)),
    mailId: bytesToUuid(body.subarray(57, 73)),
    exp,
    tokenSha256: unsubscribeTokenSha256(token),
  };
}

export function signUnsubscribeMailtoToken(
  mailId: string,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
  ttlSeconds: number = EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
): string | null {
  if (!ring.current) return null;
  const exp = Math.min(Math.floor(nowMs / 1000) + Math.max(1, Math.trunc(ttlSeconds)), 0xffffffff);
  const body = Buffer.alloc(21);
  body[0] = MAILTO_TOKEN_VERSION;
  body.writeUInt32BE(exp, 1);
  uuidToBytes(mailId).copy(body, 5);
  const mac = mailtoMac(ring.current.key, body);
  return encodeBase32(Buffer.concat([body, mac]));
}

export function verifyUnsubscribeMailtoToken(
  token: string,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
): VerifiedMailtoUnsubscribeToken | null {
  const normalized = token.trim().toLowerCase();
  if (!MAILTO_TOKEN_RE.test(normalized) || ring.keys.length === 0) return null;
  const raw = decodeBase32(normalized, MAILTO_TOKEN_BYTES);
  if (!raw || raw[0] !== MAILTO_TOKEN_VERSION) return null;
  const body = raw.subarray(0, 21);
  const mac = raw.subarray(21, MAILTO_TOKEN_BYTES);
  let matched = false;
  for (const candidate of ring.keys) {
    matched = timingSafeEqual(mac, mailtoMac(candidate.key, body)) || matched;
  }
  if (!matched) return null;
  const exp = body.readUInt32BE(1);
  if (exp <= Math.floor(nowMs / 1000)) return null;
  return {
    mailId: bytesToUuid(body.subarray(5, 21)),
    exp,
    tokenSha256: unsubscribeTokenSha256(normalized),
  };
}

export function signCampaignClickToken(
  payload: CampaignClickTokenPayload,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
  ttlSeconds: number = EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
): string | null {
  if (!ring.current) return null;
  if (!SHA256_HEX_RE.test(payload.urlHash)) {
    throw new Error('invalid urlHash');
  }
  const exp = Math.min(Math.floor(nowMs / 1000) + Math.max(1, Math.trunc(ttlSeconds)), 0xffffffff);
  const body = Buffer.alloc(89); // 1 + 4 + 4 + 16*3 + 32
  body[0] = CLICK_TOKEN_VERSION;
  ring.current.kidBytes.copy(body, 1);
  body.writeUInt32BE(exp, 5);
  uuidToBytes(payload.orgId).copy(body, 9);
  uuidToBytes(payload.campaignId).copy(body, 25);
  uuidToBytes(payload.linkId).copy(body, 41);
  Buffer.from(payload.urlHash, 'hex').copy(body, 57);
  const mac = clickMac(ring.current.key, body);
  return Buffer.concat([body, mac]).toString('base64url');
}

export function verifyCampaignClickToken(
  token: string,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
): VerifiedCampaignClickToken | null {
  if (!CLICK_TOKEN_RE.test(token) || ring.keys.length === 0) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.byteLength !== CLICK_TOKEN_BYTES || raw[0] !== CLICK_TOKEN_VERSION) return null;
  // Reject non-canonical trailing Base64URL padding bits (121 bytes leaves 4 unused bits in the final char).
  if (raw.toString('base64url') !== token) return null;
  const body = raw.subarray(0, 89);
  const mac = raw.subarray(89, CLICK_TOKEN_BYTES);
  let matched = false;
  for (const candidate of ring.keys) {
    matched = timingSafeEqual(mac, clickMac(candidate.key, body)) || matched;
  }
  if (!matched) return null;
  const exp = body.readUInt32BE(5);
  if (exp <= Math.floor(nowMs / 1000)) return null;
  return {
    orgId: bytesToUuid(body.subarray(9, 25)),
    campaignId: bytesToUuid(body.subarray(25, 41)),
    linkId: bytesToUuid(body.subarray(41, 57)),
    urlHash: body.subarray(57, 89).toString('hex'),
    exp,
  };
}

export function signCampaignOpenToken(
  payload: CampaignOpenTokenPayload,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
  ttlSeconds: number = EMAIL_UNSUBSCRIBE_TOKEN_TTL_SECONDS,
): string | null {
  if (!ring.current) return null;
  if (!Number.isInteger(payload.revision) || payload.revision < 1 || payload.revision > 0xffffffff) {
    throw new Error('invalid campaign revision');
  }
  const exp = Math.min(Math.floor(nowMs / 1000) + Math.max(1, Math.trunc(ttlSeconds)), 0xffffffff);
  const body = Buffer.alloc(45); // 1 + 4 + 4 + 16*2 + 4
  body[0] = OPEN_TOKEN_VERSION;
  ring.current.kidBytes.copy(body, 1);
  body.writeUInt32BE(exp, 5);
  uuidToBytes(payload.orgId).copy(body, 9);
  uuidToBytes(payload.campaignId).copy(body, 25);
  body.writeUInt32BE(payload.revision, 41);
  const mac = openMac(ring.current.key, body);
  return Buffer.concat([body, mac]).toString('base64url');
}

export function verifyCampaignOpenToken(
  token: string,
  ring: UnsubscribeKeyRing,
  nowMs: number = Date.now(),
): VerifiedCampaignOpenToken | null {
  if (!OPEN_TOKEN_RE.test(token) || ring.keys.length === 0) return null;
  const raw = Buffer.from(token, 'base64url');
  if (raw.byteLength !== OPEN_TOKEN_BYTES || raw[0] !== OPEN_TOKEN_VERSION) return null;
  // Reject non-canonical trailing Base64URL padding bits (77 bytes leaves 2 unused bits in the final char).
  if (raw.toString('base64url') !== token) return null;
  const body = raw.subarray(0, 45);
  const mac = raw.subarray(45, OPEN_TOKEN_BYTES);
  let matched = false;
  for (const candidate of ring.keys) {
    matched = timingSafeEqual(mac, openMac(candidate.key, body)) || matched;
  }
  if (!matched) return null;
  const exp = body.readUInt32BE(5);
  if (exp <= Math.floor(nowMs / 1000)) return null;
  const revision = body.readUInt32BE(41);
  if (revision < 1) return null;
  return {
    orgId: bytesToUuid(body.subarray(9, 25)),
    campaignId: bytesToUuid(body.subarray(25, 41)),
    revision,
    exp,
  };
}
