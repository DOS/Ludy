// SPDX-License-Identifier: AGPL-3.0-only
import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CALLBACK_PATH, startLoopback, validateDoneRedirectBase, type LoopbackListener } from '../src/loopback.ts';

const CODE = `crc_${'a'.repeat(43)}`;
let listener: LoopbackListener | null = null;
afterEach(() => listener?.close());

// A raw request, so the Host header can be chosen.
function get(uri: string, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<number> {
  const url = new URL(uri);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, method, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('startLoopback', () => {
  it('listens on 127.0.0.1 only and answers the right state once with the code and org', async () => {
    listener = await startLoopback({ state: 'state-1' });
    expect(listener.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ludy-desktop\/callback$/);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-1`)).toBe(200);
    expect(await listener.result).toEqual({ code: CODE, org: 'acme' });
    // Single use: the listener is gone.
    await expect(get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-1`)).rejects.toThrow();
  });

  it('refuses a wrong state, a wrong path, a wrong method and a rebound Host without ending the wait', async () => {
    listener = await startLoopback({ state: 'state-2' });
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=other`)).toBe(400);
    expect(await get(listener.redirectUri, `/other?code=${CODE}&org=acme&state=state-2`)).toBe(404);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-2`, {}, 'POST')).toBe(404);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-2`, { host: 'evil.example:80' })).toBe(400);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=bad&org=acme&state=state-2`)).toBe(400);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=a%20b&state=state-2`)).toBe(400);
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-2`)).toBe(200);
    expect(await listener.result).toEqual({ code: CODE, org: 'acme' });
  });

  it('reports a refusal from the sign-in page', async () => {
    listener = await startLoopback({ state: 'state-3' });
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?error=access_denied&state=state-3`)).toBe(200);
    expect(await listener.result).toEqual({ error: 'access_denied' });
  });

  it('gives up after the timeout and closes when cancelled', async () => {
    let fire: () => void = () => {};
    listener = await startLoopback({ state: 's', setTimer: (cb) => { fire = cb; return 1; }, clearTimer: () => undefined });
    fire();
    expect(await listener.result).toEqual({ error: 'timeout' });
    const other = await startLoopback({ state: 's' });
    other.close();
    expect(await other.result).toEqual({ error: 'closed' });
  });

  it('answers HTTP 400 invalid on a malformed request target without crashing the listener', async () => {
    listener = await startLoopback({ state: 'state-malformed' });
    const url = new URL(listener.redirectUri);
    const status = await new Promise<number>((resolve, reject) => {
      const socket = connect({ host: url.hostname, port: Number(url.port) }, () => {
        socket.write(`GET //[::1 HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
      });
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('utf8');
      });
      socket.on('end', () => {
        const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(raw);
        resolve(match ? Number(match[1]) : 0);
      });
      socket.on('error', reject);
    });
    expect(status).toBe(400);
    // Listener remains alive and accepts the valid callback afterwards.
    expect(await get(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-malformed`)).toBe(200);
    expect(await listener.result).toEqual({ code: CODE, org: 'acme' });
  });

  it('renders styled Ludy fallback HTML with strict script-blocking CSP and supports 303 redirect to validated /connect/done (#8612)', async () => {
    expect(validateDoneRedirectBase('https://app.ludy.vn/connect/done')).toBe('https://app.ludy.vn/connect/done');
    expect(validateDoneRedirectBase('http://127.0.0.1:3000/connect/done')).toBe('http://127.0.0.1:3000/connect/done');
    expect(validateDoneRedirectBase('http://evil.example/connect/done')).toBeNull();
    expect(validateDoneRedirectBase('https://app.ludy.vn/other')).toBeNull();
    expect(validateDoneRedirectBase('https://user@example.com/connect/done')).toBeNull();
    expect(validateDoneRedirectBase('https://app.ludy.vn/connect/done?x=1')).toBeNull();

    const inspectGet = (uri: string, path: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> => {
      const url = new URL(uri);
      return new Promise((resolve, reject) => {
        const req = request({ host: url.hostname, port: url.port, path, method: 'GET' }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
      });
    };

    // 1. Without doneRedirectBase: renders styled Ludy fallback card with default-src 'none' + style-src 'unsafe-inline'.
    listener = await startLoopback({ state: 'state-styled' });
    const styled = await inspectGet(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-styled`);
    expect(styled.status).toBe(200);
    expect(styled.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(styled.body).toContain('<style>');
    expect(styled.body).toContain('Ludy Desktop');
    expect(await listener.result).toEqual({ code: CODE, org: 'acme' });

    // 2. With validated doneRedirectBase: redirects 303 to /connect/done?client=desktop&status=ok (no code in Location!).
    listener = await startLoopback({ state: 'state-redirect', doneRedirectBase: 'https://app.ludy.vn/connect/done' });
    const redirected = await inspectGet(listener.redirectUri, `${CALLBACK_PATH}?code=${CODE}&org=acme&state=state-redirect`);
    expect(redirected.status).toBe(303);
    expect(redirected.headers.location).toBe('https://app.ludy.vn/connect/done?client=desktop&status=ok');
    expect(redirected.headers['referrer-policy']).toBe('no-referrer');
    expect(await listener.result).toEqual({ code: CODE, org: 'acme' });

    // 3. Denied callback also redirects cleanly to status=denied.
    listener = await startLoopback({ state: 'state-denied', doneRedirectBase: 'https://app.ludy.vn/connect/done' });
    const denied = await inspectGet(listener.redirectUri, `${CALLBACK_PATH}?error=access_denied&state=state-denied`);
    expect(denied.status).toBe(303);
    expect(denied.headers.location).toBe('https://app.ludy.vn/connect/done?client=desktop&status=denied');
    expect(await listener.result).toEqual({ error: 'access_denied' });
  });
});
