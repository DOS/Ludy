// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HMAC-SHA256 signed deal booking link tokens (#8250): canonical encoding, key rotation, constant-time
// MAC verification, expiry / skew / max-TTL bounds, and fail-closed behavior on any tamper or missing broker.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialVault, parseVaultKey } from '@ludy/kernel-runtime';
import { noCredentialBroker } from '../src/credentials.ts';
import {
  DEAL_BOOKING_LINK_KEY_LABEL,
  DEAL_BOOKING_TOKEN_DEFAULT_TTL_SECONDS,
  DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS,
  DEAL_BOOKING_TOKEN_SKEW_SECONDS,
  signDealBookingToken,
  verifyDealBookingToken,
  wellFormedDealBookingToken,
  type DealBookingTokenInput,
} from '../src/deal-booking-token.ts';

const NOW = 1_800_000_000;
const key = () => parseVaultKey(randomBytes(32).toString('base64'));
const sample = (): DealBookingTokenInput => ({
  orgId: randomUUID(),
  eventTypeId: randomUUID(),
  dealId: randomUUID(),
  partyId: randomUUID(),
});

describe('HMAC-signed deal booking link tokens (#8250)', () => {
  it('signs and verifies a compact zero-PII token bound to orgId, eventTypeId, dealId, and partyId', () => {
    const broker = new CredentialVault([key()]);
    const input = sample();
    const token = signDealBookingToken(broker, input, NOW);
    expect(token).not.toBeNull();
    expect(wellFormedDealBookingToken(token)).toBe(true);
    expect(token!.length).toBe(150);

    const verified = verifyDealBookingToken(token!, broker, NOW + 60);
    expect(verified).toEqual({
      ...input,
      iat: NOW,
      exp: NOW + DEAL_BOOKING_TOKEN_DEFAULT_TTL_SECONDS,
    });
  });

  it('supports zero-downtime key rotation via CREDENTIAL_KEY_PREVIOUS and rejects once retired', () => {
    const oldKey = key();
    const newKey = key();
    const oldBroker = new CredentialVault([oldKey]);
    const rotatedBroker = new CredentialVault([newKey, oldKey]);
    const newOnlyBroker = new CredentialVault([newKey]);
    const input = sample();

    const oldToken = signDealBookingToken(oldBroker, input, NOW)!;
    expect(verifyDealBookingToken(oldToken, rotatedBroker, NOW + 10)).toMatchObject(input);
    expect(verifyDealBookingToken(oldToken, newOnlyBroker, NOW + 10)).toBeNull();

    const newToken = signDealBookingToken(rotatedBroker, input, NOW)!;
    expect(verifyDealBookingToken(newToken, newOnlyBroker, NOW + 10)).toMatchObject(input);
    expect(verifyDealBookingToken(newToken, oldBroker, NOW + 10)).toBeNull();
  });

  it('normalizes uppercase UUIDs and clamps TTL to [1, DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS]', () => {
    const broker = new CredentialVault([key()]);
    const input = sample();
    const upper: DealBookingTokenInput = {
      orgId: input.orgId.toUpperCase(),
      eventTypeId: input.eventTypeId.toUpperCase(),
      dealId: input.dealId.toUpperCase(),
      partyId: input.partyId.toUpperCase(),
    };
    const token = signDealBookingToken(broker, upper, NOW, DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS * 5)!;
    expect(verifyDealBookingToken(token, broker, NOW)).toEqual({
      ...input,
      iat: NOW,
      exp: NOW + DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS,
    });
  });

  it('fails closed when broker is absent or unconfigured (noCredentialBroker)', () => {
    const broker = new CredentialVault([key()]);
    const input = sample();
    expect(signDealBookingToken(null, input, NOW)).toBeNull();
    expect(signDealBookingToken(undefined, input, NOW)).toBeNull();
    expect(signDealBookingToken(noCredentialBroker, input, NOW)).toBeNull();

    const token = signDealBookingToken(broker, input, NOW)!;
    expect(verifyDealBookingToken(token, null, NOW)).toBeNull();
    expect(verifyDealBookingToken(token, undefined, NOW)).toBeNull();
    expect(verifyDealBookingToken(token, noCredentialBroker, NOW)).toBeNull();
  });

  it('rejects any tampered byte in payload or MAC, non-canonical base64url trailing bits, and malformed shapes', () => {
    const broker = new CredentialVault([key()]);
    const token = signDealBookingToken(broker, sample(), NOW)!;
    const [ver, bodyStr, macStr] = token.split('.') as [string, string, string];

    // Flip one byte in the body.
    const bodyBytes = Buffer.from(bodyStr, 'base64url');
    bodyBytes[bodyBytes.length - 1] = (bodyBytes[bodyBytes.length - 1] ?? 0) ^ 0x01;
    expect(verifyDealBookingToken(`${ver}.${bodyBytes.toString('base64url')}.${macStr}`, broker, NOW)).toBeNull();

    // Flip one byte in the MAC.
    const macBytes = Buffer.from(macStr, 'base64url');
    macBytes[0] = (macBytes[0] ?? 0) ^ 0x80;
    expect(verifyDealBookingToken(`${ver}.${bodyStr}.${macBytes.toString('base64url')}`, broker, NOW)).toBeNull();

    // Non-canonical base64url last character (unused low bits set on a 32-byte MAC -> 43 chars, 2 unused low bits).
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = alphabet.indexOf(macStr.at(-1)!);
    const altChar = alphabet[lastIdx ^ 0x01]!;
    const nonCanonicalMac = `${macStr.slice(0, -1)}${altChar}`;
    expect(Buffer.from(nonCanonicalMac, 'base64url').equals(Buffer.from(macStr, 'base64url'))).toBe(true);
    expect(verifyDealBookingToken(`${ver}.${bodyStr}.${nonCanonicalMac}`, broker, NOW)).toBeNull();

    // Wrong prefix / UUID / garbage.
    expect(verifyDealBookingToken(`d2.${bodyStr}.${macStr}`, broker, NOW)).toBeNull();
    expect(verifyDealBookingToken(randomUUID(), broker, NOW)).toBeNull();
    expect(verifyDealBookingToken('', broker, NOW)).toBeNull();
  });

  it('enforces expiry, clock skew, and max lifetime bounds even on validly MACed bodies', () => {
    const k = key();
    const broker = new CredentialVault([k]);
    const token = signDealBookingToken(broker, sample(), NOW, 300)!;

    // Valid just before expiry and within skew.
    expect(verifyDealBookingToken(token, broker, NOW + 299)).not.toBeNull();
    expect(verifyDealBookingToken(token, broker, NOW - DEAL_BOOKING_TOKEN_SKEW_SECONDS)).not.toBeNull();

    // Refused at and after expiry.
    expect(verifyDealBookingToken(token, broker, NOW + 300)).toBeNull();
    expect(verifyDealBookingToken(token, broker, NOW + 301)).toBeNull();

    // Refused when issued beyond allowed future skew.
    expect(verifyDealBookingToken(token, broker, NOW - DEAL_BOOKING_TOKEN_SKEW_SECONDS - 1)).toBeNull();

    // Craft a validly MACed token whose exp - iat exceeds DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS: must still be rejected.
    const derived = broker.derive(DEAL_BOOKING_LINK_KEY_LABEL);
    const [, bodyStr] = token.split('.') as [string, string, string];
    const forgedBody = Buffer.from(bodyStr, 'base64url');
    forgedBody.writeUInt32BE(NOW + DEAL_BOOKING_TOKEN_MAX_TTL_SECONDS + 3600, 9);
    const forgedMac = createHmac('sha256', derived).update('ludy.crm.deal-booking.v1|', 'utf8').update(forgedBody).digest();
    derived.fill(0);
    const forged = `d1.${forgedBody.toString('base64url')}.${forgedMac.toString('base64url')}`;
    expect(verifyDealBookingToken(forged, broker, NOW)).toBeNull();
  });

  it('fails closed on NaN, Infinity, negative timestamps, uint32 overflow, and malformed UUIDs', () => {
    const broker = new CredentialVault([key()]);
    const input = sample();
    const token = signDealBookingToken(broker, input, NOW, 300)!;

    // Non-finite or negative nowSeconds must never bypass expiry checks.
    expect(verifyDealBookingToken(token, broker, Number.NaN)).toBeNull();
    expect(verifyDealBookingToken(token, broker, Number.POSITIVE_INFINITY)).toBeNull();
    expect(verifyDealBookingToken(token, broker, Number.NEGATIVE_INFINITY)).toBeNull();
    expect(verifyDealBookingToken(token, broker, -1)).toBeNull();

    // Non-finite, negative, overflowing, or malformed inputs to signDealBookingToken return null cleanly.
    expect(signDealBookingToken(broker, input, Number.NaN, 300)).toBeNull();
    expect(signDealBookingToken(broker, input, NOW, Number.NaN)).toBeNull();
    expect(signDealBookingToken(broker, input, Number.POSITIVE_INFINITY, 300)).toBeNull();
    expect(signDealBookingToken(broker, input, NOW, Number.POSITIVE_INFINITY)).toBeNull();
    expect(signDealBookingToken(broker, input, -1, 300)).toBeNull();
    expect(signDealBookingToken(broker, input, 0xffffffff, 300)).toBeNull();
    expect(signDealBookingToken(broker, { ...input, dealId: 'not-a-uuid' }, NOW, 300)).toBeNull();
  });
});
