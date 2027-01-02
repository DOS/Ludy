import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompiledQuery, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type QueryResult } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ORG_NOT_OFFBOARDING, type OrgExportView } from '@ludy/kernel';
import type { Db } from '@ludy/db';
import { DIRECT_UPLOAD_MAX_BYTES, MAX_UPLOAD_BYTES, ORG_HEADER } from '@ludy/kernel-contract';
import {
  BlobConflictError,
  BlobNotFoundError,
  BlobStoreAccessError,
  DomainError,
  LocalDiskStore,
  inboundKey,
  newInboundBlobId,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { assertExportKey, assertSplitRoles, extractConcurrency, loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { secretMatches } from '../src/inbound.ts';
import { buildZip } from '../../extract/test/zip-fixture.ts';

const SECRET = 'x'.repeat(32);
const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url));

describe('configuration guards', () => {
  const base = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth' };

  // #7253, #7274 N4: the bytes an org's members may upload in 24 hours, in megabytes (bounded so byte amounts fit numeric(20, 6)).
  it('reads the org upload cap in megabytes, 10 GB by default, and refuses values outside 1..95367431', () => {
    expect(loadConfig(base).ORG_LIMIT_UPLOAD_MB_PER_DAY).toBe(10_240);
    expect(loadConfig({ ...base, ORG_LIMIT_UPLOAD_MB_PER_DAY: '512' }).ORG_LIMIT_UPLOAD_MB_PER_DAY).toBe(512);
    expect(loadConfig({ ...base, ORG_LIMIT_UPLOAD_MB_PER_DAY: '95367431' }).ORG_LIMIT_UPLOAD_MB_PER_DAY).toBe(95_367_431);
    for (const bad of ['0', '-1', '1.5', 'abc', '95367432', '99999999', '100000000']) {
      expect(() => loadConfig({ ...base, ORG_LIMIT_UPLOAD_MB_PER_DAY: bad })).toThrow();
    }
  });

  it('refuses a short JWT secret', () => {
    expect(() => loadConfig({ ...base, AUTH_JWT_SECRET: 'short' })).toThrow(/32 characters/);
  });

  // #1214: the previous inbound secret of a rotation follows the current one's rules, and the errors carry neither value.
  it('takes a previous inbound secret only with a current one, as long, different and not a sample value', () => {
    const current = 'c'.repeat(32);
    const previous = 'p'.repeat(32);
    expect(loadConfig({ ...base, INBOUND_SECRET: current, INBOUND_SECRET_PREVIOUS: previous }).INBOUND_SECRET_PREVIOUS).toBe(previous);
    expect(loadConfig({ ...base, INBOUND_SECRET: current, INBOUND_SECRET_PREVIOUS: '' }).INBOUND_SECRET_PREVIOUS).toBeUndefined();
    const refusal = (env: Record<string, string>) => {
      try {
        loadConfig({ ...base, ...env });
      } catch (error) {
        const message = (error as Error).message;
        expect(message).not.toContain(current);
        expect(message).not.toContain(previous);
        return message;
      }
      return null;
    };
    expect(refusal({ INBOUND_SECRET_PREVIOUS: previous })).toBe('INBOUND_SECRET_PREVIOUS is set without INBOUND_SECRET');
    expect(refusal({ INBOUND_SECRET: current, INBOUND_SECRET_PREVIOUS: 'p'.repeat(31) })).toBe('INBOUND_SECRET_PREVIOUS must be at least 32 characters');
    expect(refusal({ INBOUND_SECRET: current, INBOUND_SECRET_PREVIOUS: current })).toBe('INBOUND_SECRET_PREVIOUS must differ from INBOUND_SECRET');
    expect(refusal({ INBOUND_SECRET: current, INBOUND_SECRET_PREVIOUS: 'change-me-to-a-long-random-string-0123456789' })).toBe('INBOUND_SECRET_PREVIOUS still has a sample value');
  });

  it('allows sample secrets and autoconfirm on localhost only', () => {
    const local = { ...base, AUTH_JWT_SECRET: 'local-only-jwt-secret-change-me-0123456789', AUTH_AUTOCONFIRM: 'true' };
    expect(() => loadConfig(local)).not.toThrow();
    expect(() => loadConfig({ ...local, PUBLIC_URL: 'https://books.example.com' })).toThrow(/sample value/);
    expect(() => loadConfig({ ...base, AUTH_AUTOCONFIRM: 'true', PUBLIC_URL: 'https://books.example.com' })).toThrow(/AUTH_AUTOCONFIRM/);
    // The sandbox bank feed (ADR-0039): made-up bank lines, never on a deployment others reach.
    expect(() => loadConfig({ ...base, BANK_FEED_SANDBOX: 'true' })).not.toThrow();
    expect(() => loadConfig({ ...base, BANK_FEED_SANDBOX: 'true', PUBLIC_URL: 'https://books.example.com' })).toThrow(/BANK_FEED_SANDBOX/);
    // The Tingee bank feed (ADR-0039, #2045): off by default; it seals each org's credential, so it needs the credential key; its UAT host is for the UAT run, never a public deployment.
    expect(loadConfig({ ...base }).BANK_FEED_TINGEE).toBe('false');
    expect(() => loadConfig({ ...base, BANK_FEED_TINGEE: 'true' })).toThrow(/CREDENTIAL_KEY/);
    expect(() => loadConfig({ ...base, BANK_FEED_TINGEE: 'true', CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64') })).not.toThrow();
    expect(() => loadConfig({ ...base, BANK_FEED_TINGEE_UAT: 'true' })).toThrow(/BANK_FEED_TINGEE_UAT/);
    const tingee = { ...base, BANK_FEED_TINGEE: 'true', BANK_FEED_TINGEE_UAT: 'true', CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64') };
    expect(() => loadConfig(tingee)).not.toThrow();
    expect(() => loadConfig({ ...tingee, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' })).toThrow(/BANK_FEED_TINGEE_UAT/);
    // The SePay bank feed (S2 of #5492): off by default; it seals each org's token, so it needs the credential key; its sandbox host is for the UAT run, never a public deployment.
    expect(loadConfig({ ...base }).BANK_FEED_SEPAY).toBe('false');
    expect(() => loadConfig({ ...base, BANK_FEED_SEPAY: 'true' })).toThrow(/CREDENTIAL_KEY/);
    expect(() => loadConfig({ ...base, BANK_FEED_SEPAY: 'true', CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64') })).not.toThrow();
    expect(() => loadConfig({ ...base, BANK_FEED_SEPAY_SANDBOX: 'true' })).toThrow(/BANK_FEED_SEPAY_SANDBOX/);
    const sepay = { ...base, BANK_FEED_SEPAY: 'true', BANK_FEED_SEPAY_SANDBOX: 'true', CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64') };
    expect(() => loadConfig(sepay)).not.toThrow();
    expect(() => loadConfig({ ...sepay, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' })).toThrow(/BANK_FEED_SEPAY_SANDBOX/);
    // The sandbox ad platform (ADR-0040): made-up ad spend next to the real books, never on a deployment others reach that
    // runs the ads module. Unset, it is off on a public URL.
    const publicUrl = { PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(() => loadConfig({ ...base, ADS_SANDBOX: 'true' })).not.toThrow();
    expect(() => loadConfig({ ...base, ADS_SANDBOX: 'true', PUBLIC_URL: 'https://books.example.com' })).toThrow(/ADS_SANDBOX/);
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'true', LUDY_MODULES: 'finance,ads' })).toThrow(/ADS_SANDBOX/);
    // The sandbox e-invoice provider (ADR-0044 point 8, #2502): it issues made-up sales invoices into the books, so a deployment others reach that runs the finance module
    // does not set it to true, or leaves the module out.
    // Left out, it is on for a local URL and off for a public one.
    expect(loadConfig({ ...base }).EINVOICE_SANDBOX).toBe('true');
    expect(loadConfig({ ...base, ...publicUrl }).EINVOICE_SANDBOX).toBe('false');
    expect(() => loadConfig({ ...base, EINVOICE_SANDBOX: 'true' })).not.toThrow();
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'false', EINVOICE_SANDBOX: 'true' })).toThrow(/EINVOICE_SANDBOX/);
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'false', EINVOICE_SANDBOX: 'true', LUDY_MODULES: 'finance' })).toThrow(/EINVOICE_SANDBOX/);
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'false', EINVOICE_SANDBOX: 'true', LUDY_MODULES: 'social' })).not.toThrow();
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'false', EINVOICE_SANDBOX: 'false' })).not.toThrow();
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'false' })).not.toThrow();
    expect(() => loadConfig({ ...base, ...publicUrl, ADS_SANDBOX: 'true', EINVOICE_SANDBOX: 'false', LUDY_MODULES: 'finance' })).not.toThrow();
    expect(() => loadConfig({ ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1', EINVOICE_SANDBOX: 'false' })).not.toThrow();
  });

  // The pilot v0.3.0 deploy failed with "crove-api is unhealthy": compose handed the API EINVOICE_SANDBOX=true and ADS_SANDBOX=true
  // for an unset one, which a public deployment with finance and ads refuses at boot. Compose now passes them through empty.
  it('boots on a public PUBLIC_URL with finance and ads on and the compose defaults (empty sandbox switches)', () => {
    const publicUrl = { PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    const composeDefaults = { EINVOICE_SANDBOX: '', ADS_SANDBOX: '', BANK_FEED_SANDBOX: 'false', CHANNEL_SANDBOX: 'true', LUDY_MODULES: 'finance,ads' };
    const config = loadConfig({ ...base, ...publicUrl, ...composeDefaults });
    expect(config.EINVOICE_SANDBOX).toBe('false');
    expect(config.ADS_SANDBOX).toBe('false');
    // An empty value on a local URL keeps the development defaults.
    const local = loadConfig({ ...base, ...composeDefaults });
    expect(local.EINVOICE_SANDBOX).toBe('true');
    expect(local.ADS_SANDBOX).toBe('true');
  });

  // #2118: docker-compose.yml falls back to published passwords for an unset one; on a public URL the kernel refuses them.
  it('refuses a sample database password on a public PUBLIC_URL, naming the setting and never the value', () => {
    const publicBase = { ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    const sample = (name: string, password: string) => ({ ...publicBase, [name]: `postgres://ludy_x:${password}@db:5432/postgres` });
    for (const name of ['DATABASE_URL', 'WORKER_DATABASE_URL', 'ADMIN_DATABASE_URL', 'DATABASE_LISTEN_URL']) {
      for (const password of ['local-app-password', 'local-worker-password', 'local-postgres-password', 'change-me-app', 'my-Change-Me-pass', '%63hange-me-worker', 'change%2Dme-app']) {
        let message = '';
        try {
          loadConfig(sample(name, password));
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message, `${name} ${password}`).toContain(`${name} carries a database password shipped in .env.example or docker-compose.yml`);
        expect(message).not.toContain(password);
      }
      expect(() => loadConfig(sample(name, 'r4nd0m-Pa55-0123456789abcdef'))).not.toThrow();
    }
    // The password may also come as a query parameter, which node-postgres reads.
    expect(() => loadConfig({ ...publicBase, DATABASE_URL: 'postgres://ludy_app@db:5432/postgres?password=local-app-password' })).toThrow(/DATABASE_URL carries a database password/);
    // Locally the compose fallbacks are the documented default.
    expect(() => loadConfig({ ...base, DATABASE_URL: 'postgres://ludy_app:local-app-password@db:5432/postgres' })).not.toThrow();
    expect(() => loadConfig({ ...base, PUBLIC_URL: 'http://localhost:8080', DATABASE_URL: 'postgres://ludy_app:local-app-password@db:5432/postgres' })).not.toThrow();
    // No password in the URL, or no URL at all (the connection fails on its own later), is not a sample password.
    expect(() => loadConfig({ ...publicBase, DATABASE_URL: 'postgres://localhost/x' })).not.toThrow();
  });

  // #2118: a missing compose.pilot.yml or a stray profile must not silently run the API on the worker's login.
  it('starts the all role on a public PUBLIC_URL only with LUDY_ALLOW_ALL_IN_ONE=true', () => {
    const publicConfig = (extra: Record<string, string> = {}) => loadConfig({ ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1', ...extra });
    expect(() => assertSplitRoles(publicConfig(), 'all')).toThrow(/LUDY_ALLOW_ALL_IN_ONE=true/);
    expect(() => assertSplitRoles(publicConfig({ LUDY_ALLOW_ALL_IN_ONE: 'false' }), 'all')).toThrow(/separate processes/);
    expect(() => assertSplitRoles(publicConfig({ LUDY_ALLOW_ALL_IN_ONE: '' }), 'all')).toThrow(/separate processes/);
    expect(() => assertSplitRoles(publicConfig({ CROVE_ALLOW_ALL_IN_ONE: 'true' }), 'all')).toThrow(/separate processes/);
    expect(() => assertSplitRoles(publicConfig({ LUDY_ALLOW_ALL_IN_ONE: 'true' }), 'all')).not.toThrow();
    for (const role of ['api', 'worker'] as const) expect(() => assertSplitRoles(publicConfig(), role)).not.toThrow();
    // A laptop needs no opt-in.
    expect(() => assertSplitRoles(loadConfig(base), 'all')).not.toThrow();
    expect(() => loadConfig({ ...base, LUDY_ALLOW_ALL_IN_ONE: 'yes' })).toThrow(/LUDY_ALLOW_ALL_IN_ONE/);
  });

  // #2133: keeping the worker's all-org login out of the API does not rest on how the container was composed.
  it('refuses the api role on a public PUBLIC_URL when it holds WORKER_DATABASE_URL, and only then', () => {
    const worker = { WORKER_DATABASE_URL: 'postgres://ludy_worker:worker-ref@db:5432/postgres' };
    const publicConfig = (extra: Record<string, string> = {}) => loadConfig({ ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1', ...extra });
    expect(() => assertSplitRoles(publicConfig(worker), 'api')).toThrow(/api role must not hold WORKER_DATABASE_URL/);
    // The message names the setting and never its value.
    expect(() => assertSplitRoles(publicConfig(worker), 'api')).not.toThrow(/worker-ref/);
    // Without it, and for the worker (which needs it), nothing is refused; an empty value (a compose `${VAR:-}`) is unset.
    expect(() => assertSplitRoles(publicConfig(), 'api')).not.toThrow();
    expect(() => assertSplitRoles(publicConfig({ WORKER_DATABASE_URL: '' }), 'api')).not.toThrow();
    expect(() => assertSplitRoles(publicConfig(worker), 'worker')).not.toThrow();
    // The all role has it by design (the opt-in above governs it); a laptop's api may hold it.
    expect(() => assertSplitRoles(publicConfig({ ...worker, LUDY_ALLOW_ALL_IN_ONE: 'true' }), 'all')).not.toThrow();
    expect(() => assertSplitRoles(loadConfig({ ...base, ...worker }), 'api')).not.toThrow();
    expect(() => assertSplitRoles(loadConfig({ ...base, ...worker, PUBLIC_URL: 'http://127.0.0.1:8080' }), 'api')).not.toThrow();
  });

  // #2162: the other logins the API must not hold on a public PUBLIC_URL: the postgres login, and a DATABASE_URL or LISTEN connection on the worker's or postgres login.
  it('refuses the api role on a public PUBLIC_URL when it holds the admin login, or a DATABASE_URL / LISTEN url on the worker or postgres login, and only then', () => {
    const publicConfig = (extra: Record<string, string> = {}) => loadConfig({ ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1', ...extra });
    const admin = { ADMIN_DATABASE_URL: 'postgres://postgres:admin-ref@db:5432/postgres' };
    const dbPostgres = { DATABASE_URL: 'postgres://postgres:db-pg-ref@db:5432/postgres' };
    const dbPostgresQuery = { DATABASE_URL: 'postgres://db:5432/postgres?user=postgres&password=db-pgq-ref' };
    const dbOverrideQuery = { DATABASE_URL: 'postgres://ludy_app:db-ov-ref@db:5432/postgres?user=postgres' };
    const dbDuplicateQuery = { DATABASE_URL: 'postgres://ludy_app:db-dup-ref@db:5432/postgres?user=ludy_app&user=postgres' };
    const dbDuplicateWorker = { DATABASE_URL: 'postgres://ludy_app:db-dupw-ref@db:5432/postgres?user=ludy_app&user=ludy_worker' };
    const dbEncodedPostgres = { DATABASE_URL: 'postgres://%70ostgres:db-enc-ref@db:5432/postgres' };
    const dbSchemeless = { DATABASE_URL: 'postgres?user=postgres&host=db&password=db-rel-ref' };
    const dbUnixSocket = { DATABASE_URL: 'postgres://postgres:db-sock-ref@/postgres?host=/var/run/postgresql' };
    const dbInvalid = { DATABASE_URL: 'postgres://ludy_app:db-bad-ref@:5432/postgres' };
    const dbWorker = { DATABASE_URL: 'postgres://ludy_worker:db-wrk-ref@db:5432/postgres' };
    const dbApp = { DATABASE_URL: 'postgres://ludy_app:db-app-ref@db:5432/postgres' };
    const listenWorker = { DATABASE_LISTEN_URL: 'postgres://ludy_worker:listen-ref@db:5432/postgres' };
    const listenOverrideWorker = { DATABASE_LISTEN_URL: 'postgres://ludy_app:listen-ov-ref@db:5432/postgres?user=ludy_worker' };
    const listenPostgres = { DATABASE_LISTEN_URL: 'postgres://postgres:listen-pg-ref@db:5432/postgres' };
    const listenUnixSocket = { DATABASE_LISTEN_URL: 'postgres://postgres:listen-sock-ref@/postgres?host=/var/run/postgresql' };
    const listenInvalid = { DATABASE_LISTEN_URL: 'postgres://ludy_app:listen-bad-ref@:5432/postgres' };
    const listenApp = { DATABASE_LISTEN_URL: 'postgres://ludy_app:listen-ref@db:5432/postgres' };
    expect(() => assertSplitRoles(publicConfig(admin), 'api')).toThrow(/api role must not hold ADMIN_DATABASE_URL/);
    for (const extra of [dbPostgres, dbPostgresQuery, dbOverrideQuery, dbDuplicateQuery, dbEncodedPostgres, dbSchemeless, dbUnixSocket]) {
      expect(() => assertSplitRoles(publicConfig(extra), 'api')).toThrow(/postgres login in DATABASE_URL/);
    }
    for (const extra of [dbWorker, dbDuplicateWorker]) {
      expect(() => assertSplitRoles(publicConfig(extra), 'api')).toThrow(/worker login in DATABASE_URL/);
    }
    expect(() => assertSplitRoles(publicConfig(dbInvalid), 'api')).toThrow(/api role requires a valid DATABASE_URL/);
    expect(() => assertSplitRoles(publicConfig(listenWorker), 'api')).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the worker login/);
    expect(() => assertSplitRoles(publicConfig(listenOverrideWorker), 'api')).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the worker login/);
    expect(() => assertSplitRoles(publicConfig(listenPostgres), 'api')).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the postgres login/);
    expect(() => assertSplitRoles(publicConfig(listenUnixSocket), 'api')).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the postgres login/);
    expect(() => assertSplitRoles(publicConfig(listenInvalid), 'api')).toThrow(/api role requires a valid DATABASE_LISTEN_URL/);
    // The message names the setting and never a value.
    for (const extra of [
      admin,
      dbPostgres,
      dbPostgresQuery,
      dbOverrideQuery,
      dbDuplicateQuery,
      dbDuplicateWorker,
      dbEncodedPostgres,
      dbSchemeless,
      dbUnixSocket,
      dbInvalid,
      dbWorker,
      listenWorker,
      listenOverrideWorker,
      listenPostgres,
      listenUnixSocket,
      listenInvalid,
    ]) {
      expect(() => assertSplitRoles(publicConfig(extra), 'api')).not.toThrow(/-ref/);
    }
    // App login in DATABASE_URL / DATABASE_LISTEN_URL stays allowed (SSE stream), and an empty value (a compose `${VAR:-}`) is unset.
    expect(() => assertSplitRoles(publicConfig({ ...dbApp, ...listenApp }), 'api')).not.toThrow();
    expect(() => assertSplitRoles(publicConfig({ ADMIN_DATABASE_URL: '', DATABASE_LISTEN_URL: '' }), 'api')).not.toThrow();
    // Not for the worker, not for the all role with its opt-in, and not on a laptop.
    expect(() => assertSplitRoles(publicConfig({ ...admin, ...dbPostgres, ...listenWorker }), 'worker')).not.toThrow();
    expect(() => assertSplitRoles(publicConfig({ ...admin, ...dbPostgres, ...listenWorker, ...listenPostgres, LUDY_ALLOW_ALL_IN_ONE: 'true' }), 'all')).not.toThrow();
    expect(() => assertSplitRoles(loadConfig({ ...base, ...admin, ...dbPostgres, ...dbWorker, ...listenWorker, ...listenPostgres }), 'api')).not.toThrow();
  });

  // #5535: userless DATABASE_URL / DATABASE_LISTEN_URL falls back to PGUSER || USER in pg's ConnectionParameters.
  it('refuses privileged PGUSER or USER fallback on userless DATABASE_URL / DATABASE_LISTEN_URL for api on a public PUBLIC_URL', () => {
    const publicConfig = (extra: Record<string, string> = {}) => loadConfig({ ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1', ...extra });
    const appDb = { DATABASE_URL: 'postgres://ludy_app:db-app-ref@db:5432/postgres' };
    const appListen = { DATABASE_LISTEN_URL: 'postgres://ludy_app:listen-app-ref@db:5432/postgres' };
    const userlessListenUrls = [
      'postgres://:listen-pguser-ref@db:5432/postgres',
      'postgres://db:5432/postgres?password=listen-q-ref',
      'postgres://db:5432/postgres?user=&password=listen-empty-ref',
      'postgres://db:5432/postgres?user=ludy_app&user=&password=listen-override-empty-ref',
      '/var/run/postgresql postgres',
    ];
    const userlessDbUrls = [
      'postgres://:db-pguser-ref@db:5432/postgres',
      'postgres://db:5432/postgres?user=&password=db-empty-ref',
      '/var/run/postgresql postgres',
    ];

    for (const listenUrl of userlessListenUrls) {
      const cfg = publicConfig({ ...appDb, DATABASE_LISTEN_URL: listenUrl });
      for (const pgUser of ['postgres', 'POSTGRES']) {
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the postgres login/);
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).not.toThrow(/-ref/);
      }
      for (const pgUser of ['ludy_worker', 'LUDY_WORKER', 'crove_worker', 'CROVE_WORKER']) {
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the worker login/);
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).not.toThrow(/-ref/);
      }
      // When PGUSER is unset or empty, pg falls back to USER.
      expect(() => assertSplitRoles(cfg, 'api', { USER: 'postgres' })).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the postgres login/);
      expect(() => assertSplitRoles(cfg, 'api', { PGUSER: '', USER: 'ludy_worker' })).toThrow(/api role must not hold a DATABASE_LISTEN_URL on the worker login/);
      // PGUSER wins over USER, and ludy_app stays allowed.
      expect(() => assertSplitRoles(cfg, 'api', { PGUSER: 'ludy_app', USER: 'postgres' })).not.toThrow();
    }

    for (const dbUrl of userlessDbUrls) {
      const cfg = publicConfig({ DATABASE_URL: dbUrl });
      for (const pgUser of ['postgres', 'POSTGRES']) {
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).toThrow(/postgres login in DATABASE_URL/);
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).not.toThrow(/-ref/);
      }
      for (const pgUser of ['ludy_worker', 'crove_worker']) {
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).toThrow(/worker login in DATABASE_URL/);
        expect(() => assertSplitRoles(cfg, 'api', { PGUSER: pgUser })).not.toThrow(/-ref/);
      }
      expect(() => assertSplitRoles(cfg, 'api', { PGUSER: 'ludy_app' })).not.toThrow();
    }

    // Explicit userinfo or non-empty ?user= wins over PGUSER in pg, so PGUSER=postgres is ignored.
    const explicitUrls = [
      { ...appDb, ...appListen },
      { DATABASE_URL: 'postgres://db:5432/postgres?user=ludy_app', DATABASE_LISTEN_URL: 'postgres://db:5432/postgres?user=ludy_app' },
      { DATABASE_URL: 'postgres://ludy_app:db-ref@db:5432/postgres?user=', DATABASE_LISTEN_URL: 'postgres://ludy_app:listen-ref@db:5432/postgres?user=' },
    ];
    for (const extra of explicitUrls) {
      expect(() => assertSplitRoles(publicConfig(extra), 'api', { PGUSER: 'postgres', USER: 'ludy_worker' })).not.toThrow();
    }

    // Not for the worker, not for the all role with its opt-in, and not on a laptop.
    const userlessBoth = { DATABASE_URL: 'postgres://db:5432/postgres', DATABASE_LISTEN_URL: '/var/run/postgresql postgres' };
    expect(() => assertSplitRoles(publicConfig(userlessBoth), 'worker', { PGUSER: 'postgres' })).not.toThrow();
    expect(() => assertSplitRoles(publicConfig({ ...userlessBoth, LUDY_ALLOW_ALL_IN_ONE: 'true' }), 'all', { PGUSER: 'postgres' })).not.toThrow();
    expect(() => assertSplitRoles(loadConfig({ ...base, ...userlessBoth }), 'api', { PGUSER: 'postgres' })).not.toThrow();
  });

  // #2119: how many extract jobs the worker runs at once, and how often an AI call is sent again.
  it('runs up to 4 extract jobs at once, never more than the sandbox has slots, and bounds the AI retries', () => {
    const sandbox = { EXTRACT_URL: 'http://crove-extract:8090' };
    // Without a word about the sandbox's slots, one job at a time, as the sandbox's own default of one slot allows.
    expect(loadConfig(base).EXTRACT_CONCURRENCY).toBe(1);
    expect(extractConcurrency(loadConfig(base))).toBe(1);
    // docker compose gives both 4; a blank value (a compose `${VAR:-}`) is unset.
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_CONCURRENCY: '4' }))).toBe(4);
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: '', EXTRACT_CONCURRENCY: '4' }))).toBe(4);
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: '', EXTRACT_CONCURRENCY: '' }))).toBe(1);
    // More slots than 4 do not raise the default; fewer lower it; the setting goes down for the AI provider's rate limit.
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_CONCURRENCY: '8' }))).toBe(4);
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_CONCURRENCY: '2' }))).toBe(2);
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: '1', EXTRACT_CONCURRENCY: '4' }))).toBe(1);
    expect(extractConcurrency(loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: '8', EXTRACT_CONCURRENCY: '8' }))).toBe(8);
    // Never past the slots: refused where the sandbox is used.
    expect(() => loadConfig({ ...base, ...sandbox, EXTRACT_WORKER_CONCURRENCY: '5', EXTRACT_CONCURRENCY: '4' })).toThrow(/must not exceed EXTRACT_CONCURRENCY/);
    expect(() => loadConfig({ ...base, ...sandbox, EXTRACT_WORKER_CONCURRENCY: '2' })).toThrow(/must not exceed EXTRACT_CONCURRENCY/);
    // The API resets EXTRACT_URL, so a stray value there never stops it.
    expect(() => loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: '5', EXTRACT_CONCURRENCY: '4' })).not.toThrow();
    for (const bad of ['0', '9', '2.5', 'many']) {
      expect(() => loadConfig({ ...base, EXTRACT_WORKER_CONCURRENCY: bad }), bad).toThrow(/EXTRACT_WORKER_CONCURRENCY/);
      expect(() => loadConfig({ ...base, EXTRACT_CONCURRENCY: bad }), bad).toThrow(/EXTRACT_CONCURRENCY/);
    }
    expect(loadConfig(base).AI_MAX_RETRIES).toBe(1);
    expect(loadConfig({ ...base, AI_MAX_RETRIES: '' }).AI_MAX_RETRIES).toBe(1);
    expect(loadConfig({ ...base, AI_MAX_RETRIES: '0' }).AI_MAX_RETRIES).toBe(0);
    for (const bad of ['-1', '6', '1.5', 'x']) expect(() => loadConfig({ ...base, AI_MAX_RETRIES: bad }), bad).toThrow(/AI_MAX_RETRIES/);
  });

  // ADR-0028 section 1 and 3.
  it('refuses to boot without an issuer', () => {
    expect(() => loadConfig({ ...base, AUTH_ISSUER: undefined })).toThrow(/AUTH_ISSUER/);
    expect(() => loadConfig({ ...base, AUTH_ISSUER: '  ' })).toThrow(/AUTH_ISSUER/);
  });

  // Plan Decision 12, ADR-0031.
  it('enables every module by default, always keeps kernel, fails closed on retired CROVE_MODULES without LUDY_MODULES, and refuses an unknown module', () => {
    expect(loadConfig(base).LUDY_MODULES).toEqual(['kernel', 'finance', 'social', 'ads', 'crm', 'notes', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail']);
    expect(loadConfig({ ...base, LUDY_MODULES: '  ' }).LUDY_MODULES).toEqual(['kernel', 'finance', 'social', 'ads', 'crm', 'notes', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail']);
    expect(() => loadConfig({ ...base, CROVE_MODULES: 'kernel' })).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
    expect(() => loadConfig({ ...base, CROVE_MODULES: 'kernel', LUDY_MODULES: ' , ' })).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
    expect(() => loadConfig({ ...base, LUDY_RETIRED_MODULES: 'CROVE_MODULES', LUDY_MODULES: 'finance' })).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
    expect(() => loadConfig({ ...base, LUDY_RETIRED_MODULES: 'CROVE_MODULES:,', LUDY_MODULES: 'finance' })).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
    expect(loadConfig({ ...base, LUDY_RETIRED_MODULES: 'CROVE_MODULES:finance', LUDY_MODULES: 'finance' }).LUDY_MODULES).toEqual(['kernel', 'finance']);
    expect(loadConfig({ ...base, CROVE_MODULES: 'kernel', LUDY_MODULES: 'finance' }).LUDY_MODULES).toEqual(['kernel', 'finance']);
    expect(loadConfig({ ...base, LUDY_MODULES: ',' }).LUDY_MODULES).toEqual(['kernel', 'finance', 'social', 'ads', 'crm', 'notes', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail']);
    expect(loadConfig({ ...base, LUDY_MODULES: ' , ,' }).LUDY_MODULES).toEqual(['kernel', 'finance', 'social', 'ads', 'crm', 'notes', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail']);
    expect(loadConfig({ ...base, LUDY_MODULES: 'kernel' }).LUDY_MODULES).toEqual(['kernel']);
    expect(loadConfig({ ...base, LUDY_MODULES: ' Finance ' }).LUDY_MODULES).toEqual(['kernel', 'finance']);
    expect(loadConfig({ ...base, LUDY_MODULES: 'finance,kernel' }).LUDY_MODULES).toEqual(['kernel', 'finance']);
    expect(() => loadConfig({ ...base, LUDY_MODULES: 'kernel,service' })).toThrow(/LUDY_MODULES \(unknown module\(s\) service; available: kernel, finance, social, ads, crm, notes, hr, meetings, projects, sign, email, analytics, messenger, mail\)/);
  });

  it('never resolves the session check to "no check" by default', () => {
    expect(loadConfig({ ...base, AUTH_UPSTREAM_URL: 'http://auth:9999' }).AUTH_SESSION_CHECK).toBe('db');
    // Crove Cloud: no bundled Supabase Auth, so the verified token plus Crove's records, and a live check for R3.
    expect(loadConfig(base).AUTH_SESSION_CHECK).toBe('jwt');
    expect(loadConfig({ ...base, AUTH_UPSTREAM_URL: 'http://auth:9999', AUTH_SESSION_CHECK: 'jwt' }).AUTH_SESSION_CHECK).toBe('jwt');
    expect(loadConfig({ ...base, AUTH_SESSION_CHECK: 'off' }).AUTH_SESSION_CHECK).toBe('off');
    expect(() => loadConfig({ ...base, AUTH_SESSION_CHECK: 'maybe' })).toThrow(/AUTH_SESSION_CHECK/);
    // The events adapter (DOS ID lifecycle events) is not a mode until a later refinement builds it.
    expect(() => loadConfig({ ...base, AUTH_SESSION_CHECK: 'events' })).toThrow(/AUTH_SESSION_CHECK/);
  });

  // ADR-0028 section 5: on a public URL, jwt needs an Auth URL for the R3 live check.
  it('refuses jwt on a public URL without an Auth URL for the R3 live check', () => {
    const publicUrl = { ...base, PUBLIC_URL: 'https://books.example.com' };
    expect(() => loadConfig(publicUrl)).toThrow(/PUBLIC_AUTH_URL/);
    expect(() => loadConfig({ ...publicUrl, AUTH_SESSION_CHECK: 'jwt' })).toThrow(/PUBLIC_AUTH_URL/);
    expect(loadConfig({ ...publicUrl, PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' }).AUTH_SESSION_CHECK).toBe('jwt');
    expect(loadConfig({ ...publicUrl, AUTH_UPSTREAM_URL: 'http://auth:9999' }).AUTH_SESSION_CHECK).toBe('db');
    // Hosted Supabase answers only with the publishable key; without it every R3 would be a confusing 401.
    const hosted = { ...publicUrl, PUBLIC_AUTH_URL: 'https://example.supabase.co/auth/v1' };
    expect(() => loadConfig(hosted)).toThrow(/PUBLIC_AUTH_ANON_KEY/);
    expect(loadConfig({ ...hosted, PUBLIC_AUTH_ANON_KEY: 'publishable' }).AUTH_SESSION_CHECK).toBe('jwt');
  });

  it('accepts the session check and MFA step-up turned off on localhost only', () => {
    const publicUrl = { ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(() => loadConfig({ ...publicUrl, AUTH_SESSION_CHECK: 'off' })).toThrow(/AUTH_SESSION_CHECK=off/);
    expect(() => loadConfig({ ...publicUrl, AUTH_STEP_UP: 'off' })).toThrow(/AUTH_STEP_UP=off/);
    expect(loadConfig(publicUrl).AUTH_STEP_UP).toBe('required');
    expect(loadConfig({ ...base, AUTH_STEP_UP: 'off' }).AUTH_STEP_UP).toBe('off');
  });

  // #375: a provider sends the OAuth code to PUBLIC_URL/channels/oauth/<provider>/callback.
  it('refuses a public plain-http PUBLIC_URL when a channel OAuth app is set', () => {
    const meta = { CHANNEL_META_APP_ID: '1234567890', CHANNEL_META_APP_SECRET: 'meta-secret-0123456789abcdef' };
    const auth = { PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(() => loadConfig({ ...base, ...auth, ...meta, PUBLIC_URL: 'http://books.example.com' })).toThrow(/must be https/);
    expect(loadConfig({ ...base, ...auth, PUBLIC_URL: 'http://books.example.com' }).PUBLIC_URL).toBe('http://books.example.com');
    expect(loadConfig({ ...base, ...auth, ...meta, PUBLIC_URL: 'https://books.example.com' }).CHANNEL_META_APP_ID).toBe('1234567890');
    expect(loadConfig({ ...base, ...meta }).CHANNEL_META_APP_ID).toBe('1234567890');
  });

  // #2218: the Meta app for ad accounts is its own pair (it may hold the same values as the Pages app), both or neither,
  // a numeric id, and over https on a public URL like any channel OAuth app.
  it('takes the Meta ads app as a pair with a numeric id, over https on a public URL', () => {
    const ads = { CHANNEL_META_ADS_APP_ID: '1234567890', CHANNEL_META_ADS_APP_SECRET: 'meta-secret-0123456789abcdef' };
    const auth = { PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(loadConfig({ ...base, ...ads }).CHANNEL_META_ADS_APP_ID).toBe('1234567890');
    expect(loadConfig(base).CHANNEL_META_ADS_APP_ID).toBeUndefined();
    expect(() => loadConfig({ ...base, CHANNEL_META_ADS_APP_ID: '1234567890' })).toThrow(/both CHANNEL_META_ADS_APP_ID and CHANNEL_META_ADS_APP_SECRET/);
    expect(() => loadConfig({ ...base, CHANNEL_META_ADS_APP_SECRET: 'x' })).toThrow(/both CHANNEL_META_ADS_APP_ID and CHANNEL_META_ADS_APP_SECRET/);
    expect(() => loadConfig({ ...base, ...ads, CHANNEL_META_ADS_APP_ID: 'not-a-number' })).toThrow(/numeric id/);
    // The same app as the Pages one is fine.
    expect(() => loadConfig({ ...base, ...ads, CHANNEL_META_APP_ID: ads.CHANNEL_META_ADS_APP_ID, CHANNEL_META_APP_SECRET: ads.CHANNEL_META_ADS_APP_SECRET })).not.toThrow();
    expect(() => loadConfig({ ...base, ...auth, ...ads, PUBLIC_URL: 'http://books.example.com' })).toThrow(/must be https/);
    expect(loadConfig({ ...base, ...auth, ...ads, PUBLIC_URL: 'https://books.example.com' }).CHANNEL_META_ADS_APP_ID).toBe('1234567890');
  });

  // #2294 (W0b), #2366: the Meta app for the write connection of an ad account is a pair too, both or neither, and a numeric id. It may
  // be the read ads app (the owner's own account) or an app of its own; a deployment others reach needs one of its own, neither the read
  // ads app nor the Pages app, so no reading token can hold the permission to change campaigns.
  it('takes the Meta ads write app as a pair with a numeric id, the read ads app or one of its own, and on a public deployment one of its own', () => {
    const write = { CHANNEL_META_ADS_WRITE_APP_ID: '1234567890', CHANNEL_META_ADS_WRITE_APP_SECRET: 'meta-secret-0123456789abcdef' };
    const read = { CHANNEL_META_ADS_APP_ID: write.CHANNEL_META_ADS_WRITE_APP_ID, CHANNEL_META_ADS_APP_SECRET: write.CHANNEL_META_ADS_WRITE_APP_SECRET };
    const readOther = { CHANNEL_META_ADS_APP_ID: '987654321', CHANNEL_META_ADS_APP_SECRET: 'meta-read-secret-0123456789abcdef' };
    const auth = { PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    const publicUrl = { ...auth, PUBLIC_URL: 'https://books.example.com' };
    expect(loadConfig({ ...base, ...read, ...write }).CHANNEL_META_ADS_WRITE_APP_ID).toBe('1234567890');
    expect(loadConfig(base).CHANNEL_META_ADS_WRITE_APP_ID).toBeUndefined();
    expect(loadConfig(base).CHANNEL_META_ADS_WRITE_APP_SECRET).toBeUndefined();
    expect(() => loadConfig({ ...base, ...read, CHANNEL_META_ADS_WRITE_APP_ID: '1234567890' })).toThrow(/both CHANNEL_META_ADS_WRITE_APP_ID and CHANNEL_META_ADS_WRITE_APP_SECRET/);
    expect(() => loadConfig({ ...base, ...read, CHANNEL_META_ADS_WRITE_APP_SECRET: 'x' })).toThrow(/both CHANNEL_META_ADS_WRITE_APP_ID and CHANNEL_META_ADS_WRITE_APP_SECRET/);
    expect(() => loadConfig({ ...base, ...read, ...write, CHANNEL_META_ADS_WRITE_APP_ID: 'not-a-number' })).toThrow(/numeric id/);
    // A write app of its own is taken, with the read ads app set or not.
    expect(loadConfig({ ...base, ...readOther, ...write }).CHANNEL_META_ADS_WRITE_APP_ID).toBe('1234567890');
    expect(loadConfig({ ...base, ...write }).CHANNEL_META_ADS_WRITE_APP_ID).toBe('1234567890');
    // The same app as the read ads app is fine for the owner's own account, and so is one app serving reading, writing and publishing.
    const pages = { CHANNEL_META_APP_ID: write.CHANNEL_META_ADS_WRITE_APP_ID, CHANNEL_META_APP_SECRET: write.CHANNEL_META_ADS_WRITE_APP_SECRET };
    expect(() => loadConfig({ ...base, ...read, ...write })).not.toThrow();
    expect(() => loadConfig({ ...base, ...read, ...write, ...pages })).not.toThrow();
    // One Meta app has one secret: the id of the read ads app or of the Pages app with another secret is refused (a half-done rotation).
    expect(() => loadConfig({ ...base, ...read, ...write, CHANNEL_META_ADS_WRITE_APP_SECRET: 'meta-secret-0123456789abcdee' })).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the id of CHANNEL_META_ADS_APP_ID but its secret is not/);
    expect(() => loadConfig({ ...base, ...readOther, ...pages, CHANNEL_META_ADS_WRITE_APP_ID: write.CHANNEL_META_ADS_WRITE_APP_ID, CHANNEL_META_ADS_WRITE_APP_SECRET: 'meta-secret-0123456789abcdee' })).toThrow(/is the id of CHANNEL_META_APP_ID but its secret is not/);
    // The Pages app that is not also the read ads app is refused: the Pages and Instagram tokens of the person who grants it could change campaigns.
    expect(() => loadConfig({ ...base, ...pages, ...write })).toThrow(/is the Pages app but not the read ads app/);
    expect(() => loadConfig({ ...base, ...readOther, ...pages, ...write })).toThrow(/is the Pages app but not the read ads app/);
    // A deployment others reach refuses the read ads app or the Pages app as the write app: with the one app, a person's reading tokens can
    // change campaigns, in every org of the deployment (ADR-0043 point 4). An app of its own is taken, and the read pair alone is fine.
    expect(() => loadConfig({ ...base, ...publicUrl, ...read, ...write })).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app/);
    expect(() => loadConfig({ ...base, ...publicUrl, ...readOther, ...pages, CHANNEL_META_ADS_WRITE_APP_ID: write.CHANNEL_META_ADS_WRITE_APP_ID, CHANNEL_META_ADS_WRITE_APP_SECRET: pages.CHANNEL_META_APP_SECRET })).toThrow(/is the Pages app but not the read ads app/);
    // The same secret under another id is the same app too, and refused there.
    expect(() => loadConfig({ ...base, ...publicUrl, ...readOther, CHANNEL_META_ADS_WRITE_APP_ID: '5550001', CHANNEL_META_ADS_WRITE_APP_SECRET: readOther.CHANNEL_META_ADS_APP_SECRET })).toThrow(/CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app/);
    expect(loadConfig({ ...base, ...publicUrl, ...readOther, ...write }).CHANNEL_META_ADS_WRITE_APP_ID).toBe('1234567890');
    expect(loadConfig({ ...base, ...publicUrl, ...read }).CHANNEL_META_ADS_APP_ID).toBe('1234567890');
    expect(() => loadConfig({ ...base, ...auth, ...readOther, ...write, PUBLIC_URL: 'http://books.example.com' })).toThrow(/must be https/);
  });

  // #212: org exports are sealed at rest on every public deployment; a key must be 32 bytes.
  it('requires a well-formed export key to serve a public URL', () => {
    const publicUrl = { ...base, PUBLIC_URL: 'https://books.example.com', PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1' };
    expect(() => assertExportKey(loadConfig(publicUrl))).toThrow(/EXPORT_ENCRYPTION_KEY/);
    expect(() => assertExportKey(loadConfig(base))).not.toThrow();
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(() => assertExportKey(loadConfig({ ...publicUrl, EXPORT_ENCRYPTION_KEY: key }))).not.toThrow();
    expect(() => assertExportKey(loadConfig({ ...publicUrl, EXPORT_ENCRYPTION_KEY: 'ab'.repeat(32) }))).not.toThrow();
    expect(() => loadConfig({ ...base, EXPORT_ENCRYPTION_KEY: 'too-short' })).toThrow(/32 random bytes/);
    expect(() => loadConfig({ ...base, EXPORT_ENCRYPTION_KEY: key, EXPORT_ENCRYPTION_KEY_PREVIOUS: `${'cd'.repeat(32)}, nope` })).toThrow(/32 random bytes/);
    expect(() => loadConfig({ ...base, EXPORT_RETENTION_DAYS: '30' })).toThrow(/EXPORT_RETENTION_DAYS/);
    expect(loadConfig(base).EXPORT_RETENTION_DAYS).toBe(35);
  });

  // #117: on by default (direct connections); off only behind a transaction-mode pooler.
  it('resets pooled sessions on release unless DB_RESET_ON_RELEASE=false', () => {
    expect(loadConfig(base).DB_RESET_ON_RELEASE).toBe('true');
    expect(loadConfig({ ...base, DB_RESET_ON_RELEASE: 'false' }).DB_RESET_ON_RELEASE).toBe('false');
    expect(() => loadConfig({ ...base, DB_RESET_ON_RELEASE: 'no' })).toThrow(/DB_RESET_ON_RELEASE/);
  });

  // #310: the app's feedback and support link is an https: page or a mailto: address; unset hides it.
  it('accepts an https: or mailto: SUPPORT_URL and refuses any other', () => {
    expect(loadConfig(base).SUPPORT_URL).toBeUndefined();
    expect(loadConfig({ ...base, SUPPORT_URL: '  ' }).SUPPORT_URL).toBeUndefined();
    expect(loadConfig({ ...base, SUPPORT_URL: ' https://chat.example.com/g/pilot ' }).SUPPORT_URL).toBe('https://chat.example.com/g/pilot');
    expect(loadConfig({ ...base, SUPPORT_URL: 'mailto:support@example.com' }).SUPPORT_URL).toBe('mailto:support@example.com');
    for (const url of ['http://chat.example.com', 'javascript:alert(1)', 'data:text/html,x', 'support@example.com', 'https://']) {
      expect(() => loadConfig({ ...base, SUPPORT_URL: url }), url).toThrow(/SUPPORT_URL/);
    }
    for (const url of ['mailto:', 'mailto:?subject=Crove']) {
      expect(() => loadConfig({ ...base, SUPPORT_URL: url }), url).toThrow(/SUPPORT_URL \(a mailto: link needs an address\)/);
    }
  });

  it('hands SUPPORT_URL to the app through /api/config, or null', async () => {
    const config = async (env: Record<string, string>) => {
      const app = createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: '/nonexistent', ...env }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      return ((await (await app.request('/api/config')).json()) as { supportUrl: unknown }).supportUrl;
    };
    expect(await config({})).toBeNull();
    expect(await config({ SUPPORT_URL: 'mailto:support@example.com' })).toBe('mailto:support@example.com');
  });

  // #2704: the sign-in buttons the app shows besides email and password come from AUTH_OAUTH_PROVIDERS.
  it('hands the sign-in provider ids to the app through /api/config, or none', async () => {
    const providers = async (env: Record<string, string>) => {
      const app = createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: '/nonexistent', ...env }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      return ((await (await app.request('/api/config')).json()) as { authProviders: unknown }).authProviders;
    };
    expect(await providers({})).toEqual([]);
    expect(await providers({ AUTH_OAUTH_PROVIDERS: 'google,github' })).toEqual(['google', 'github']);
  });

  // #2192: a store without browser transfers (R2) can still sign a read for the platforms that fetch media by URL, and the
  // app learns it, so the composer does not hold Zalo OA, Instagram and Threads images back as if the files were local.
  it('tells the app whether the store can sign a media URL for a platform, apart from how uploads go', async () => {
    const read = async (store: Partial<BlobStore>) => {
      const app = createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: '/nonexistent' }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: store as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      return (await (await app.request('/api/config')).json()) as { uploads: unknown; platformMediaUrls: unknown };
    };
    expect(await read({})).toMatchObject({ uploads: 'direct', platformMediaUrls: false });
    expect(await read({ fetchUrls: { presign: async () => 'https://files.example.test/x' } })).toMatchObject({ uploads: 'direct', platformMediaUrls: true });
    expect(await read({ direct: {} as BlobStore['direct'], fetchUrls: { presign: async () => 'https://files.example.test/x' } })).toMatchObject({ uploads: 'presigned', platformMediaUrls: true });
  });

  // #688: the terms of service and privacy notice linked at sign-up and invite acceptance are https: pages.
  it('accepts https: TERMS_URL and PRIVACY_URL only, and hands them to the app or null', async () => {
    for (const name of ['TERMS_URL', 'PRIVACY_URL'] as const) {
      expect(loadConfig(base)[name]).toBeUndefined();
      expect(loadConfig({ ...base, [name]: ' ' })[name]).toBeUndefined();
      expect(loadConfig({ ...base, [name]: ' https://crove.example.com/legal/terms ' })[name]).toBe('https://crove.example.com/legal/terms');
      for (const url of ['http://crove.example.com/terms', 'javascript:alert(1)', 'mailto:legal@example.com', 'data:text/html,x', '/terms', 'https://']) {
        expect(() => loadConfig({ ...base, [name]: url }), `${name}=${url}`).toThrow(new RegExp(name));
      }
    }
    const app = (env: Record<string, string>) =>
      createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: '/nonexistent', ...env }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
    const read = async (env: Record<string, string>) =>
      (await (await app(env).request('/api/config')).json()) as { termsUrl: unknown; privacyUrl: unknown };
    expect(await read({})).toMatchObject({ termsUrl: null, privacyUrl: null });
    expect(await read({ TERMS_URL: 'https://crove.example.com/terms', PRIVACY_URL: 'https://crove.example.com/privacy' })).toMatchObject({
      termsUrl: 'https://crove.example.com/terms',
      privacyUrl: 'https://crove.example.com/privacy',
    });
  });

  // #1040: the product name users see is one setting, "Ludy" when unset (#1683), plain text only.
  it('validates BRAND_NAME and hands it to the app, "Ludy" when unset', async () => {
    expect(loadConfig(base).BRAND_NAME).toBe('Ludy');
    expect(loadConfig({ ...base, BRAND_NAME: ' ' }).BRAND_NAME).toBe('Ludy');
    expect(loadConfig({ ...base, BRAND_NAME: ' Tên Mới ' }).BRAND_NAME).toBe('Tên Mới');
    expect(loadConfig({ ...base, BRAND_NAME: "Sổ Xanh & Co's (VN)" }).BRAND_NAME).toBe("Sổ Xanh & Co's (VN)");
    expect(loadConfig({ ...base, BRAND_NAME: 'x'.repeat(40) }).BRAND_NAME).toHaveLength(40);
    for (const name of ['x'.repeat(41), '<b>Crove</b>', '{brand}', 'A "quoted" name', 'Line\nbreak', '-dash first', 'a/b', 'mail@example.com']) {
      expect(() => loadConfig({ ...base, BRAND_NAME: name }), name).toThrow(/BRAND_NAME/);
    }
    const read = async (env: Record<string, string>) => {
      const app = createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: '/nonexistent', ...env }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
      return ((await (await app.request('/api/config')).json()) as { brandName: unknown }).brandName;
    };
    expect(await read({})).toBe('Ludy');
    expect(await read({ BRAND_NAME: 'Tên Mới' })).toBe('Tên Mới');
  });

  // #1691: the installed app is named after the configured brand; every other field of the app's manifest stays.
  it('serves the install manifest under BRAND_NAME, "Ludy" when unset, and the other assets as files', async () => {
    const source = readFileSync(new URL('../../app/public/assets/manifest.webmanifest', import.meta.url), 'utf8');
    const dist = await mkdtemp(join(tmpdir(), 'crove-manifest-'));
    try {
      await mkdir(join(dist, 'assets'));
      writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Ludy</title>');
      writeFileSync(join(dist, 'assets', 'manifest.webmanifest'), source);
      writeFileSync(join(dist, 'assets', 'app.js'), 'export {};\n');
      const serve = (env: Record<string, string>) =>
        createHttpApp({
          config: loadConfig({ ...base, WEB_DIST: dist, ...env }),
          runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
          store: {} as BlobStore,
          authenticate: async () => {
            throw new Error('not used');
          },
          pool: {} as pg.Pool,
          aiEnabled: false,
        });
      const { name: _name, short_name: _short, ...rest } = JSON.parse(source) as Record<string, unknown>;
      for (const [env, brand] of [[{}, 'Ludy'], [{ BRAND_NAME: "Sổ Xanh & Co's" }, "Sổ Xanh & Co's"]] as const) {
        const response = await serve(env).request('/assets/manifest.webmanifest');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('application/manifest+json');
        expect(response.headers.get('cache-control')).toBe('no-cache');
        expect(await response.json()).toEqual({ ...rest, name: brand, short_name: brand });
      }
      // HEAD answers like GET; another method goes on to the static route, as before.
      const branded = serve({ BRAND_NAME: 'Tên Mới' });
      const head = await branded.request('/assets/manifest.webmanifest', { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toBe('application/manifest+json');
      expect((await branded.request('/assets/manifest.webmanifest', { method: 'POST' })).headers.get('content-type')).not.toBe('application/manifest+json');
      // The other static files are still the files themselves.
      const script = await branded.request('/assets/app.js');
      expect(script.status).toBe(200);
      expect(await script.text()).toBe('export {};\n');
      // A build without the manifest, or with one that is not JSON: the static route answers as before, nothing breaks.
      for (const broken of [null, '{ not json']) {
        await rm(join(dist, 'assets', 'manifest.webmanifest'), { force: true });
        if (broken !== null) writeFileSync(join(dist, 'assets', 'manifest.webmanifest'), broken);
        const response = await serve({ BRAND_NAME: 'Tên Mới' }).request('/assets/manifest.webmanifest');
        expect(response.status, String(broken)).not.toBe(500);
        expect(response.headers.get('cache-control'), String(broken)).not.toBe('no-cache');
        if (broken !== null) expect(await response.text()).toBe(broken);
      }
    } finally {
      await rm(dist, { recursive: true, force: true });
    }
  });

  // #12173: hashed Vite build outputs under /assets/h/* get long-term immutable caching on 200 responses only;
  // index.html, fixed-name /assets/* files, and 404/error responses never receive immutable or a one-year max-age.
  it('serves /assets/h/* with immutable Cache-Control on 200 only, never on fixed-name assets, index.html, or 404s (#12173)', async () => {
    const dist = await mkdtemp(join(tmpdir(), 'crove-assets-cache-'));
    try {
      await mkdir(join(dist, 'assets', 'h'), { recursive: true });
      writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Ludy</title>');
      writeFileSync(join(dist, 'assets', 'h', 'index-DpyCznnu.js'), 'export const ok = true;\n');
      writeFileSync(join(dist, 'assets', 'h', 'index-Abc12345.css'), 'body { color: #000; }\n');
      writeFileSync(join(dist, 'assets', 'h', 'inter-Def67890.woff2'), 'wOF2');
      writeFileSync(join(dist, 'assets', 'sw.js'), '// sw\n');
      writeFileSync(join(dist, 'assets', 'theme-boot.js'), '// theme\n');
      writeFileSync(join(dist, 'assets', 'manifest.webmanifest'), JSON.stringify({ name: 'Ludy', short_name: 'Ludy' }));
      writeFileSync(join(dist, 'assets', 'connect-meta.json'), '{"version":1}');
      writeFileSync(join(dist, 'assets', 'icon-192.png'), 'png');
      writeFileSync(join(dist, 'assets', 'icon-512.png'), 'png');
      writeFileSync(join(dist, 'assets', 'icon-maskable-512.png'), 'png');

      const app = createHttpApp({
        config: loadConfig({ ...base, WEB_DIST: dist }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
      });

      for (const path of ['/assets/h/index-DpyCznnu.js', '/assets/h/index-Abc12345.css', '/assets/h/inter-Def67890.woff2']) {
        const get = await app.request(path);
        expect(get.status, `GET ${path}`).toBe(200);
        expect(get.headers.get('cache-control'), `GET ${path}`).toBe('public, max-age=31536000, immutable');

        const head = await app.request(path, { method: 'HEAD' });
        expect(head.status, `HEAD ${path}`).toBe(200);
        expect(head.headers.get('cache-control'), `HEAD ${path}`).toBe('public, max-age=31536000, immutable');
      }

      for (const path of [
        '/',
        '/index.html',
        '/assets/sw.js',
        '/assets/theme-boot.js',
        '/assets/manifest.webmanifest',
        '/assets/connect-meta.json',
        '/assets/icon-192.png',
        '/assets/icon-512.png',
        '/assets/icon-maskable-512.png',
      ]) {
        const res = await app.request(path);
        expect(res.status, path).toBe(200);
        const cc = res.headers.get('cache-control') ?? '';
        expect(cc, path).not.toContain('immutable');
        expect(cc, path).not.toContain('31536000');
      }

      const missing = await app.request('/assets/h/does-not-exist.js');
      expect(missing.status).toBe(404);
      const missingCc = missing.headers.get('cache-control') ?? '';
      expect(missingCc).not.toContain('immutable');
      expect(missingCc).not.toContain('31536000');

      const missingHead = await app.request('/assets/h/does-not-exist.js', { method: 'HEAD' });
      expect(missingHead.status).toBe(404);
      const missingHeadCc = missingHead.headers.get('cache-control') ?? '';
      expect(missingHeadCc).not.toContain('immutable');
      expect(missingHeadCc).not.toContain('31536000');

      const badRange = await app.request('/assets/h/index-DpyCznnu.js', { headers: { range: 'bytes=999999-' } });
      expect(badRange.status).toBe(416);
      const badRangeCc = badRange.headers.get('cache-control') ?? '';
      expect(badRangeCc).not.toContain('immutable');
      expect(badRangeCc).not.toContain('31536000');
    } finally {
      await rm(dist, { recursive: true, force: true });
    }
  });
});

// #892: the deploy's smoke test reads the build and the migrations missing from the ledger.
describe('GET /version', () => {
  const base = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' };
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crove-version-'));
    for (const name of ['20260101000000_crove_kernel_first.sql', '20260102000000_crove_kernel_second.sql']) writeFileSync(join(dir, name), 'SELECT 1;\n');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const app = (env: Record<string, string>, pool: Partial<pg.Pool>) =>
    createHttpApp({
      config: loadConfig({ ...base, MIGRATIONS_DIR: dir, ...env }),
      runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: pool as pg.Pool,
      aiEnabled: false,
    });
  const ledger = (versions: string[]) => {
    const released = { count: 0 };
    const pool = {
      connect: async () => ({ query: async () => ({ rows: versions.map((version) => ({ version })) }), release: () => void (released.count += 1) }),
    } as unknown as Partial<pg.Pool>;
    return { pool, released };
  };

  it('answers the build and the committed migrations the ledger lacks, without a token', async () => {
    const full = ledger(['20260101000000', '20260102000000']);
    const answer = await app({ LUDY_BUILD: '0123456789abcdef0123456789abcdef01234567' }, full.pool).request('/version');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ build: '0123456789abcdef0123456789abcdef01234567', migrationsMissing: [] });
    expect(full.released.count).toBe(1);

    const behind = await app({}, ledger(['20260101000000']).pool).request('/version');
    expect(await behind.json()).toEqual({ build: 'dev', migrationsMissing: ['20260102000000_crove_kernel_second.sql'] });
  });

  it('answers 503 with the build when the database cannot be reached or the ledger read fails', async () => {
    const down = await app({ LUDY_BUILD: 'v1.2.3' }, { connect: async () => Promise.reject(new Error('refused')) } as unknown as Partial<pg.Pool>).request('/version');
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ build: 'v1.2.3', migrationsMissing: null });
    const lost = Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P01' });
    const dropped = { connect: async () => ({ query: async () => Promise.reject(lost), release: () => undefined }) } as unknown as Partial<pg.Pool>;
    const midway = await app({ LUDY_BUILD: 'v1.2.3' }, dropped).request('/version');
    expect(midway.status).toBe(503);
    expect(await midway.json()).toEqual({ build: 'v1.2.3', migrationsMissing: null });
    // A database no migration has run on misses every migration.
    const fresh = Object.assign(new Error('relation "ludy_meta.schema_migrations" does not exist'), { code: '42P01' });
    const empty = { connect: async () => ({ query: async () => Promise.reject(fresh), release: () => undefined }) } as unknown as Partial<pg.Pool>;
    expect(await (await app({}, empty).request('/version')).json()).toEqual({
      build: 'dev',
      migrationsMissing: ['20260101000000_crove_kernel_first.sql', '20260102000000_crove_kernel_second.sql'],
    });
  });

  it('takes a build id of letters, digits, dot, dash and underscore only and ignores retired CROVE_BUILD', () => {
    expect(loadConfig({ ...base, LUDY_BUILD: ' ' }).LUDY_BUILD).toBeUndefined();
    expect(loadConfig({ ...base, CROVE_BUILD: 'ignored-build' }).LUDY_BUILD).toBeUndefined();
    expect(loadConfig({ ...base, LUDY_BUILD: 'abc-123' }).LUDY_BUILD).toBe('abc-123');
    for (const bad of ['a b', '<script>', 'x'.repeat(65)]) expect(() => loadConfig({ ...base, LUDY_BUILD: bad }), bad).toThrow(/LUDY_BUILD/);
  });
});

// A compact JWS with this payload (a JSON value, or raw text) and a dummy signature: the proxy decodes, never verifies.
function jws(payload: unknown, raw = false): string {
  const part = (text: string) => Buffer.from(text).toString('base64url');
  return `${part('{"alg":"HS256","typ":"JWT"}')}.${part(raw ? String(payload) : JSON.stringify(payload))}.${part('signature')}`;
}

describe('auth proxy', () => {
  let upstream: Server;
  let seen: { path: string; headers: IncomingHttpHeaders } | null = null;
  let reserved = 0;
  let app: ReturnType<typeof createHttpApp>;

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      seen = { path: req.url ?? '', headers: req.headers };
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address() as AddressInfo;
    const config = loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: 'crove-auth',
      AUTH_UPSTREAM_URL: `http://127.0.0.1:${port}`,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({
      config,
      runtime: { installed: () => true, modules: () => ['kernel', 'finance'] } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
      emailLimiter: {
        reserve: async () => {
          reserved += 1;
          return { allowed: true, reservation: 'slot' };
        },
        release: async () => {},
      },
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it('does not expose the admin API', async () => {
    seen = null;
    const response = await app.request('/auth/v1/admin/users');
    expect(response.status).toBe(404);
    expect(seen).toBeNull();
  });

  it('forwards public endpoints with the client address from the socket, not from headers', async () => {
    const request = new Request('http://localhost/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '1.2.3.4', 'sb-forwarded-for': '1.2.3.4' },
      body: '{}',
    });
    const response = await app.fetch(request, { incoming: { socket: { remoteAddress: '203.0.113.9' } } });
    expect(response.status).toBe(200);
    expect(seen?.path).toBe('/token?grant_type=password');
    expect(seen?.headers['x-real-ip']).toBe('203.0.113.9');
    expect(seen?.headers['x-forwarded-for']).toBeUndefined();
    expect(seen?.headers['sb-forwarded-for']).toBeUndefined();
  });

  // Issue #277: Supabase Auth authenticates /user, /logout, /reauthenticate and /factors with the user's access token
  // and accepts the tokens its OAuth server issues to third-party clients there; the proxy refuses them (same rule as
  // the kernel's verifier, issue #272).
  describe('tokens issued to OAuth clients', () => {
    const now = Math.floor(Date.now() / 1000);
    const browser = {
      iss: 'http://localhost:8080/auth/v1',
      aud: 'authenticated',
      sub: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      exp: now + 900,
      role: 'authenticated',
      email: 'user@example.com',
      session_id: '2d0c6f1e-5b7a-4c3d-9e8f-1a2b3c4d5e6f',
      aal: 'aal1',
      amr: [{ method: 'password', timestamp: now }],
    };
    const oauthAmr = [{ method: 'oauth_provider/authorization_code', timestamp: now }];
    const refused: Array<[string, string]> = [
      ['a client_id and scope as the OAuth server issues them', `Bearer ${jws({ ...browser, client_id: randomUUID(), scope: 'openid email', amr: oauthAmr })}`],
      ['a client_id with a browser amr', `Bearer ${jws({ ...browser, client_id: randomUUID() })}`],
      ['an empty client_id', `Bearer ${jws({ ...browser, client_id: '' })}`],
      ['a null client_id', `Bearer ${jws({ ...browser, client_id: null })}`],
      ['the OAuth amr without client_id (MFA verify on the OAuth session)', `Bearer ${jws({ ...browser, aal: 'aal2', amr: [{ method: 'totp', timestamp: now }, ...oauthAmr] })}`],
      ['the OAuth amr as a bare string', `Bearer ${jws({ ...browser, amr: ['oauth_provider/authorization_code'] })}`],
      ['a lower-case scheme and extra spaces', `bearer   ${jws({ ...browser, client_id: randomUUID() })}  `],
    ];
    const routes: Array<[string, string, string | undefined]> = [
      ['GET', '/user', undefined],
      ['PUT', '/user', '{"email":"attacker@example.com"}'],
      ['POST', '/logout?scope=global', undefined],
      ['GET', '/reauthenticate', undefined],
      ['POST', '/factors', '{"factor_type":"totp"}'],
      ['POST', '/factors/8f0c7b1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f/challenge', '{}'],
      ['POST', '/factors/8f0c7b1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f/verify', '{"challenge_id":"x","code":"123456"}'],
      ['DELETE', '/factors/8f0c7b1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f', undefined],
      ['POST', '/token?grant_type=password', '{}'],
    ];
    // What the fake upstream last saw (a function, so TypeScript does not narrow `seen` to null after a reset).
    const observed = () => seen;
    const send = (method: string, path: string, authorization: string, body?: string) =>
      app.request(`/auth/v1${path}`, { method, headers: { authorization, 'content-type': 'application/json' }, body: body ?? null });

    for (const [label, authorization] of refused) {
      it(`refuses ${label} on every forwarded route, before upstream and the email budget`, async () => {
        const token = authorization.trim().split(/\s+/)[1] ?? '';
        const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
        try {
          for (const [method, path, body] of routes) {
            seen = null;
            reserved = 0;
            const response = await send(method, path, authorization, body);
            expect(response.status, `${method} ${path}`).toBe(401);
            const text = await response.text();
            expect(JSON.parse(text)).toEqual({ code: 401, error_code: 'OAUTH_CLIENT_TOKEN_REFUSED', msg: expect.any(String) });
            expect(text).not.toContain(token);
            expect(observed(), `${method} ${path} reached upstream`).toBeNull();
            expect(reserved).toBe(0);
          }
          for (const log of logs) expect(log).not.toHaveBeenCalled();
        } finally {
          for (const log of logs) log.mockRestore();
        }
      });
    }

    it('forwards browser tokens unchanged', async () => {
      const tokens = [
        `Bearer ${jws(browser)}`,
        `Bearer ${jws({ ...browser, aal: 'aal2', amr: [{ method: 'totp', timestamp: now }, { method: 'password', timestamp: now }] })}`,
        `Bearer ${jws({ ...browser, amr: [{ method: 'oauth', provider: 'google', timestamp: now }] })}`,
        `Bearer ${jws({ ...browser, amr: [{ method: 'otp', timestamp: now }], is_anonymous: false })}`,
        // The anon key auth-js sends before sign-in.
        `Bearer ${jws({ iss: 'supabase', role: 'anon', exp: now + 3600 })}`,
      ];
      for (const authorization of tokens) {
        for (const [method, path, body] of routes) {
          seen = null;
          const response = await send(method, path, authorization, body);
          expect(response.status, `${method} ${path}`).toBe(200);
          expect(observed()?.path).toBe(path);
          expect(observed()?.headers.authorization).toBe(authorization);
        }
      }
    });

    it('forwards malformed tokens unchanged, for Supabase Auth to reject', async () => {
      const malformed = [
        'Bearer not-a-jwt',
        `Bearer ${jws('{"client_id":"x"', true)}`,
        `Bearer ${jws(['client_id'])}`,
        `Bearer ${jws('null', true)}`,
        `Bearer ${jws({ client_id: 'x' }).split('.').slice(0, 2).join('.')}`,
        `Bearer ${jws({ client_id: 'x' })}.extra.parts`,
        `Bearer ${Buffer.from('{"alg":"none"}').toString('base64url')}..sig`,
        `Bearer ${jws({ client_id: 'x' })} trailing`,
        `Basic ${Buffer.from('user:pass').toString('base64')}`,
        `Token ${jws({ client_id: 'x' })}`,
      ];
      for (const authorization of malformed) {
        seen = null;
        const response = await send('GET', '/user', authorization);
        expect(response.status, authorization).toBe(200);
        expect(observed()?.headers.authorization).toBe(authorization);
      }
    });
  });
});

describe('inbound email on the API', () => {
  const INBOUND_SECRET = 'y'.repeat(32);
  // A rotation under way (#1214): the old value the mail worker may still send.
  const INBOUND_SECRET_PREVIOUS = 'w'.repeat(32);
  let touched: string[] = [];
  // What the enqueue definer answers: true (queued), false (already pending) or an error.
  let enqueue: () => boolean = () => true;
  const app = createHttpApp({
    config: loadConfig({
      DATABASE_URL: 'postgres://localhost/x',
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: 'crove-auth',
      INBOUND_DOMAIN: 'in.test',
      INBOUND_SECRET,
      INBOUND_SECRET_PREVIOUS,
      WEB_DIST: '/nonexistent',
    }),
    runtime: {
      installed: () => true,
      modules: () => ['kernel', 'finance'],
      orgless: async () => {
        touched.push('enqueue');
        return enqueue();
      },
    } as unknown as Runtime,
    store: {
      put: async (key: string) => {
        touched.push(key);
        return 'content:test';
      },
      get: async () => new Uint8Array(),
      delete: async (key: string) => {
        touched.push(`delete ${key}`);
      },
    },
    authenticate: async () => {
      throw new Error('not used');
    },
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
  const deliver = (headers: Record<string, string>, body = 'Subject: x\r\n\r\nhello') =>
    app.request('/api/inbound/email', { method: 'POST', headers, body });

  it('stores and enqueues the raw message and answers 202, without parsing it', async () => {
    touched = [];
    const response = await deliver({ authorization: `Bearer ${INBOUND_SECRET}`, 'x-ludy-recipient': `${'a'.repeat(24)}@in.test` });
    expect(response.status).toBe(202);
    expect(touched).toEqual([expect.stringMatching(/^inbound\/[0-9a-f]{64}$/), 'enqueue']);
  });

  it('deletes its blob again when the message is already pending or the backlog is full', async () => {
    const headers = { authorization: `Bearer ${INBOUND_SECRET}` };
    try {
      touched = [];
      enqueue = () => false;
      expect((await deliver(headers)).status).toBe(202);
      expect(touched).toEqual([expect.stringMatching(/^inbound\//), 'enqueue', `delete ${touched[0]}`]);

      touched = [];
      enqueue = () => {
        throw new DomainError('OVERLOADED', 503, 'busy');
      };
      const response = await deliver(headers);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'OVERLOADED' });
      expect(touched).toEqual([expect.stringMatching(/^inbound\//), 'enqueue', `delete ${touched[0]}`]);
    } finally {
      enqueue = () => true;
    }
  });

  it('accepts the current and the previous secret during a rotation, and refuses any other value (#1214)', async () => {
    const recipient = { 'x-ludy-recipient': `${'a'.repeat(24)}@in.test` };
    for (const secret of [INBOUND_SECRET, INBOUND_SECRET_PREVIOUS]) {
      touched = [];
      expect((await deliver({ authorization: `Bearer ${secret}`, ...recipient })).status).toBe(202);
      expect(touched).toHaveLength(2);
    }
    touched = [];
    for (const wrong of ['v'.repeat(32), INBOUND_SECRET.slice(1), `${INBOUND_SECRET}y`, `${INBOUND_SECRET}${INBOUND_SECRET_PREVIOUS}`, '']) {
      expect((await deliver({ authorization: `Bearer ${wrong}`, ...recipient })).status, wrong).toBe(401);
    }
    expect((await deliver({ authorization: INBOUND_SECRET, ...recipient })).status).toBe(401);
    expect((await deliver(recipient)).status).toBe(401);
    expect(touched).toEqual([]);
  });

  it('compares every secret, over digests of one length (#1214)', () => {
    expect(secretMatches(`Bearer ${INBOUND_SECRET}`, [INBOUND_SECRET])).toBe(true);
    expect(secretMatches(`Bearer ${INBOUND_SECRET_PREVIOUS}`, [INBOUND_SECRET, INBOUND_SECRET_PREVIOUS])).toBe(true);
    expect(secretMatches(`Bearer ${INBOUND_SECRET_PREVIOUS}`, [INBOUND_SECRET])).toBe(false);
    expect(secretMatches(undefined, [INBOUND_SECRET])).toBe(false);
    expect(secretMatches('Bearer ', [INBOUND_SECRET])).toBe(false);
    expect(secretMatches(`Bearer ${INBOUND_SECRET}`, [])).toBe(false);
  });

  it('refuses a wrong secret, an empty body, and malformed or reserved addresses before storing anything, and accepts valid slug recipients (#7612)', async () => {
    touched = [];
    expect((await deliver({ authorization: 'Bearer nope' })).status).toBe(401);
    expect((await deliver({ authorization: `Bearer ${INBOUND_SECRET}` }, '')).status).toBe(400);
    for (const bad of ['not a token@in.test', '-bad@in.test', 'postmaster@in.test', 'bounce+short@in.test']) {
      expect((await deliver({ authorization: `Bearer ${INBOUND_SECRET}`, 'x-ludy-recipient': bad })).status, bad).toBe(404);
    }
    expect(touched).toEqual([]);
    expect((await deliver({ authorization: `Bearer ${INBOUND_SECRET}`, 'x-ludy-recipient': 'cong-ty-tnhh-dos@in.test' })).status).toBe(202);
    expect(touched).toHaveLength(2);
  });

  it('keeps raw messages under their own key scheme on local disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crove-store-'));
    try {
      const store = new LocalDiskStore(root);
      const bytes = new TextEncoder().encode('raw message');
      const key = inboundKey(newInboundBlobId());
      await store.put(key, bytes);
      expect(await store.get(key)).toEqual(bytes);
      await store.delete(key);
      await expect(store.get(key)).rejects.toThrow();
      await expect(store.delete(key)).resolves.toBeUndefined();
      await expect(store.put('inbound/../escape', bytes)).rejects.toThrow(/invalid storage key/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('store errors on the file routes', () => {
  const user: AuthUser = { userId: randomUUID(), email: 'owner@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
  const orgId = randomUUID();
  const storageKey = `org/${orgId}/${'a'.repeat(64)}`;
  const headers = { authorization: 'Bearer t', [ORG_HEADER]: 'acme' };
  let failure: Error = new Error('unset');
  const failing: BlobStore = {
    put: async () => {
      throw failure;
    },
    get: async () => {
      throw failure;
    },
    delete: async () => undefined,
  };
  const app = createHttpApp({
    config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
    runtime: {
      installed: () => true,
      modules: () => ['kernel', 'finance'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'owner' }],
      query: async () => ({ filename: 'hd.xml', content_type: 'application/xml', storage_key: storageKey }),
      // The org's upload cap (#7253) is asked before the blob is written: here it admits.
      execute: async () => ({ counted: true }),
    } as unknown as Runtime,
    store: failing,
    authenticate: async () => user,
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
  const download = () => app.request(`/api/files/${randomUUID()}`, { headers });
  const upload = () => {
    const form = new FormData();
    form.append('file', new File([FIXTURE], 'hd.xml', { type: 'application/xml' }));
    return app.request('/api/files', { method: 'POST', body: form, headers });
  };

  it('answers 404 for a missing blob and 409 for a key that holds other bytes', async () => {
    failure = new BlobNotFoundError(storageKey);
    const missing = await download();
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ code: 'NOT_FOUND', message: 'Không tìm thấy tệp' });

    failure = new BlobConflictError(storageKey);
    const conflict = await upload();
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ code: 'CONFLICT', message: 'Tệp đã tồn tại với nội dung khác' });
  });

  it('keeps other store failures, such as a refused read, a 500 without details', async () => {
    failure = new BlobStoreAccessError('crove-files', storageKey, new Error('AccessDenied'));
    const denied = await download();
    expect(denied.status).toBe(500);
    expect(await denied.json()).toEqual({ code: 'INTERNAL', message: 'Lỗi hệ thống' });
  });
});

describe('ZIP uploads (bulk intake, #314)', () => {
  const user: AuthUser = { userId: randomUUID(), email: 'member@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
  const orgId = randomUUID();
  const headers = { authorization: 'Bearer t', [ORG_HEADER]: 'acme' };
  const stored = new Map<string, Uint8Array>();
  const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
  const store: BlobStore = {
    put: async (key, bytes) => {
      stored.set(key, bytes);
      return undefined as unknown as string;
    },
    get: async () => {
      throw new BlobNotFoundError('x');
    },
    delete: async () => undefined,
  };
  const app = createHttpApp({
    config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
    runtime: {
      installed: () => true,
      appOn: async () => true,
      modules: () => ['kernel', 'finance'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
      execute: async (name: string, input: Record<string, unknown>) => {
        executed.push({ name, input });
        return { fileId: randomUUID(), duplicate: false };
      },
    } as unknown as Runtime,
    store,
    authenticate: async () => user,
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
  const post = (bytes: Uint8Array<ArrayBuffer>, name: string, purpose?: string) => {
    const form = new FormData();
    if (purpose) form.append('purpose', purpose);
    form.append('file', new File([bytes], name, { type: 'application/octet-stream' }));
    return app.request('/api/files', { method: 'POST', body: form, headers });
  };
  const zip = buildZip([{ name: 'hd-001.xml', data: FIXTURE }]);

  it('stores a ZIP of documents as a file for the worker to open, by its content', async () => {
    const response = await post(zip, 'Thang 10.ZIP');
    expect(response.status).toBe(200);
    const ingest = executed.at(-1);
    expect(ingest?.name).toBe('kernel.file.ingest');
    expect(ingest?.input).toMatchObject({ contentType: 'application/zip', filename: 'Thang 10.zip', source: 'upload', sizeBytes: zip.byteLength });
    expect(stored.get(String(ingest?.input.storageKey))).toEqual(zip);
  });

  it('refuses a ZIP as a Social image, and other archives as documents', async () => {
    const count = executed.length;
    const social = await post(zip, 'anh.zip', 'social');
    expect(social.status).toBe(415);
    const rar = await post(new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x01]), 'thang-10.rar');
    expect(rar.status).toBe(415);
    expect(await rar.json()).toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    expect(executed.length).toBe(count);
  });

  it('stores the signed agreement of an invoice correction as a file of source agreement, a PDF or an image and nothing else (#2504)', async () => {
    const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n'), 1, 2, 3]);
    const ok = await post(pdf, 'bien-ban.pdf', 'agreement');
    expect(ok.status).toBe(200);
    const ingest = executed.at(-1);
    expect(ingest?.name).toBe('kernel.file.ingest');
    expect(ingest?.input).toMatchObject({ contentType: 'application/pdf', source: 'agreement', sizeBytes: pdf.byteLength });
    // The photo or scan of the signed paper is accepted too, whatever the extension says: the content decides.
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 7, 0]);
    for (const [bytes, type] of [[jpg, 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']] as const) {
      expect((await post(bytes, 'scan.bin', 'agreement')).status).toBe(200);
      expect(executed.at(-1)?.input).toMatchObject({ contentType: type, source: 'agreement' });
    }
    // An invoice XML or an archive is no agreement, and nothing is recorded for it.
    const count = executed.length;
    const xml = await post(FIXTURE, 'hd.xml', 'agreement');
    expect(xml.status).toBe(415);
    expect(await xml.json()).toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    expect((await post(zip, 'bien-ban.zip', 'agreement')).status).toBe(415);
    expect(executed.length).toBe(count);
  });

  it('stores a standalone TK 141 receipt as source expense_receipt for PDF or image only (#13193)', async () => {
    const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n'), 4, 5, 6]);
    const ok = await post(pdf, 'hoa-don-taxi.pdf', 'expense_receipt');
    expect(ok.status).toBe(200);
    const ingest = executed.at(-1);
    expect(ingest?.name).toBe('kernel.file.ingest');
    expect(ingest?.input).toMatchObject({
      contentType: 'application/pdf',
      source: 'expense_receipt',
      sizeBytes: pdf.byteLength,
    });
    // Photos and scans of receipts are accepted based on sniffed bytes regardless of filename extension.
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 7, 0]);
    for (const [bytes, type] of [[jpg, 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']] as const) {
      expect((await post(bytes, 'receipt.bin', 'expense_receipt')).status).toBe(200);
      expect(executed.at(-1)?.input).toMatchObject({ contentType: type, source: 'expense_receipt' });
    }
    // XML and archives are rejected as standalone receipts, and nothing is ingested.
    const count = executed.length;
    const xml = await post(FIXTURE, 'hd.xml', 'expense_receipt');
    expect(xml.status).toBe(415);
    expect(await xml.json()).toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    expect((await post(zip, 'receipts.zip', 'expense_receipt')).status).toBe(415);
    expect(executed.length).toBe(count);
  });

  it('stores HR certificate evidence as source hr_evidence for PDF or image only and rejects members before storing (#13235)', async () => {
    const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n'), 7, 8, 9]);
    // Member role must be rejected 403 BEFORE kernel.file.ingest or blob storage writes.
    const countBeforeMember = executed.length;
    const memberRes = await post(pdf, 'chung-chi.pdf', 'hr_evidence');
    expect(memberRes.status).toBe(403);
    expect(await memberRes.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(executed.length).toBe(countBeforeMember);

    const adminExecuted: Array<{ name: string; input: Record<string, unknown> }> = [];
    const adminStored: string[] = [];
    const adminApp = createHttpApp({
      config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
      runtime: {
        installed: () => true,
        appOn: async () => true,
        modules: () => ['kernel', 'finance', 'hr'],
        forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'admin' }],
        execute: async (name: string, input: Record<string, unknown>) => {
          adminExecuted.push({ name, input });
          return { fileId: randomUUID(), duplicate: false };
        },
      } as unknown as Runtime,
      store: {
        ...store,
        put: async (key: string) => {
          adminStored.push(key);
          return `content:${key}`;
        },
      },
      authenticate: async () => user,
      pool: {} as pg.Pool,
      aiEnabled: false,
    });
    const postAdmin = (bytes: Uint8Array<ArrayBuffer>, name: string, purpose: string) => {
      const form = new FormData();
      form.append('purpose', purpose);
      form.append('file', new File([bytes], name, { type: 'application/octet-stream' }));
      return adminApp.request('/api/files', { method: 'POST', body: form, headers });
    };

    const ok = await postAdmin(pdf, 'chung-chi.pdf', 'hr_evidence');
    expect(ok.status).toBe(200);
    const ingest = adminExecuted.at(-1);
    expect(ingest?.name).toBe('kernel.file.ingest');
    expect(ingest?.input).toMatchObject({
      contentType: 'application/pdf',
      source: 'hr_evidence',
      sizeBytes: pdf.byteLength,
    });
    expect(adminStored.length).toBe(1);
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 7, 0]);
    for (const [bytes, type] of [[jpg, 'image/jpeg'], [png, 'image/png'], [webp, 'image/webp']] as const) {
      expect((await postAdmin(bytes, 'cert.bin', 'hr_evidence')).status).toBe(200);
      expect(adminExecuted.at(-1)?.input).toMatchObject({ contentType: type, source: 'hr_evidence' });
    }
    const count = adminExecuted.length;
    const xml = await postAdmin(FIXTURE, 'hd.xml', 'hr_evidence');
    expect(xml.status).toBe(415);
    expect(await xml.json()).toMatchObject({ code: 'UNSUPPORTED_TYPE' });
    expect((await postAdmin(zip, 'certs.zip', 'hr_evidence')).status).toBe(415);
    expect(adminExecuted.length).toBe(count);

    // Staged upload pairing: mismatched claim.purpose vs complete purpose involving hr_evidence returns 400 INVALID_PURPOSE.
    const stagedCompleteApp = (claimPurpose: string) =>
      createHttpApp({
        config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
        runtime: {
          installed: () => true,
          appOn: async () => true,
          modules: () => ['kernel', 'finance', 'hr'],
          forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'admin' }],
          execute: async (name: string) => {
            if (name === 'kernel.file.upload.claim') {
              return { stagingKey: `staging/${randomUUID()}`, maxBytes: 25 * 1024 * 1024, purpose: claimPurpose };
            }
            throw new Error(`Unexpected command ${name}`);
          },
        } as unknown as Runtime,
        store: {
          ...store,
          direct: {
            presignUpload: async () => {
              throw new Error('unused');
            },
            presignDownload: async () => null,
            readStaged: async () => {
              throw new Error('should not read staged bytes on purpose mismatch');
            },
          },
        },
        authenticate: async () => user,
        pool: {} as pg.Pool,
        aiEnabled: false,
      });
    const mismatchDown = await stagedCompleteApp('hr_evidence').request(`/api/files/uploads/${randomUUID()}/complete`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'cert.pdf', purpose: 'document' }),
    });
    expect(mismatchDown.status).toBe(400);
    expect(await mismatchDown.json()).toMatchObject({ code: 'INVALID_PURPOSE' });

    const mismatchUp = await stagedCompleteApp('document').request(`/api/files/uploads/${randomUUID()}/complete`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'cert.pdf', purpose: 'hr_evidence' }),
    });
    expect(mismatchUp.status).toBe(400);
    expect(await mismatchUp.json()).toMatchObject({ code: 'INVALID_PURPOSE' });

    const mismatchSelfVsHr = await stagedCompleteApp('hr_evidence').request(`/api/files/uploads/${randomUUID()}/complete`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'id.pdf', purpose: 'hr_self_document' }),
    });
    expect(mismatchSelfVsHr.status).toBe(400);
    expect(await mismatchSelfVsHr.json()).toMatchObject({ code: 'INVALID_PURPOSE' });

    const mismatchHrVsSelf = await stagedCompleteApp('hr_self_document').request(`/api/files/uploads/${randomUUID()}/complete`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'id.pdf', purpose: 'hr_evidence' }),
    });
    expect(mismatchHrVsSelf.status).toBe(400);
    expect(await mismatchHrVsSelf.json()).toMatchObject({ code: 'INVALID_PURPOSE' });
  });

  it('routes hr_self_document uploads for eligible members to source hr_evidence with uploadPurpose tag and rejects unlinked before storing (#14515)', async () => {
    const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n'), 1, 2, 3]);
    const entityId = randomUUID();
    const selfExecuted: Array<{ name: string; input: Record<string, unknown> }> = [];
    const selfStored: string[] = [];
    let allowSelf = true;
    const selfApp = createHttpApp({
      config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
      runtime: {
        installed: () => true,
        appOn: async () => true,
        modules: () => ['kernel', 'finance', 'hr'],
        forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
        query: async (name: string) => {
          if (name === 'kernel.hr_self_document.can_upload') {
            if (!allowSelf) throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên đang làm việc đã liên kết hồ sơ mới tải lên tài liệu tự nộp');
            return { role: 'member', legalEntityId: entityId };
          }
          throw new Error(`Unexpected query ${name}`);
        },
        execute: async (name: string, input: Record<string, unknown>) => {
          selfExecuted.push({ name, input });
          return { fileId: randomUUID(), duplicate: false };
        },
      } as unknown as Runtime,
      store: {
        ...store,
        put: async (key: string) => {
          selfStored.push(key);
          return `content:${key}`;
        },
      },
      authenticate: async () => user,
      pool: {} as pg.Pool,
      aiEnabled: false,
    });
    const postSelf = (bytes: Uint8Array<ArrayBuffer>, name: string) => {
      const form = new FormData();
      form.append('purpose', 'hr_self_document');
      form.append('file', new File([bytes], name, { type: 'application/octet-stream' }));
      return selfApp.request('/api/files', { method: 'POST', body: form, headers });
    };

    const ok = await postSelf(pdf, 'cccd.pdf');
    expect(ok.status).toBe(200);
    expect(selfStored).toHaveLength(1);
    expect(selfExecuted.at(-1)).toMatchObject({
      name: 'kernel.file.ingest',
      input: {
        source: 'hr_evidence',
        uploadPurpose: 'hr_self_document',
        legalEntityId: entityId,
        contentType: 'application/pdf',
      },
    });

    allowSelf = false;
    const denied = await postSelf(pdf, 'cccd-unlinked.pdf');
    expect(denied.status).toBe(403);
    expect(selfStored).toHaveLength(1);
  });
});

describe('the org upload cap on POST /api/files and the staged completion (#7253)', () => {
  const user: AuthUser = { userId: randomUUID(), email: 'member@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
  const orgId = randomUUID();
  const headers = { authorization: 'Bearer t', [ORG_HEADER]: 'acme' };
  const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
  const refused = new DomainError('UPLOAD_LIMIT_REACHED', 429, 'Tổ chức đã tải lên đủ 10240 MB trong 24 giờ qua; hãy thử lại sau 3 giờ', { rule: 'upload_bytes_per_day', retryAfterSeconds: 10_800 });
  const pdf = new Uint8Array([...new TextEncoder().encode('%PDF-1.4\n'), 1, 2, 3]);
  let admit: (input: Record<string, unknown>) => Promise<unknown> = async () => ({ counted: true });
  const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
  const stored: string[] = [];
  const deleted: string[] = [];
  const runtime = {
    installed: () => true,
    modules: () => ['kernel', 'finance'],
    forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
    execute: async (name: string, input: Record<string, unknown>) => {
      executed.push({ name, input });
      if (name === 'kernel.file.upload.admit') return admit(input);
      if (name === 'kernel.file.upload.claim') return { stagingKey: `staging/${randomUUID()}`, maxBytes: 25 * 1024 * 1024 };
      return { fileId: randomUUID(), duplicate: false };
    },
  } as unknown as Runtime;
  const store: BlobStore = {
    put: async (key) => {
      stored.push(key);
      return undefined as unknown as string;
    },
    get: async () => {
      throw new BlobNotFoundError('x');
    },
    delete: async (key) => {
      deleted.push(key);
    },
    direct: { readStaged: async () => ({ bytes: pdf, sha256: sha256Hex(pdf) }) } as unknown as NonNullable<BlobStore['direct']>,
  };
  const app = createHttpApp({ config, runtime, store, authenticate: async () => user, pool: {} as pg.Pool, aiEnabled: false });
  const post = () => {
    const form = new FormData();
    form.append('file', new File([pdf], 'hd.pdf', { type: 'application/pdf' }));
    return app.request('/api/files', { method: 'POST', body: form, headers });
  };
  const complete = () => app.request(`/api/files/uploads/${randomUUID()}/complete`, { method: 'POST', body: JSON.stringify({ filename: 'hd.pdf' }), headers: { ...headers, 'content-type': 'application/json' } });
  const reset = () => {
    executed.length = 0;
    stored.length = 0;
    deleted.length = 0;
  };

  it('asks for the size and the hash of the bytes before it writes, then writes and records', async () => {
    reset();
    admit = async () => ({ counted: true });
    expect((await post()).status).toBe(200);
    expect(executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit', 'kernel.file.ingest']);
    expect(executed[0]?.input).toEqual({ sizeBytes: pdf.byteLength, sha256: sha256Hex(pdf) });
    expect(stored).toHaveLength(1);
  });

  it('refuses a direct upload over the cap with the code and the wait, and writes nothing', async () => {
    reset();
    admit = async () => {
      throw refused;
    };
    const response = await post();
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', message: refused.message });
    expect(stored).toEqual([]);
    expect(executed.map((e) => e.name)).toEqual(['kernel.file.upload.admit']);
  });

  it('refuses a staged completion over the cap, writes nothing and drops the staged object', async () => {
    reset();
    admit = async () => {
      throw refused;
    };
    const response = await complete();
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
    expect(stored).toEqual([]);
    expect(executed.map((e) => e.name)).toEqual(['kernel.file.upload.claim', 'kernel.file.upload.admit']);
    expect(deleted).toHaveLength(1);
  });

  it('fails closed: an error from the count refuses the upload and writes nothing', async () => {
    reset();
    admit = async () => {
      throw new Error('connection terminated');
    };
    expect((await post()).status).toBe(500);
    expect((await complete()).status).toBe(500);
    expect(stored).toEqual([]);
    expect(executed.some((e) => e.name === 'kernel.file.ingest')).toBe(false);
  });
});

describe('uploads through the kernel (#432)', () => {
  const MiB = 1024 * 1024;
  const user: AuthUser = { userId: randomUUID(), email: 'member@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
  const orgId = randomUUID();
  const headers = { authorization: 'Bearer t', [ORG_HEADER]: 'acme' };
  const config = loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' });
  const executed: string[] = [];
  const runtime = {
    installed: () => true,
    appOn: async () => true,
    modules: () => ['kernel', 'finance'],
    forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
    execute: async (name: string) => {
      executed.push(name);
      return { fileId: randomUUID(), duplicate: false };
    },
  } as unknown as Runtime;
  // Each put waits for the test to let it through while `hold` is set, so a request can be kept in flight.
  let hold: Promise<void> | null = null;
  const stored: string[] = [];
  const store = (presigned: boolean): BlobStore => ({
    put: async (key) => {
      await hold;
      stored.push(key);
      return undefined as unknown as string;
    },
    get: async () => {
      throw new BlobNotFoundError('x');
    },
    delete: async () => undefined,
    // Only its presence matters here: the store takes presigned uploads.
    ...(presigned ? { direct: {} as NonNullable<BlobStore['direct']> } : {}),
  });
  const appWith = (presigned: boolean, slots?: { directUploads?: ConcurrencyLimiter; largeUploads?: ConcurrencyLimiter }) =>
    createHttpApp({ config, runtime, store: store(presigned), authenticate: async () => user, pool: {} as pg.Pool, aiEnabled: false, ...slots });
  const pdf = (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode('%PDF-1.4\n'));
    return bytes;
  };
  const png = (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return bytes;
  };
  // The multipart body with its length, as browsers send it (a FormData body alone has no Content-Length here).
  async function post(app: ReturnType<typeof createHttpApp>, bytes: Uint8Array<ArrayBuffer>, name: string, purpose = 'document', withLength = true) {
    const form = new FormData();
    form.append('purpose', purpose);
    form.append('file', new File([bytes], name, { type: 'application/octet-stream' }));
    if (!withLength) return app.request('/api/files', { method: 'POST', body: form, headers });
    const encoded = new Response(form);
    // Read before the body: Bun drops a Response's generated multipart content type once its body has been read (#768).
    const contentType = encoded.headers.get('content-type') ?? '';
    const body = new Uint8Array(await encoded.arrayBuffer());
    return app.request('/api/files', {
      method: 'POST',
      body,
      headers: { ...headers, 'content-type': contentType, 'content-length': String(body.byteLength) },
    });
  }

  it('takes a document of at most 4 MB when the store takes presigned uploads, and refuses a larger one before storing it', async () => {
    const app = appWith(true);
    expect((await post(app, pdf(DIRECT_UPLOAD_MAX_BYTES), 'hd.pdf')).status).toBe(200);
    const count = executed.length;
    const blobs = stored.length;
    const refused = await post(app, pdf(DIRECT_UPLOAD_MAX_BYTES + 1), 'lon.pdf');
    expect(refused.status).toBe(413);
    expect(await refused.json()).toEqual({ code: 'TOO_LARGE', message: 'lon.pdf lớn hơn 4 MB; máy chủ này nhận tệp lớn qua kho lưu trữ (POST /api/files/uploads)' });
    expect(executed.length).toBe(count);
    expect(stored.length).toBe(blobs);
  });

  it('checks membership before a slot is taken, so a stranger to the org holds none', async () => {
    const directUploads = new ConcurrencyLimiter({ total: 1 });
    const app = appWith(true, { directUploads });
    const form = new FormData();
    form.append('file', new File([pdf(1024)], 'a.pdf'));
    const refused = await app.request('/api/files', { method: 'POST', body: form, headers: { ...headers, [ORG_HEADER]: 'other-org', 'content-length': '2048' } });
    expect([403, 404]).toContain(refused.status);
    expect(directUploads.inUse).toBe(0);
  });

  it('keeps the other limits: documents up to 25 MB on a store without presigned uploads, Social images with them', async () => {
    expect((await post(appWith(false), pdf(5 * MiB), 'hd.pdf')).status).toBe(200);
    expect((await post(appWith(true), png(5 * MiB), 'anh.png', 'social')).status).toBe(200);
    const tooLarge = await post(appWith(false), pdf(MAX_UPLOAD_BYTES + 1), 'lon.pdf');
    expect(tooLarge.status).toBe(413);
  });

  it('holds a direct-upload slot per body and answers 503 UPLOAD_BUSY with Retry-After when they are all taken', async () => {
    const directUploads = new ConcurrencyLimiter({ total: 1 });
    const app = appWith(true, { directUploads });
    let open = () => {};
    hold = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = post(app, pdf(1024), 'a.pdf');
    await vi.waitFor(() => expect(directUploads.inUse).toBe(1));
    const busy = await post(app, pdf(1024), 'b.pdf');
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('3');
    expect(await busy.json()).toMatchObject({ code: 'UPLOAD_BUSY' });
    open();
    hold = null;
    expect((await first).status).toBe(200);
    expect(directUploads.inUse).toBe(0);
    expect((await post(app, pdf(1024), 'b.pdf')).status).toBe(200);
    expect(directUploads.inUse).toBe(0);
  });

  it('gives a body without a length a large slot, taken before the body is read', async () => {
    const directUploads = new ConcurrencyLimiter({ total: 4 });
    const largeUploads = new ConcurrencyLimiter({ total: 1, perKey: 1 });
    const app = appWith(false, { directUploads, largeUploads });
    let open = () => {};
    hold = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = post(app, pdf(1024), 'a.pdf', 'document', false);
    await vi.waitFor(() => expect(largeUploads.inUse).toBe(1));
    expect(directUploads.inUse).toBe(0);
    expect((await post(app, pdf(1024), 'b.pdf', 'document', false)).status).toBe(503);
    open();
    hold = null;
    expect((await first).status).toBe(200);
    // A body with its length takes a direct-upload slot.
    expect((await post(app, pdf(1024), 'c.pdf')).status).toBe(200);
    expect(largeUploads.inUse + directUploads.inUse).toBe(0);
  });
});

// #2121: exports of the books are bounded per process; one past the limit is refused at once with 503 EXPORT_BUSY and
// Retry-After, a slot is free again when the export is done (or failed), and one user cannot hold every slot.
describe('export slots', () => {
  const orgId = randomUUID();
  const users: Record<string, AuthUser> = {
    a: { userId: randomUUID(), email: 'a@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null },
    b: { userId: randomUUID(), email: 'b@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null },
  };
  let gate: Promise<void> = Promise.resolve();
  let failure: Error | null = null;
  const exports = new ConcurrencyLimiter({ total: 2 });
  const app = createHttpApp({
    config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
    runtime: {
      installed: () => true,
      modules: () => ['kernel', 'finance'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'owner' }],
      query: async () => {
        await gate;
        if (failure) throw failure;
        return [];
      },
      execute: async () => ({}),
    } as unknown as Runtime,
    store: {} as BlobStore,
    authenticate: async (header) => users[String(header).replace('Bearer ', '')] ?? users['a']!,
    pool: {} as pg.Pool,
    aiEnabled: false,
    exports,
  });
  const journal = (who: 'a' | 'b') => app.request('/api/export/journal.xlsx', { headers: { authorization: `Bearer ${who}`, [ORG_HEADER]: 'acme' } });
  const hold = () => {
    let open!: () => void;
    gate = new Promise<void>((resolve) => (open = resolve));
    return open;
  };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it('refuses an export past the limit with EXPORT_BUSY and Retry-After, and takes the next one when a slot is free', async () => {
    expect(exports.perKey).toBe(1);
    const open = hold();
    const first = journal('a');
    await settle();
    expect(exports.inUse).toBe(1);

    // The same user may not hold a second slot, though one is free.
    const same = await journal('a');
    expect(same.status).toBe(503);
    expect(same.headers.get('retry-after')).toBe('5');
    expect(await same.json()).toMatchObject({ code: 'EXPORT_BUSY' });

    // Another user takes the other slot; a third export of anyone is refused.
    const second = journal('b');
    await settle();
    expect(exports.inUse).toBe(2);
    expect((await journal('a')).status).toBe(503);
    expect((await journal('b')).status).toBe(503);
    // Every export route is behind the same slots, not only the journal.
    for (const path of ['/api/export/ledger.xlsx', '/api/export/vat.xlsx', '/api/export/misa/sales.xlsx', '/api/export/statements-htkk.xml']) {
      const refused = await app.request(path, { headers: { authorization: 'Bearer b', [ORG_HEADER]: 'acme' } });
      expect(refused.status, path).toBe(503);
      expect(await refused.json(), path).toMatchObject({ code: 'EXPORT_BUSY' });
    }
    // The two household worksheets are POST (#5324: the typed amounts travel in a JSON body, never in a URL) and are behind the same slots: refused at once, before the body is read, with Retry-After.
    const worksheets: Array<[string, Record<string, unknown>]> = [
      ['/api/export/household-cnkd.xlsx', { legalEntityId: randomUUID(), year: 2026, quarter: 3 }],
      ['/api/export/household-qtt.xlsx', { legalEntityId: randomUUID(), year: 2026 }],
    ];
    for (const [path, input] of worksheets) {
      for (const who of ['a', 'b']) {
        const refused = await app.request(path, {
          method: 'POST',
          headers: { authorization: `Bearer ${who}`, [ORG_HEADER]: 'acme', 'content-type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(refused.status, `${who} ${path}`).toBe(503);
        expect(refused.headers.get('retry-after'), `${who} ${path}`).toBe('5');
        expect(await refused.json(), `${who} ${path}`).toMatchObject({ code: 'EXPORT_BUSY' });
      }
    }
    // A refused POST takes no slot and gives none back: the two held exports are still the only ones in use.
    expect(exports.inUse).toBe(2);

    open();
    for (const done of await Promise.all([first, second])) {
      expect(done.status).toBe(200);
      // A real xlsx: a zip.
      expect(new Uint8Array(await done.arrayBuffer()).subarray(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
    }
    expect(exports.inUse).toBe(0);
    expect((await journal('a')).status).toBe(200);
  });

  it('gives the slot back when the export fails', async () => {
    failure = new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'no');
    try {
      expect((await journal('a')).status).toBe(403);
      expect(exports.inUse).toBe(0);
    } finally {
      failure = null;
    }
  });
});

describe('org export owner-run route (#4137)', () => {
  const orgId = randomUUID();
  const owner: AuthUser = { userId: randomUUID(), email: 'owner@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
  const view: OrgExportView = { status: 'active', requestedAt: null, ownerRunTables: [], export: null };
  const stream = vi.fn();
  const app = createHttpApp({
    config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'crove-auth', WEB_DIST: '/nonexistent' }),
    runtime: {
      installed: () => true,
      modules: () => ['kernel'],
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'owner' }],
      query: async (name: string) => {
        if (name === 'kernel.org.export.get') return view;
        throw new Error(`unexpected query ${name}`);
      },
      execute: async () => ({}),
      stream,
    } as unknown as Runtime,
    store: {} as BlobStore,
    authenticate: async () => owner,
    pool: {} as pg.Pool,
    aiEnabled: false,
  });

  it('refuses owner-run export tables on an active org with the shared ORG_NOT_OFFBOARDING message', async () => {
    for (const table of ['meetings.glossary_term', 'hr.payroll_employee']) {
      const response = await app.request(`/api/org-export/${table}`, {
        headers: { authorization: 'Bearer owner', [ORG_HEADER]: 'acme' },
      });
      expect(response.status, table).toBe(409);
      expect(await response.json(), table).toEqual({
        code: ORG_NOT_OFFBOARDING,
        message: 'Chỉ tải được các tệp này khi tổ chức đang được đóng',
      });
    }
    expect(stream).not.toHaveBeenCalled();
  });
});

describe('LUDY_* env vars and x-ludy-* headers contract legacy shims (#3972)', () => {
  const base = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' };

  it('reads LUDY_* env vars and ignores retired CROVE_* fallback env vars', () => {
    const keyA = Buffer.alloc(32, 7).toString('base64');
    const cfg = loadConfig({ ...base, LUDY_CONTEXT_TOKEN_KEY: keyA, CROVE_CONTEXT_TOKEN_KEY: 'ignored', CROVE_BUILD_TIME: '2026-11-22T01:00:00Z' });
    expect(cfg.LUDY_CONTEXT_TOKEN_KEY).toBe(keyA);
    expect(cfg.LUDY_BUILD_TIME).toBeUndefined();
    expect((cfg as Record<string, unknown>).CROVE_CONTEXT_TOKEN_KEY).toBeUndefined();
    expect((cfg as Record<string, unknown>).CROVE_MODULES).toBeUndefined();
  });

  it('requires x-ludy-org and ignores retired x-crove-org headers on routes and /api/rpc/*', async () => {
    const orgId = randomUUID();
    const betaId = randomUUID();
    const seenOrgIds: string[] = [];
    const owner: AuthUser = { userId: randomUUID(), email: 'owner@example.com', name: null, aal: 'aal1', sessionId: randomUUID(), mfaAt: null };
    const app = createHttpApp({
      config: loadConfig(base),
      runtime: {
        installed: () => true,
        modules: () => ['kernel'],
        forUser: async () => [
          { orgId, slug: 'acme', name: 'Acme', role: 'owner' },
          { orgId: betaId, slug: 'beta', name: 'Beta', role: 'owner' },
        ],
        query: async (name: string, _input: unknown, ctx?: { orgId?: string }) => {
          if (ctx?.orgId) seenOrgIds.push(ctx.orgId);
          return name === 'kernel.member.invites.list' ? [] : { status: 'active', requestedAt: null, ownerRunTables: [], export: null };
        },
        execute: async () => ({}),
      } as unknown as Runtime,
      store: {} as BlobStore,
      authenticate: async () => owner,
      pool: {} as pg.Pool,
      aiEnabled: false,
    });

    for (const headers of [
      { [ORG_HEADER]: 'acme' },
      { [ORG_HEADER]: 'acme', 'x-crove-org': 'beta' },
    ]) {
      const response = await app.request('/api/org-export/meetings.glossary_term', { headers: { authorization: 'Bearer owner', ...headers } });
      expect(response.status, JSON.stringify(headers)).toBe(409);
      expect(await response.json()).toMatchObject({ code: ORG_NOT_OFFBOARDING });
    }

    const legacyOnlyRoute = await app.request('/api/org-export/meetings.glossary_term', {
      headers: { authorization: 'Bearer owner', 'x-crove-org': 'acme' },
    });
    expect(legacyOnlyRoute.status).toBe(400);

    const primaryAndLegacyRpc = await app.request('/api/rpc/org/listInvites', {
      method: 'POST',
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json', [ORG_HEADER]: 'acme', 'x-crove-org': 'beta' },
      body: '{}',
    });
    expect(primaryAndLegacyRpc.status).toBe(200);
    expect(seenOrgIds.at(-1)).toBe(orgId);

    const legacyOnlyRpc = await app.request('/api/rpc/org/listInvites', {
      method: 'POST',
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json', 'x-crove-org': 'acme' },
      body: '{}',
    });
    expect(legacyOnlyRpc.status).toBe(400);
    expect(await legacyOnlyRpc.json()).toMatchObject({ json: { code: 'ORG_REQUIRED' } });
  });

  it('reads x-ludy-invite only, ignores x-crove-invite, and drops x-ludy-invite before upstream forwarding', async () => {
    const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];
    const upstream = createServer((req, res) => {
      seen.push({ path: req.url ?? '', headers: req.headers });
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = upstream.address() as AddressInfo;
      const validToken = 'a'.repeat(43);
      const otherToken = 'b'.repeat(43);
      let checkedTokens: string[] = [];
      const app = createHttpApp({
        config: loadConfig({ ...base, AUTH_UPSTREAM_URL: `http://127.0.0.1:${port}`, AUTH_SIGNUP_POLICY: 'invite_only' }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        emailLimiter: {
          reserve: async () => ({ allowed: true, reservation: 'slot' }),
          release: async () => {},
        },
        signupRefusalLimiter: {
          reserve: async () => ({ allowed: true, release: async () => {} }),
        },
        signupInviteChecks: {
          held: async () => false,
          matches: async (_email, token) => {
            checkedTokens.push(token);
            return token === validToken;
          },
        },
      });

      const signup = (headers: Record<string, string>) =>
        app.request('/auth/v1/signup', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ email: 'invited@example.test', password: 'correct-horse-battery-staple' }),
        });

      seen.length = 0;
      checkedTokens = [];
      const primaryRes = await signup({ 'x-ludy-invite': validToken, 'x-crove-invite': otherToken });
      expect(primaryRes.status).toBe(200);
      expect(checkedTokens).toEqual([validToken]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.headers['x-ludy-invite']).toBeUndefined();
      expect(seen[0]?.headers['x-crove-invite']).toBeUndefined();

      seen.length = 0;
      checkedTokens = [];
      const legacyOnly = await signup({ 'x-crove-invite': validToken });
      expect(legacyOnly.status).toBe(403);
      expect(checkedTokens).toEqual([]);
      expect(seen).toHaveLength(0);

      seen.length = 0;
      const proxied = await app.request('/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ludy-invite': validToken, 'x-crove-invite': otherToken },
        body: '{}',
      });
      expect(proxied.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.headers['x-ludy-invite']).toBeUndefined();
      expect(seen[0]?.headers['x-crove-invite']).toBeUndefined();

      const allowlistApp = createHttpApp({
        config: loadConfig({ ...base, AUTH_UPSTREAM_URL: `http://127.0.0.1:${port}`, AUTH_SIGNUP_POLICY: 'allowlist', AUTH_SIGNUP_ALLOWED_DOMAINS: 'allowed.test' }),
        runtime: { installed: () => true, modules: () => ['kernel'] } as unknown as Runtime,
        store: {} as BlobStore,
        authenticate: async () => {
          throw new Error('not used');
        },
        pool: {} as pg.Pool,
        aiEnabled: false,
        emailLimiter: {
          reserve: async () => ({ allowed: true, reservation: 'slot' }),
          release: async () => {},
        },
        signupRefusalLimiter: {
          reserve: async () => ({ allowed: true, release: async () => {} }),
        },
        signupInviteChecks: {
          held: async () => true,
          matches: async (_email, token) => token === validToken,
        },
      });
      seen.length = 0;
      const allowlistLegacy = await allowlistApp.request('/auth/v1/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-crove-invite': validToken },
        body: JSON.stringify({ email: 'newcomer@allowed.test', password: 'correct-horse-battery-staple' }),
      });
      expect(allowlistLegacy.status).toBe(403);
      expect(seen).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('reads x-ludy-recipient only and fails closed when only retired x-crove-recipient is sent', async () => {
    const INBOUND_SECRET = 'z'.repeat(32);
    const stored: string[] = [];
    const seenRecipients: Array<string | null> = [];
    const connection: DatabaseConnection = {
      executeQuery: async <R>(query: CompiledQuery) => {
        seenRecipients.push((query.parameters[3] as string | null) ?? null);
        return { rows: [{ queued: true }] } as QueryResult<R>;
      },
      streamQuery: () => {
        throw new Error('not used');
      },
    };
    const fakeDb = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => ({
          init: async () => {},
          acquireConnection: async () => connection,
          beginTransaction: async () => {},
          commitTransaction: async () => {},
          rollbackTransaction: async () => {},
          releaseConnection: async () => {},
          destroy: async () => {},
        }),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }) as unknown as Db;
    const app = createHttpApp({
      config: loadConfig({ ...base, INBOUND_DOMAIN: 'in.test', INBOUND_SECRET }),
      runtime: {
        installed: () => true,
        modules: () => ['kernel'],
        orgless: async <T>(fn: (db: Db) => Promise<T>) => fn(fakeDb),
      } as unknown as Runtime,
      store: {
        put: async (key: string) => {
          stored.push(key);
          return 'content:test';
        },
        get: async () => new Uint8Array(),
        delete: async () => {},
      } as unknown as BlobStore,
      authenticate: async () => {
        throw new Error('not used');
      },
      pool: {} as pg.Pool,
      aiEnabled: false,
    });
    const addr = `${'a'.repeat(24)}@in.test`;
    const badAddr = '-bad@in.test';
    const send = (headers: Record<string, string>) =>
      app.request('/api/inbound/email', {
        method: 'POST',
        headers: { authorization: `Bearer ${INBOUND_SECRET}`, ...headers },
        body: 'From: sender@example.test\r\nSubject: Hi\r\n\r\nBody',
      });

    stored.length = 0;
    seenRecipients.length = 0;
    const primary = await send({ 'x-ludy-recipient': addr, 'x-crove-recipient': badAddr });
    expect(primary.status).toBe(202);
    expect(stored).toHaveLength(1);
    expect(seenRecipients).toEqual([addr]);

    stored.length = 0;
    seenRecipients.length = 0;
    const badPrimary = await send({ 'x-ludy-recipient': badAddr, 'x-crove-recipient': addr });
    expect(badPrimary.status).toBe(404);
    expect(stored).toHaveLength(0);
    expect(seenRecipients).toEqual([]);

    stored.length = 0;
    seenRecipients.length = 0;
    const legacyValid = await send({ 'x-crove-recipient': addr });
    expect(legacyValid.status).toBe(400);
    expect(await legacyValid.json()).toMatchObject({ code: 'LEGACY_RECIPIENT_HEADER' });
    expect(stored).toHaveLength(0);
    expect(seenRecipients).toEqual([]);

    stored.length = 0;
    seenRecipients.length = 0;
    const legacyInvalid = await send({ 'x-crove-recipient': badAddr });
    expect(legacyInvalid.status).toBe(400);
    expect(await legacyInvalid.json()).toMatchObject({ code: 'LEGACY_RECIPIENT_HEADER' });
    expect(stored).toHaveLength(0);
    expect(seenRecipients).toEqual([]);

    stored.length = 0;
    seenRecipients.length = 0;
    const headerless = await send({});
    expect(headerless.status).toBe(202);
    expect(stored).toHaveLength(1);
    expect(seenRecipients).toEqual([null]);
  });
});
