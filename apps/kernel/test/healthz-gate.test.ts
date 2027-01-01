// SPDX-License-Identifier: AGPL-3.0-only
// Startup-latched /healthz readiness gate (#14147): when healthzGateReady is on (the standalone api role behind Caddy),
// /healthz returns 503 until initial /readyz checks pass once, then latches 200 in memory so steady-state probes stay
// lightweight with zero DB queries even if the pool later fails.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BlobStore, Runtime } from '@ludy/kernel-runtime';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { pgBossSchemaVersion } from '../src/jobs-schema.ts';

describe('startup-latched /healthz readiness gate (#14147)', () => {
  let emptyMigrationsDir = '';

  beforeAll(() => {
    emptyMigrationsDir = mkdtempSync(join(tmpdir(), 'ludy-healthz-gate-'));
  });

  afterAll(() => {
    rmSync(emptyMigrationsDir, { recursive: true, force: true });
  });

  const makeApp = (options: { healthzGateReady?: boolean; pool: pg.Pool }) => {
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: 'x'.repeat(32),
      AUTH_ISSUER: 'ludy-auth',
      WEB_DIST: '/nonexistent',
      MIGRATIONS_DIR: emptyMigrationsDir,
      AUTH_SESSION_CHECK: 'db',
    });
    const runtime = { installed: () => false, modules: () => [] } as unknown as Runtime;
    return createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: (async () => null) as never,
      pool: options.pool,
      aiEnabled: false,
      ...(options.healthzGateReady !== undefined ? { healthzGateReady: options.healthzGateReady } : {}),
    });
  };

  it('keeps /healthz in-memory 200 without DB queries when healthzGateReady is unset', async () => {
    let connects = 0;
    const pool = {
      connect: async () => {
        connects += 1;
        throw new Error('should not connect');
      },
    } as unknown as pg.Pool;
    const app = makeApp({ pool });
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(connects).toBe(0);
  });

  it('returns 503 on /healthz until initial readiness passes once, then latches 200 with zero steady-state DB queries', async () => {
    let ready = false;
    let connects = 0;
    let poolDownAfterReady = false;
    let releaseConnect: (() => void) | null = null;
    const pool = {
      connect: async () => {
        connects += 1;
        if (releaseConnect) {
          await new Promise<void>((resolve) => {
            const done = releaseConnect;
            releaseConnect = null;
            done?.();
            setTimeout(resolve, 10);
          });
        }
        if (!ready || poolDownAfterReady) throw new Error('db unavailable');
        return {
          query: async (sql: string) => {
            if (sql.includes('schema_migrations')) return { rows: [] };
            if (sql.includes('jobs_schema_version')) return { rows: [{ version: pgBossSchemaVersion() }] };
            if (sql.includes('auth_grants_ready')) return { rows: [{ ok: true }] };
            throw new Error(`unexpected query: ${sql}`);
          },
          release: () => {},
        };
      },
    } as unknown as pg.Pool;

    const app = makeApp({ healthzGateReady: true, pool });

    // Cold start: DB unavailable -> /healthz returns minimal 503 { ok: false } without leaking readiness reasons.
    const cold = await app.request('/healthz');
    expect(cold.status).toBe(503);
    expect(await cold.json()).toEqual({ ok: false });
    expect(connects).toBe(1);

    // Concurrent cold probes share one in-flight readiness check.
    releaseConnect = () => {};
    const [p1, p2] = await Promise.all([app.request('/healthz'), app.request('/healthz')]);
    expect(p1.status).toBe(503);
    expect(p2.status).toBe(503);
    expect(connects).toBe(2);

    // Readiness passes once -> /healthz returns 200 and latches.
    ready = true;
    const warm = await app.request('/healthz');
    expect(warm.status).toBe(200);
    expect(await warm.json()).toEqual({ ok: true });
    const connectsAtLatch = connects;

    // Steady state: even when DB goes down, /healthz remains 200 with zero DB queries while /readyz reflects 503.
    poolDownAfterReady = true;
    const steady = await app.request('/healthz');
    expect(steady.status).toBe(200);
    expect(await steady.json()).toEqual({ ok: true });
    expect(connects).toBe(connectsAtLatch);

    const readyzAfter = await app.request('/readyz');
    expect(readyzAfter.status).toBe(503);
    expect(await readyzAfter.json()).toEqual({ ready: false, reason: 'database' });
  });

  it('latches /healthz when /readyz succeeds first', async () => {
    let connects = 0;
    const pool = {
      connect: async () => {
        connects += 1;
        return {
          query: async (sql: string) => {
            if (sql.includes('schema_migrations')) return { rows: [] };
            if (sql.includes('jobs_schema_version')) return { rows: [{ version: pgBossSchemaVersion() }] };
            if (sql.includes('auth_grants_ready')) return { rows: [{ ok: true }] };
            throw new Error(`unexpected query: ${sql}`);
          },
          release: () => {},
        };
      },
    } as unknown as pg.Pool;

    const app = makeApp({ healthzGateReady: true, pool });
    const r = await app.request('/readyz');
    expect(r.status).toBe(200);
    const h = await app.request('/healthz');
    expect(h.status).toBe(200);
    expect(connects).toBe(1);
  });

  it('expires a stalled cold-start probe after the deadline, destroys the late client, and allows retry', async () => {
    let calls = 0;
    let releasedWithError: boolean | undefined;
    let unblockFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });
    const pool = {
      connect: async () => {
        calls += 1;
        if (calls === 1) {
          await firstBlocked;
          return {
            query: async () => ({ rows: [] }),
            release: (err?: boolean) => {
              releasedWithError = err;
            },
          };
        }
        return {
          query: async (sql: string) => {
            if (sql.includes('schema_migrations')) return { rows: [] };
            if (sql.includes('jobs_schema_version')) return { rows: [{ version: pgBossSchemaVersion() }] };
            if (sql.includes('auth_grants_ready')) return { rows: [{ ok: true }] };
            throw new Error(`unexpected query: ${sql}`);
          },
          release: () => {},
        };
      },
    } as unknown as pg.Pool;

    const app = makeApp({ healthzGateReady: true, pool });
    const timedOut = await app.request('/healthz');
    expect(timedOut.status).toBe(503);
    expect(await timedOut.json()).toEqual({ ok: false });

    // Next probe retries cleanly and latches 200 even before the first stalled client settles.
    const recovered = await app.request('/healthz');
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ok: true });
    expect(calls).toBe(2);

    // Late stalled client is destroyed via release(true) instead of poisoning the pool.
    unblockFirst();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releasedWithError).toBe(true);
  });
});
