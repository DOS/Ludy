// SPDX-License-Identifier: AGPL-3.0-only
// Stateless HMAC-SHA256 tokens for sent deal booking links (?deal=<token>, #8250, follow-up of #8197).
//
// Format: `d1.<base64url(77-byte body)>.<base64url(32-byte HMAC-SHA256)>` (150 characters, zero PII).
// Binary body layout (77 bytes):
//   [0]      version = 0x01
//   [1..5)   4-byte key id digest: sha256('ludy.crm.deal-booking.kid|' || derivedKey)[0..4)
//   [5..9)   iat (uint32 big-endian Unix seconds)
//   [9..13)  exp (uint32 big-endian Unix seconds)
//   [13..29) orgId (16 bytes)
//   [29..45) eventTypeId (16 bytes)
//   [45..61) dealId (16 bytes)
//   [61..77) partyId (16 bytes)
//
// Keys are HKDF-derived from the deployment's CredentialBroker under DEAL_BOOKING_LINK_KEY_LABEL so the root never
// leaves the broker and rotated previous keys (CREDENTIAL_KEY_PREVIOUS) continue verifying active links. Every derived
// key buffer is wiped immediately after sign or verify.
//
// One token has one canonical spelling: both base64url parts must round-trip identically (rejecting stray trailing bits)
// and MAC comparison runs in constant time over equal 32-byte buffers. Any malformed, tampered, expired, future-dated,
// or unknown-key token fails closed with null.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DEAL_BOOKING_TOKEN_RE } from '@ludy/kernel-contract';
import type { CredentialBroker } from '@ludy/kernel-runtime';

/** HKDF info label isolating deal booking link signing keys from every other deployment purpose. */
export const DEAL_BOOKING_LINK_KEY_LABEL = 'ludy.crm.v1|deal-booking-link';
/** Default validity window for a sent deal booking link (30 days). */
export const DEAL_BOOKING_TOKEN_DEFAULT_TTL_SECONDS = 30 * 86_400;
/** Hard ceiling on token validity enforced on both issue and verify. */
export const DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS = 30 * 86_400;
/** Clock skew tolerated between issuing and verifying API processes. */
export const DEAL_BOOKING_TOKEN_SKEW_SECONDS = 60;

const VERSION = 0x01;
const BODY_BYTES = 77;
const MAC_BYTES = 32;
const KID_BYTES = 4;
const KID_DOMAIN = 'ludy.crm.deal-booking.kid|';
const MAC_DOMAIN = 'ludy.crm.deal-booking.v1|';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DealBookingTokenInput {
  readonly orgId: string;
  readonly eventTypeId: string;
  readonly dealId: string;
  readonly partyId: string;
}

export interface VerifiedDealBookingToken extends DealBookingTokenInput {
  readonly iat: number;
  readonly exp: number;
}

export type DealBookingKeyBroker = Pick<CredentialBroker, 'id' | 'deriveKeys' | 'derive'>;

function uuidToBytes(uuid: string): Buffer | null {
  if (!UUID_RE.test(uuid)) return null;
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function kidOf(key: Buffer): Buffer {
  return createHash('sha256').update(KID_DOMAIN, 'utf8').update(key).digest().subarray(0, KID_BYTES);
}

function macOf(key: Buffer, body: Uint8Array): Buffer {
  return createHmac('sha256', key).update(MAC_DOMAIN, 'utf8').update(body).digest();
}

const isCanonicalBase64Url = (text: string): boolean => Buffer.from(text, 'base64url').toString('base64url') === text;

function derivedKeysOf(broker: DealBookingKeyBroker | null | undefined): Buffer[] {
  if (!broker || broker.id === 'none') return [];
  if (broker.deriveKeys) return broker.deriveKeys(DEAL_BOOKING_LINK_KEY_LABEL).map((k) => k.key);
  if (broker.derive) return [broker.derive(DEAL_BOOKING_LINK_KEY_LABEL)];
  return [];
}

/** True when `value` matches the exact fixed-length shape of a signed deal booking token. */
export function wellFormedDealBookingToken(value: unknown): value is string {
  return typeof value === 'string' && DEAL_BOOKING_TOKEN_RE.test(value);
}

/**
 * Signs a time-bounded deal booking token under the broker's current derived key, or returns null when the broker has
 * no key configured.
 */
export function signDealBookingToken(
  broker: DealBookingKeyBroker | null | undefined,
  payload: DealBookingTokenInput,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  ttlSeconds: number = DEAL_BOOKING_TOKEN_DEFAULT_TTL_SECONDS,
): string | null {
  if (!Number.isFinite(nowSeconds) || !Number.isFinite(ttlSeconds)) return null;
  const iat = Math.trunc(nowSeconds);
  const boundedTtl = Math.min(Math.max(1, Math.trunc(ttlSeconds)), DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS);
  const exp = iat + boundedTtl;
  if (!Number.isInteger(iat) || !Number.isInteger(exp) || iat < 0 || exp > 0xffffffff || exp <= iat) return null;

  const orgBytes = uuidToBytes(payload.orgId);
  const eventTypeBytes = uuidToBytes(payload.eventTypeId);
  const dealBytes = uuidToBytes(payload.dealId);
  const partyBytes = uuidToBytes(payload.partyId);
  if (!orgBytes || !eventTypeBytes || !dealBytes || !partyBytes) return null;

  const keys = derivedKeysOf(broker);
  if (keys.length === 0) return null;
  try {
    const currentKey = keys[0]!;

    const body = Buffer.alloc(BODY_BYTES);
    body[0] = VERSION;
    kidOf(currentKey).copy(body, 1);
    body.writeUInt32BE(iat, 5);
    body.writeUInt32BE(exp, 9);
    orgBytes.copy(body, 13);
    eventTypeBytes.copy(body, 29);
    dealBytes.copy(body, 45);
    partyBytes.copy(body, 61);

    const mac = macOf(currentKey, body);
    return `d1.${body.toString('base64url')}.${mac.toString('base64url')}`;
  } finally {
    for (const k of keys) k.fill(0);
  }
}

/**
 * Verifies a signed deal booking token against every active/previous key from `broker` and enforces canonical encoding,
 * constant-time HMAC equality, and time bounds. Returns null on any failure (fail closed).
 */
export function verifyDealBookingToken(
  token: string,
  broker: DealBookingKeyBroker | null | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): VerifiedDealBookingToken | null {
  if (!Number.isFinite(nowSeconds) || nowSeconds < 0) return null;
  if (!wellFormedDealBookingToken(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'd1') return null;
  const bodyStr = parts[1]!;
  const macStr = parts[2]!;
  if (!isCanonicalBase64Url(bodyStr) || !isCanonicalBase64Url(macStr)) return null;

  const body = Buffer.from(bodyStr, 'base64url');
  const providedMac = Buffer.from(macStr, 'base64url');
  if (body.byteLength !== BODY_BYTES || providedMac.byteLength !== MAC_BYTES) return null;
  if (body[0] !== VERSION) return null;

  const keys = derivedKeysOf(broker);
  if (keys.length === 0) return null;
  try {
    const tokenKid = body.subarray(1, 1 + KID_BYTES);
    let authenticated = false;
    for (const key of keys) {
      const expectedKid = kidOf(key);
      if (!timingSafeEqual(expectedKid, tokenKid)) continue;
      const expectedMac = macOf(key, body);
      if (expectedMac.byteLength === providedMac.byteLength && timingSafeEqual(expectedMac, providedMac)) {
        authenticated = true;
        break;
      }
    }
    if (!authenticated) return null;

    const iat = body.readUInt32BE(5);
    const exp = body.readUInt32BE(9);
    if (exp <= nowSeconds) return null;
    if (exp <= iat) return null;
    if (iat > nowSeconds + DEAL_BOOKING_TOKEN_SKEW_SECONDS) return null;
    if (exp - iat > DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS) return null;
    if (exp > nowSeconds + DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS + DEAL_BOOKING_TOKEN_SKEW_SECONDS) return null;

    return {
      orgId: bytesToUuid(body.subarray(13, 29)),
      eventTypeId: bytesToUuid(body.subarray(29, 45)),
      dealId: bytesToUuid(body.subarray(45, 61)),
      partyId: bytesToUuid(body.subarray(61, 77)),
      iat,
      exp,
    };
  } finally {
    for (const k of keys) k.fill(0);
  }
}
