// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 35B Slice 102 opt-in BYO Zalo ZNS & SMS OTP / signer push delivery (#10247, Gap A10).
import { describe, expect, it } from 'vitest';
import {
  normalizeVietnamZnsPhone,
  zSignEnvelopePushNoticeInput,
  zSignMessagingSettingsSaveInput,
  zSignPublicOtpRequestInput,
} from '@ludy/kernel-contract';
import { CredentialVault, generateVaultKey, parseVaultKey } from '@ludy/kernel-runtime';
import { SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS, signMessagingMonthKey } from '@ludy/mod-sign';
import { noCredentialBroker } from '../src/credentials.ts';
import { assertWakeHostPublic } from '../src/mcp-wake-setup.ts';
import { SIGN_SMS_WEBHOOK_PROVIDER, sealSignSmsWebhookSecret } from '../src/sign-messaging.ts';

describe('eSign Wave 35B ZNS & BYO SMS messaging (#10247)', () => {
  it('excludes confidential hr_contract and meeting_minutes envelopes', () => {
    expect(SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS.has('hr_contract')).toBe(true);
    expect(SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS.has('meeting_minutes')).toBe(true);
    expect(SIGN_MESSAGING_EXCLUDED_SOURCE_KINDS.has('upload')).toBe(false);
  });

  it('normalizes Vietnamese mobile numbers and rejects non-VN or malformed phones', () => {
    expect(normalizeVietnamZnsPhone('0901 234 567')).toBe('84901234567');
    expect(normalizeVietnamZnsPhone('+84 98-765-4321')).toBe('84987654321');
    expect(normalizeVietnamZnsPhone('84351234567')).toBe('84351234567');
    expect(normalizeVietnamZnsPhone('0123456789')).toBeNull();
    expect(normalizeVietnamZnsPhone('+14155551234')).toBeNull();
  });

  it('computes monthKey in Asia/Ho_Chi_Minh timezone', () => {
    // 2026-12-31T18:30:00Z is 2027-01-01 01:30 in Asia/Ho_Chi_Minh (+07:00).
    expect(signMessagingMonthKey(new Date('2026-12-31T18:30:00.000Z'))).toBe('2027-01');
    expect(signMessagingMonthKey(new Date('2026-12-15T10:00:00.000Z'))).toBe('2026-12');
  });

  it('seals BYO SMS webhook secrets via CredentialBroker and refuses unconfigured broker', () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    expect(() => sealSignSmsWebhookSecret(noCredentialBroker, orgId, 'super-secret-value')).toThrow(
      /CREDENTIAL_KEY/,
    );

    const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);
    const sealed = sealSignSmsWebhookSecret(broker, orgId, 'my-sms-secret-9876');
    expect(sealed.keyId.length).toBeGreaterThan(0);
    expect(sealed.hint).toBe('sms_****9876');
    expect(sealed.envelopeBase64).not.toContain('my-sms-secret-9876');

    const opened = broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelopeBase64, 'base64') },
      { orgId, provider: SIGN_SMS_WEBHOOK_PROVIDER, externalAccountId: orgId },
    );
    expect(opened).toBe('my-sms-secret-9876');
  });

  it('rejects private/loopback SSRF URLs for BYO SMS webhooks via assertWakeHostPublic', async () => {
    await expect(assertWakeHostPublic('https://127.0.0.1/sms')).rejects.toThrow();
    await expect(assertWakeHostPublic('https://10.0.0.5/sms')).rejects.toThrow();
    await expect(assertWakeHostPublic('http://sms.example.com/hook')).rejects.toThrow();
  });

  it('validates backward-compatible public OTP request input and push notice contracts', () => {
    const token = 'A'.repeat(43);
    expect(zSignPublicOtpRequestInput.safeParse({ token }).success).toBe(true);
    expect(zSignPublicOtpRequestInput.safeParse({ token, channel: 'email' }).success).toBe(true);
    expect(zSignPublicOtpRequestInput.safeParse({ token, channel: 'zns' }).success).toBe(true);
    expect(zSignPublicOtpRequestInput.safeParse({ token, channel: 'sms' }).success).toBe(true);
    expect(zSignPublicOtpRequestInput.safeParse({ token, channel: 'whatsapp' }).success).toBe(false);

    expect(
      zSignMessagingSettingsSaveInput.safeParse({
        znsEnabled: false,
        smsEnabled: false,
        znsUnitCostVnd: '0.0000',
        znsMonthlyCapVnd: '0.0000',
        smsMonthlyCap: 0,
      }).success,
    ).toBe(true);

    expect(
      zSignEnvelopePushNoticeInput.safeParse({
        envelopeId: '00000000-0000-4000-8000-000000000010',
        signerId: '00000000-0000-4000-8000-000000000020',
        channel: 'zns',
        kind: 'invite',
        pdplConsentConfirmed: true,
      }).success,
    ).toBe(true);
  });
});
