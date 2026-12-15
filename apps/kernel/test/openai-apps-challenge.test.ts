// SPDX-License-Identifier: AGPL-3.0-only
// OpenAI Apps / Connectors Directory domain verification route (#9027, docs/plan/mcp-directory-submission.md).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';

const BASE = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  WEB_DIST: '/nonexistent',
};

let webDist: string;

beforeAll(async () => {
  webDist = await mkdtemp(join(tmpdir(), 'ludy-openai-challenge-'));
  await writeFile(join(webDist, 'index.html'), '<!doctype html><title>Ludy SPA</title>');
});

afterAll(() => rm(webDist, { recursive: true, force: true }));

function makeApp(env: Record<string, string>) {
  return createHttpApp({
    config: loadConfig({ ...BASE, WEB_DIST: webDist, ...env }),
    runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
    store: {} as BlobStore,
    authenticate: async () => {
      throw new Error('not used');
    },
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
}

describe('OPENAI_APPS_CHALLENGE_TOKEN config', () => {
  it('treats unset, empty, and whitespace-only values as undefined', () => {
    expect(loadConfig({ ...BASE }).OPENAI_APPS_CHALLENGE_TOKEN).toBeUndefined();
    expect(loadConfig({ ...BASE, OPENAI_APPS_CHALLENGE_TOKEN: '' }).OPENAI_APPS_CHALLENGE_TOKEN).toBeUndefined();
    expect(loadConfig({ ...BASE, OPENAI_APPS_CHALLENGE_TOKEN: '   ' }).OPENAI_APPS_CHALLENGE_TOKEN).toBeUndefined();
  });

  it('trims surrounding spaces on a valid single-line printable ASCII token', () => {
    expect(loadConfig({ ...BASE, OPENAI_APPS_CHALLENGE_TOKEN: '  oai-verify_123.ABC+=/  ' }).OPENAI_APPS_CHALLENGE_TOKEN).toBe('oai-verify_123.ABC+=/');
  });

  it('rejects newlines, control characters, non-ASCII characters, and oversized values', () => {
    for (const bad of ['token\nline2', 'token\r\n', 'token\n', '\n', 'token\tvalue', 'token\x00value', 'token\x7fvalue', 'tôken-việt', 'a'.repeat(4097)]) {
      expect(() => loadConfig({ ...BASE, OPENAI_APPS_CHALLENGE_TOKEN: bad }), JSON.stringify(bad)).toThrow(/OPENAI_APPS_CHALLENGE_TOKEN/);
    }
  });
});

describe('/.well-known/openai-apps-challenge', () => {
  it('serves 200 text/plain with cache-control and security headers on GET and HEAD when configured', async () => {
    const token = 'openai-apps-challenge-token-0123456789';
    const app = makeApp({ OPENAI_APPS_CHALLENGE_TOKEN: `  ${token}  ` });

    const getRes = await app.request('/.well-known/openai-apps-challenge');
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(getRes.headers.get('cache-control')).toBe('public, max-age=300');
    expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(getRes.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(getRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(getRes.headers.get('x-request-id')).toBeTruthy();
    expect(await getRes.text()).toBe(token);

    const headRes = await app.request('/.well-known/openai-apps-challenge', { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(headRes.headers.get('content-length')).toBe(String(Buffer.byteLength(token, 'utf8')));
    expect(headRes.headers.get('cache-control')).toBe('public, max-age=300');
    expect(headRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await headRes.text()).toBe('');
  });

  it('returns 404 when unset and never falls through to SPA index.html', async () => {
    const app = makeApp({});

    // Sanity check that the SPA fallback is active for regular routes.
    const spaRes = await app.request('/');
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('Ludy SPA');

    for (const method of ['GET', 'HEAD', 'POST']) {
      const res = await app.request('/.well-known/openai-apps-challenge', { method });
      expect(res.status, method).toBe(404);
      expect(await res.text(), method).not.toContain('Ludy SPA');
    }
  });

  it('returns 405 with Allow: GET, HEAD on unsupported methods when configured', async () => {
    const app = makeApp({ OPENAI_APPS_CHALLENGE_TOKEN: 'openai-apps-challenge-token-0123456789' });

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await app.request('/.well-known/openai-apps-challenge', { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('GET, HEAD');
      expect(res.headers.get('x-content-type-options'), method).toBe('nosniff');
    }
  });
});
