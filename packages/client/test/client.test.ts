// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adaptKernelProblemResponse,
  createLudyClient,
  isAccountNotAllowed,
  isMfaRequired,
  isOrgAccessRevoked,
  isServerRefusal,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
} from '../src/index.ts';

afterEach(() => vi.unstubAllGlobals());

describe('requestHeaders', () => {
  it('sends the bearer token and the org, each only when there is one', () => {
    expect(requestHeaders('t', 'acme')).toEqual({ authorization: 'Bearer t', 'x-ludy-org': 'acme' });
    expect(requestHeaders(null, null)).toEqual({});
    expect(requestHeaders('t', null)).toEqual({ authorization: 'Bearer t' });
  });
});

describe('createLudyClient', () => {
  it('calls the kernel\'s RPC path at the given origin, asking for the headers on every request', async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal('fetch', async (request: Request) => {
      seen.push({ url: request.url, authorization: request.headers.get('authorization') });
      return new Response(JSON.stringify({ code: 'UNAUTHENTICATED', status: 401, message: 'no' }), { status: 401, headers: { 'content-type': 'application/json' } });
    });
    let n = 0;
    const client = createLudyClient({ origin: 'https://api.example.test', headers: () => requestHeaders(`token-${(n += 1)}`, null) });
    await expect(client.me.get()).rejects.toBeTruthy();
    await expect(client.me.get()).rejects.toBeTruthy();
    expect(seen.map((s) => s.url)).toEqual(['https://api.example.test/api/rpc/me/get', 'https://api.example.test/api/rpc/me/get']);
    expect(seen.map((s) => s.authorization)).toEqual(['Bearer token-1', 'Bearer token-2']);
  });

  it('preserves plain kernel problem() error codes such as ACCOUNT_NOT_ALLOWED across /api/rpc/* (#13412)', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({ code: 'ACCOUNT_NOT_ALLOWED', message: 'Tài khoản này chưa được phép dùng hệ thống này' }),
        { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } },
      ),
    );
    const client = createLudyClient({ origin: 'https://api.example.test', headers: () => requestHeaders('t', null) });
    let caught: unknown = null;
    try {
      await client.me.get();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: 'ACCOUNT_NOT_ALLOWED',
      status: 403,
      message: 'Tài khoản này chưa được phép dùng hệ thống này',
    });
    expect(isAccountNotAllowed(caught)).toBe(true);
    expect(isServerRefusal(caught)).toBe(true);
    expect(isUnauthenticated(caught)).toBe(false);
  });

  it('preserves other middleware problem() codes (401 UNAUTHENTICATED, 429 RATE_LIMITED with data, 404 without message)', async () => {
    const cases = [
      { status: 401, body: { code: 'UNAUTHENTICATED', message: 'Chưa đăng nhập' }, expectData: undefined },
      { status: 429, body: { code: 'RATE_LIMITED', message: 'Quá nhiều yêu cầu', data: { rule: 'global' } }, expectData: { rule: 'global' } },
      { status: 404, body: { code: 'NOT_FOUND' }, expectData: undefined },
    ] as const;

    for (const c of cases) {
      const client = createLudyClient({
        origin: 'https://api.example.test',
        headers: () => ({}),
        fetch: async () =>
          new Response(JSON.stringify(c.body), {
            status: c.status,
            headers: { 'content-type': 'application/json' },
          }),
      });
      let caught: unknown = null;
      try {
        await client.me.get();
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: c.body.code,
        status: c.status,
        ...(c.expectData !== undefined ? { data: c.expectData } : {}),
      });
    }
  });

  it('leaves genuine oRPC error envelopes, 200 OK responses, and non-JSON/codeless responses intact', async () => {
    // Genuine oRPC error envelope passes through untouched.
    const orpcClient = createLudyClient({
      origin: 'https://api.example.test',
      headers: () => ({}),
      fetch: async () =>
        new Response(
          JSON.stringify({ json: { defined: false, code: 'NOT_A_MEMBER', status: 403, message: 'Không thuộc tổ chức' } }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        ),
    });
    await expect(orpcClient.me.get()).rejects.toMatchObject({
      code: 'NOT_A_MEMBER',
      status: 403,
      message: 'Không thuộc tổ chức',
    });

    // Non-JSON 502 and codeless JSON fall back cleanly without crashing the adapter.
    const html502 = new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
    expect(await adaptKernelProblemResponse(html502)).toBe(html502);

    const codeless400 = new Response(JSON.stringify({ error: 'bad' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
    expect(await adaptKernelProblemResponse(codeless400)).toBe(codeless400);

    // 200 OK response passes through untouched.
    const ok200 = new Response(JSON.stringify({ json: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
    expect(await adaptKernelProblemResponse(ok200)).toBe(ok200);
  });
});

describe('kernel refusals', () => {
  it('recognizes the codes by their code and status', () => {
    expect(isAccountNotAllowed({ code: 'ACCOUNT_NOT_ALLOWED' })).toBe(true);
    expect(isAccountNotAllowed({ code: 'FORBIDDEN', status: 403 })).toBe(false);
    expect(isAccountNotAllowed(null)).toBe(false);
    expect(isMfaRequired({ code: 'MFA_REQUIRED' })).toBe(true);
    expect(isStepUpRequired({ code: 'STEP_UP_REQUIRED' })).toBe(true);
    expect(isOrgAccessRevoked({ code: 'SESSION_REVOKED_IN_ORG' })).toBe(true);
    expect(isServerRefusal({ status: 403 })).toBe(true);
    expect(isServerRefusal({ status: 500 })).toBe(false);
    expect(isServerRefusal(null)).toBe(false);
  });

  it('calls a session dead on 401 or an unauthenticated code, but not when a second factor or an org revoke is the reason', () => {
    expect(isUnauthenticated({ status: 401 })).toBe(true);
    expect(isUnauthenticated({ code: 'UNAUTHORIZED' })).toBe(true);
    expect(isUnauthenticated({ status: 401, code: 'MFA_REQUIRED' })).toBe(false);
    expect(isUnauthenticated({ status: 401, code: 'SESSION_REVOKED_IN_ORG' })).toBe(false);
    expect(isUnauthenticated({ status: 500 })).toBe(false);
    expect(isUnauthenticated(undefined)).toBe(false);
  });
});
