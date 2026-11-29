// SPDX-License-Identifier: AGPL-3.0-only
// Unit checks for #4869: bookingManageView pre-validates BOOKING_MANAGE_TOKEN before touching the database, and
// publicPageAllowed uses Runtime.appEntitled after public_page_org without running a redundant org_app_on query.
import { PostgresQueryCompiler } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { Db } from '@ludy/db';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { crmQueries } from '@ludy/mod-crm';
import { bookingManageView } from '../src/booking-page.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { publicPageAllowed } from '../src/public-page-gate.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const VALID_MANAGE_TOKEN = `${'a'.repeat(32)}.0.${'b'.repeat(32)}`;
const compiler = new PostgresQueryCompiler();

describe('bookingManageView manage-token pre-validation and publicPageAllowed gate (#4869)', () => {
  it('returns null from bookingManageView and 404 from HTTP for malformed manage tokens or NUL bytes without querying DB', async () => {
    const orgless = vi.fn(async () => {
      throw new Error('database must not be called for malformed manage token');
    });
    const rt = { orgless } as unknown as Runtime;
    const http = createHttpApp({
      config: loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: 'x'.repeat(32),
        AUTH_ISSUER: 'ludy-auth',
        WEB_DIST: '/nonexistent',
      }),
      runtime: { installed: () => true, modules: () => ['kernel', 'crm'], appOn: async () => true, appEntitled: async () => true, orgless } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
    });

    const badSingleKeyPayloads = [
      { manage: '' },
      { manage: 'short' },
      { manage: 'bad-mac-token' },
      { manage: `${VALID_MANAGE_TOKEN}\u0000` },
      { manage: `${'a'.repeat(32)}.0.${'b'.repeat(31)}z` },
      { manage: `${'a'.repeat(32)}.1234567890.${'b'.repeat(32)}` },
      { manage: 123 },
    ];

    await expect(bookingManageView(rt, 'cong-ty', 'tu-van', { manage: VALID_MANAGE_TOKEN, extra: '1' })).resolves.toBeNull();
    for (const payload of badSingleKeyPayloads) {
      await expect(bookingManageView(rt, 'cong-ty', 'tu-van', payload)).resolves.toBeNull();
      const res = await http.request('/api/booking/cong-ty/tu-van', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ code: 'BOOKING_LINK_NOT_FOUND', message: 'Liên kết này không còn dùng được' });
    }
    expect(orgless).not.toHaveBeenCalled();
  });

  it('skips the redundant org_app_on SQL query in publicPageAllowed while preserving installed and entitlement checks', async () => {
    const executedSql: string[] = [];
    const fakeDb = {
      getExecutor: () => ({
        compileQuery: (node: Parameters<PostgresQueryCompiler['compileQuery']>[0], queryId: Parameters<PostgresQueryCompiler['compileQuery']>[1]) => compiler.compileQuery(node, queryId),
        executeQuery: async (compiled: { sql: string }) => {
          executedSql.push(compiled.sql);
          if (compiled.sql.includes('public_page_org')) {
            return { rows: [{ org_id: ORG_ID }] };
          }
          throw new Error(`unexpected SQL query: ${compiled.sql}`);
        },
        transformQuery: (node: unknown) => node,
      }),
    } as unknown as Db;

    let entitledModules: string[] = ['crm'];
    const runtime = new Runtime(fakeDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => entitledModules,
    }).register({ queries: [...crmQueries] });

    await expect(publicPageAllowed(runtime, { module: 'crm', kind: 'booking_page' }, 'cong-ty/tu-van')).resolves.toBe(true);
    expect(executedSql).toHaveLength(1);
    expect(executedSql[0]).toContain('ludy_crm.public_page_org');
    expect(executedSql.some((s) => s.includes('org_app_on'))).toBe(false);

    // Unentitled org returns false without querying org_app_on.
    entitledModules = [];
    const unentitledRuntime = new Runtime(fakeDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => entitledModules,
    }).register({ queries: [...crmQueries] });
    executedSql.length = 0;
    await expect(publicPageAllowed(unentitledRuntime, { module: 'crm', kind: 'booking_page' }, 'cong-ty/tu-van')).resolves.toBe(false);
    expect(executedSql).toHaveLength(1);
    expect(executedSql.some((s) => s.includes('org_app_on'))).toBe(false);

    // Uninstalled module returns false from appEntitled.
    await expect(runtime.appEntitled(ORG_ID, 'social')).resolves.toBe(false);
    expect(executedSql).toHaveLength(1);
  });
});
