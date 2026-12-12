// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #8431 (owner decision 2026-12-12, #1210):
// POST /api/orgs/:orgId/finance/ly-ops/stream is retired and must return 404.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef',
  AUTH_ISSUER: 'crove-auth',
};

describe('retired finance ly-ops SSE chat endpoint (#8431)', () => {
  it('returns 404 for POST /api/orgs/:orgId/finance/ly-ops/stream even when authenticated and finance is installed', async () => {
    const app = createHttpApp({
      config: loadConfig({ ...BASE_ENV, WEB_DIST: '/nonexistent' }),
      runtime: { installed: () => true, modules: () => ['kernel', 'finance'] } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => ({
        userId: '22222222-2222-4222-8222-222222222222',
        email: 'owner@example.test',
        name: null,
        aal: 'aal1',
        sessionId: '33333333-3333-4333-8333-333333333333',
        mfaAt: null,
      }),
      pool: {} as pg.Pool,
      aiEnabled: true,
    });

    const res = await app.request('/api/orgs/11111111-1111-4111-8111-111111111111/finance/ly-ops/stream', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ message: 'Xem cong no', language: 'vi' }),
    });

    expect(res.status).toBe(404);
  });
});
