// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for MISA eSign 2FA OTP (error code 122) verification flow (#11286, Wave 37D).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MISA_DEVELOPER_GATEWAY_BASE_URL,
  createMisaWeSignAdapter,
  verifyMisaTwoFactorOtpSession,
} from '../src/index.ts';

const DIGEST = createHash('sha256').update('misa-2fa-test-doc').digest('hex');

const GATEWAY_SECRET = JSON.stringify({
  clientId: 'misa-gw-client',
  clientKey: 'misa-gw-secret-do-not-leak',
  username: 'owner@example.com',
  password: 'misa-gw-password-do-not-leak',
  taxCode: '0101234567',
  baseUrl: MISA_DEVELOPER_GATEWAY_BASE_URL,
});

const LEGACY_SECRET = JSON.stringify({
  clientId: 'misa-legacy-client',
  clientKey: 'misa-legacy-secret',
  username: 'owner@example.com',
  password: 'misa-legacy-password',
});

describe('MISA eSign 2FA OTP (122) flow', () => {
  it('completes 2FA OTP on MISA Developer Gateway (/esign/v1/auth/two-factor-auth) and caches remoteSigningAccessToken', async () => {
    const seenUrls: string[] = [];
    const seenAuthHeaders: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      const authRm = headers.get('AuthorizationRM');
      if (authRm) seenAuthHeaders.push(authRm);

      if (url.endsWith('/esign/v1/auth/login-api')) {
        return new Response(
          JSON.stringify({ status: { code: 400, error: true, errorCode: 122 }, data: null }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/esign/v1/auth/two-factor-auth')) {
        expect(headers.get('ClientID')).toBe('misa-gw-client');
        expect(headers.get('ClientSecret')).toBe('misa-gw-secret-do-not-leak');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body.userName).toBe('owner@example.com');
        expect(body.otp).toBe('654321');
        expect(body.taxCode).toBe('0101234567');
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: {
              remoteSigningAccessToken: 'misa-rm-token-after-2fa',
              expiresIn: 3600,
              user: { id: 'misa-user-42' },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/esign/v1/certificates/by-userId')) {
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: [{ keyAlias: 'misa-cert-1', keyStatus: 'ACTIVE', certStatus: 'ACTIVE' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/esign/v1/signing/hash')) {
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: { transactionId: 'misa-tx-after-2fa', status: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const adapter = createMisaWeSignAdapter({ fetch: fetchImpl });
    expect(await adapter.testConnection(GATEWAY_SECRET)).toBe('signing_needs_person');
    expect(await adapter.verifyTwoFactorOtp!(GATEWAY_SECRET, '654321')).toBe('works');

    // Subsequent initiateSign reuses the cached remoteSigningAccessToken without calling login-api again.
    const session = await adapter.initiateSign(GATEWAY_SECRET, {
      idempotencyKey: 'misa-2fa-idem-1',
      digestSha256: DIGEST,
      certRef: 'misa-cert-1',
    });
    expect(session.status).toBe('pending');
    expect(session.externalTxId).toBe('misa-tx-after-2fa');
    expect(seenUrls).toEqual([
      'https://developer.misa.vn/apis/esign/v1/auth/login-api',
      'https://developer.misa.vn/apis/esign/v1/auth/two-factor-auth',
      'https://developer.misa.vn/apis/esign/v1/certificates/by-userId',
      'https://developer.misa.vn/apis/esign/v1/signing/hash',
    ]);
    expect(seenAuthHeaders).toEqual([
      'Bearer misa-rm-token-after-2fa',
      'Bearer misa-rm-token-after-2fa',
    ]);
  });

  it('supports legacy host 2FA endpoint (/api/auth/api/v1/auth/two-factor-auth)', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith('/api/auth/api/v1/auth/two-factor-auth')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Data: { remoteSigningAccessToken: 'legacy-rm-token', userId: 'legacy-u1' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/external/esrm/service/general/api/v1/Certificates/by-userId')) {
        return new Response(
          JSON.stringify({
            Success: true,
            Data: [{ CertAlias: 'legacy-cert', KeyStatus: 'ACTIVE', certStatus: 'ACTIVE' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const adapter = createMisaWeSignAdapter({ fetch: fetchImpl });
    expect(await adapter.verifyTwoFactorOtp!(LEGACY_SECRET, '123456')).toBe('works');
    expect(seenUrls).toEqual([
      'https://esignapp.misa.vn/api/auth/api/v1/auth/two-factor-auth',
      'https://esignapp.misa.vn/external/esrm/service/general/api/v1/Certificates/by-userId',
    ]);
  });

  it('rejects malformed OTP without calling fetch, blocks unsafe URLs, and never leaks secrets', async () => {
    let fetchCalls = 0;
    const neverFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };
    const adapter = createMisaWeSignAdapter({ fetch: neverFetch });
    expect(await adapter.verifyTwoFactorOtp!(GATEWAY_SECRET, '12')).toBe('wrong_credentials');
    expect(fetchCalls).toBe(0);

    const badSecret = JSON.stringify({
      ...JSON.parse(GATEWAY_SECRET),
      baseUrl: 'https://127.0.0.1/apis',
    });
    await expect(adapter.verifyTwoFactorOtp!(badSecret, '123456')).rejects.toMatchObject({
      kind: 'unsafe_url',
    });
    expect(fetchCalls).toBe(0);

    const leakyFetch: typeof fetch = async () => {
      throw new Error('upstream exploded with misa-gw-password-do-not-leak and 998877');
    };
    const leakyAdapter = createMisaWeSignAdapter({ fetch: leakyFetch });
    expect(await leakyAdapter.verifyTwoFactorOtp!(GATEWAY_SECRET, '998877')).toBe('unreachable');
  });

  it('persists verified 2FA sessionToken via verifyMisaTwoFactorOtpSession so a fresh worker adapter signs without re-login', async () => {
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith('/esign/v1/auth/two-factor-auth')) {
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: { remoteSigningAccessToken: 'persisted-rm-token', expiresIn: 3600, user: { id: 'u-99' } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/esign/v1/certificates/by-userId')) {
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: [{ keyAlias: 'misa-cert-99', keyStatus: 'ACTIVE', certStatus: 'ACTIVE' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/esign/v1/signing/hash')) {
        return new Response(
          JSON.stringify({
            status: { code: 200, error: false },
            data: { transactionId: 'misa-tx-cross-proc', status: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const verified = await verifyMisaTwoFactorOtpSession(GATEWAY_SECRET, '654321', { fetch: fetchImpl });
    expect(verified.state).toBe('works');
    expect(verified.updatedSecret).toBeDefined();

    // Brand-new adapter instance (simulating separate worker process) signs directly using persisted token.
    const workerAdapter = createMisaWeSignAdapter({ fetch: fetchImpl });
    const session = await workerAdapter.initiateSign(verified.updatedSecret!, {
      idempotencyKey: 'misa-2fa-cross-proc-1',
      digestSha256: DIGEST,
      certRef: 'misa-cert-99',
    });
    expect(session.status).toBe('pending');
    expect(session.externalTxId).toBe('misa-tx-cross-proc');
    expect(seenUrls).toEqual([
      'https://developer.misa.vn/apis/esign/v1/auth/two-factor-auth',
      'https://developer.misa.vn/apis/esign/v1/certificates/by-userId',
      'https://developer.misa.vn/apis/esign/v1/signing/hash',
    ]);
  });
});
