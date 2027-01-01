// SPDX-License-Identifier: AGPL-3.0-only
// tools/deploy/compose.pilot.yml (issue #2118) against the real docker-compose.yml, read by `docker compose config`: the
// pilot layout runs api and worker apart, drops the worker's database login from the API, and keeps the all-in-one
// service behind a profile. docker-compose.yml alone must stay what `docker compose up` runs on a laptop.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertSplitRoles, loadConfig } from '../../apps/kernel/src/config.ts';
import { loadProberConfig } from '../../apps/kernel/src/prober.ts';

const repo = resolve(import.meta.dirname, '../..');
// `!reset` and `!override` need compose v2.24; a runner without docker compose skips the file, as deploy.test.ts does.
const version = spawnSync('docker', ['compose', 'version', '--short'], { encoding: 'utf8' });
const [major = 0, minor = 0] = (version.status === 0 ? version.stdout.trim().replace(/^v/, '') : '0.0').split('.').map(Number);
const hasCompose = version.status === 0 && (major > 2 || (major === 2 && minor >= 24));

interface Service {
  image?: string;
  command?: string[];
  stop_grace_period?: string;
  profiles?: string[];
  ports?: unknown[];
  networks?: Record<string, unknown>;
  environment?: Record<string, string | null>;
  volumes?: Array<{ target?: string; read_only?: boolean }>;
  healthcheck?: { disable?: boolean; start_period?: string };
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string | number;
  memswap_limit?: string | number;
  pids_limit?: number;
  stdin_open?: boolean;
  env_file?: unknown;
}

let dir: string;

function config(files: string[], env: Record<string, string> = {}, profiles: string[] = []): Record<string, Service> {
  const args = ['compose', ...files.flatMap((f) => ['-f', f]), ...profiles.flatMap((p) => ['--profile', p]), 'config', '--format', 'json'];
  const res = spawnSync('docker', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, COMPOSE_FILE: '', COMPOSE_PROFILES: '', ...env } });
  expect(res.status, res.stderr).toBe(0);
  return (JSON.parse(res.stdout) as { services: Record<string, Service> }).services;
}

describe.skipIf(!hasCompose)('compose.pilot.yml', { timeout: 60_000 }, () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ludy-pilot-compose-'));
    copyFileSync(join(repo, 'docker-compose.yml'), join(dir, 'docker-compose.yml'));
    copyFileSync(join(repo, 'docker-compose.split.yml'), join(dir, 'docker-compose.split.yml'));
    copyFileSync(join(repo, 'tools/deploy/compose.pilot.yml'), join(dir, 'compose.pilot.yml'));
    // The release pins the images in a generated override, as deploy.sh writes it.
    writeFileSync(join(dir, 'docker-compose.override.yml'), [
        'services:',
        "  ludy: { image: 'registry.example/ludy@sha256:aa', build: !reset null }",
        "  api: { image: 'registry.example/ludy@sha256:aa', build: !reset null }",
        "  api-rolling: { image: 'registry.example/ludy@sha256:aa', build: !reset null }",
        "  worker: { image: 'registry.example/ludy@sha256:aa', build: !reset null }",
        "  ludy-media: { image: 'registry.example/ludy-media@sha256:bb', build: !reset null }",
        '',
      ].join('\n'));
    writeFileSync(join(dir, '.env'), '');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves docker-compose.yml alone: one ludy service running every role and every module', () => {
    const services = config(['docker-compose.yml']);
    expect(services['ludy']?.command).toEqual(['all']);
    expect(services['ludy']?.profiles).toBeUndefined();
    expect(services['ludy']?.environment?.['WORKER_DATABASE_URL']).toContain('ludy_worker');
    expect(services['ludy']?.environment?.['LUDY_MODULES']).toBe('');
    expect(services['ludy']?.networks).toEqual({ default: null, extract: null, media: null, bot: null });
    expect(services['api']).toBeUndefined();
    expect(services['worker']).toBeUndefined();
  });

  it('starts api and worker apart and not the all-in-one service', () => {
    const files = ['docker-compose.yml', 'compose.pilot.yml', 'docker-compose.override.yml'];
    const services = config(files);
    expect(services['ludy']).toBeUndefined();
    expect(services['api']?.command).toEqual(['api']);
    expect(services['worker']?.command).toEqual(['worker']);
    // The release's digest, which deploy.sh pins for both while compose.pilot.yml is on the host.
    expect(services['api']?.image).toBe('registry.example/ludy@sha256:aa');
    expect(services['worker']?.image).toBe('registry.example/ludy@sha256:aa');
    // Without the pins (a stack built from a checkout) they run what `ludy` runs.
    const unpinned = config(['docker-compose.yml', 'compose.pilot.yml']);
    expect(unpinned['api']?.image).toBe('ludy:local');
    expect(unpinned['worker']?.image).toBe('ludy:local');
    // The all-in-one service is one profile away, for a laptop.
    expect(config(files, {}, ['all-in-one'])['ludy']?.profiles).toEqual(['all-in-one']);
  });

  it('keeps the ludy-bot service off by default and hardened: one network, no variables, read-only, no capabilities, a memory limit (#6100)', () => {
    // Off unless the profile is asked for, in every layout; the pilot layout does not carry it and its API is not on its network.
    expect(config(['docker-compose.yml'])['ludy-bot']).toBeUndefined();
    expect(config(['docker-compose.yml', 'compose.pilot.yml'])['ludy-bot']).toBeUndefined();
    const services = config(['docker-compose.yml'], {}, ['bot']);
    const bot = services['ludy-bot'];
    expect(bot?.profiles).toEqual(['bot']);
    // The grant arrives on standard input: only BOT_KERNEL_URL is set (no secrets, no env file, no published port, one network).
    expect(bot?.stdin_open).toBe(true);
    expect(bot?.environment).toEqual({ BOT_KERNEL_URL: 'http://ludy:8080' });
    expect(bot?.env_file).toBeUndefined();
    expect(bot?.ports).toBeUndefined();
    expect(Object.keys(bot?.networks ?? {})).toEqual(['bot']);
    expect(bot?.read_only).toBe(true);
    expect(bot?.cap_drop).toEqual(['ALL']);
    expect(bot?.security_opt).toContain('no-new-privileges:true');
    expect(Number(bot?.mem_limit)).toBe(128 * 1024 * 1024);
    expect(Number(bot?.memswap_limit)).toBe(Number(bot?.mem_limit));
    expect(bot?.pids_limit).toBe(64);
    // Only the kernel shares the bot's network: the database, the sandboxes and the rest are not on it.
    const onBot = Object.entries(services).filter(([, svc]) => Object.keys(svc.networks ?? {}).includes('bot')).map(([name]) => name).sort();
    expect(onBot).toEqual(['ludy', 'ludy-bot']);
    const pilot = config(['docker-compose.yml', 'compose.pilot.yml'], {}, ['bot']);
    expect(Object.keys(pilot['api']?.networks ?? {})).not.toContain('bot');
    expect(Object.keys(pilot['worker']?.networks ?? {})).not.toContain('bot');
  });

  it('keeps the worker database login and the sandbox away from the API', () => {
    const services = config(['docker-compose.yml', 'compose.pilot.yml']);
    const api = services['api'];
    const worker = services['worker'];
    expect(api?.environment).not.toHaveProperty('WORKER_DATABASE_URL');
    expect(api?.environment).not.toHaveProperty('EXTRACT_URL');
    // The API reaches ludy-media (and not ludy-extract): it measures the length of a meeting recording at upload (#2985).
    expect(Object.keys(api?.networks ?? {}).sort()).toEqual(['default', 'media']);
    expect(api?.environment?.['MEDIA_URL']).toBe('http://ludy-media:8095');
    expect(api?.environment?.['DATABASE_URL']).toContain('ludy_app');
    expect(worker?.environment?.['WORKER_DATABASE_URL']).toContain('ludy_worker');
    expect(worker?.environment?.['EXTRACT_URL']).toBe('http://ludy-extract:8090');
    expect(Object.keys(worker?.networks ?? {}).sort()).toEqual(['default', 'extract', 'media']);
    expect(worker?.environment?.['MEDIA_URL']).toBe('http://ludy-media:8095');
    // ludy-media runs in both layouts (the release publishes and pins its image, #2988): no profile keeps it out, and the pin wins over its build.
    const pinned = config(['docker-compose.yml', 'compose.pilot.yml', 'docker-compose.override.yml'])['ludy-media'] as (Service & { image?: string; build?: unknown }) | undefined;
    expect(pinned?.image).toBe('registry.example/ludy-media@sha256:bb');
    expect(pinned?.build).toBeUndefined();
    expect(config(['docker-compose.yml'])['ludy-media']?.profiles).toBeUndefined();
    expect(services['ludy-media']?.profiles).toBeUndefined();
    // Where a recording sits decrypted while it is measured is a tmpfs, not a volume, so a killed container leaves nothing on the host (#2989).
    const media = config(['docker-compose.yml', 'compose.pilot.yml'])['ludy-media'] as (Service & { tmpfs?: string[]; volumes?: unknown[]; mem_limit?: unknown }) | undefined;
    expect(media?.tmpfs?.some((t) => t.startsWith('/data/scratch'))).toBe(true);
    expect(media?.volumes ?? []).toEqual([]);
    // The pilot host has 8 GB: the sandbox is held to about 1 GB of video, with the scratch, the memory and the cap together, and the API refuses by the same cap (#2989).
    const pilot = config(['docker-compose.yml', 'compose.pilot.yml']);
    const pilotMedia = pilot['ludy-media'] as (Service & { tmpfs?: string[]; mem_limit?: unknown; memswap_limit?: unknown }) | undefined;
    expect(pilotMedia?.tmpfs).toEqual(['/tmp:size=64m,noexec,nosuid', '/data/scratch:size=1g,mode=0700,uid=1000,gid=1000,noexec,nosuid']);
    expect(String(pilotMedia?.mem_limit)).toBe('1610612736');
    expect(String(pilotMedia?.memswap_limit)).toBe('1610612736');
    expect(pilotMedia?.environment?.['MEDIA_MAX_INPUT_BYTES']).toBe('1000000000');
    expect(pilot['api']?.environment?.['MEDIA_MAX_INPUT_BYTES']).toBe('1000000000');
    // The cap fits inside the scratch (1 GiB = 1073741824), and the memory limit holds the scratch and a decode.
    expect(Number(pilotMedia?.environment?.['MEDIA_MAX_INPUT_BYTES'])).toBeLessThan(1024 ** 3);
    // The default stack keeps the full 2 GB: 2304m of scratch, 4g of memory.
    const full = config(['docker-compose.yml'])['ludy-media'] as (Service & { tmpfs?: string[]; mem_limit?: unknown }) | undefined;
    expect(full?.tmpfs?.[1]).toBe('/data/scratch:size=2304m,mode=0700,uid=1000,gid=1000,noexec,nosuid');
    expect(String(full?.mem_limit)).toBe('4294967296');
    expect(full?.environment?.['MEDIA_MAX_INPUT_BYTES']).toBe('2147483648');
    // Only the API opens a port.
    expect(api?.ports).toHaveLength(1);
    expect(worker?.ports).toBeUndefined();
    expect(worker?.healthcheck?.disable).toBe(true);
  });

  // #2130: what each role keeps of the release's `ludy` service. The lists come from reading which role reads each variable
  // (kernel.ts start(): the api branch builds the HTTP app, the worker branch runs startWorker); see the audit on the issue. A variable in
  // neither list reaches both roles, which is the safe default for a new one.
  const WORKER_ONLY = [
    'ARCHIVE_STORE', 'ARCHIVE_S3_BUCKET', 'ARCHIVE_LOCK_MODE', 'ARCHIVE_RETENTION_DAYS', 'ARCHIVE_LAG_SECONDS', 'ARCHIVE_RESTORE_ALERT_DAYS',
    'ORG_LIMIT_INBOUND_EMAILS_PER_DAY', 'ORG_LIMIT_CONVERSATION_EMAILS_PER_DAY', 'ORG_LIMIT_ATTACHMENT_MB_PER_DAY', 'ORG_LIMIT_EXTRACTION_PAGES_PER_DAY',
    'ORG_LIMIT_AI_COST_PER_DAY', 'ORG_PURGE_MIN_DAYS', 'REFUSAL_TALLY_RETENTION_DAYS', 'OUTBOX_LAG_PAUSE_SECONDS', 'WORKER_DATABASE_POOL_MAX',
    'TRANSCRIBE_API_KEY', 'TRANSCRIBE_API_MODE', 'AI_PRICE_AUDIO_PER_MIN',
    // Already taken away from the API by #2133 and #2118.
    'WORKER_DATABASE_URL', 'EXTRACT_URL',
  ];
  const API_ONLY = ['OAUTH_SERVER', 'OAUTH_JWKS', 'OAUTH_COOKIE_KEYS', 'MCP_ALLOWED_ORIGINS', 'LUDY_CONTEXT_TOKEN_KEY_FILE', 'OPENAI_APPS_CHALLENGE_TOKEN'];
  // What the API and the worker both read, and the issue guessed were worker-only: they must stay on the API.
  const API_NEEDS = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'STORAGE', 'CREDENTIAL_KEY', 'CHANNEL_META_APP_SECRET', 'CHANNEL_ZALO_APP_SECRET', 'CHANNEL_THREADS_APP_SECRET', 'EXPORT_ENCRYPTION_KEY', 'EVIDENCE_LOCK_DAYS', 'EXPORT_RETENTION_DAYS'];

  it('takes the worker-only settings and the archive volume away from the API, and the API-only ones from the worker, and nothing else', () => {
    const all = config(['docker-compose.yml', 'compose.pilot.yml'], {}, ['all-in-one'])['ludy'];
    const pilot = config(['docker-compose.yml', 'compose.pilot.yml']);
    const ludy = Object.keys(all?.environment ?? {});
    const apiKeys = Object.keys(pilot['api']?.environment ?? {}).sort();
    const workerKeys = Object.keys(pilot['worker']?.environment ?? {}).sort();
    // Exactly the lists are gone, and every other variable of ludy reaches both roles, so a new variable stays on both until it is sorted here.
    expect(apiKeys).toEqual(ludy.filter((k) => !WORKER_ONLY.includes(k)).sort());
    expect(workerKeys).toEqual(ludy.filter((k) => !API_ONLY.includes(k)).sort());
    // Every name in the lists exists in ludy (a renamed variable would drop out of the list unnoticed).
    for (const name of [...WORKER_ONLY, ...API_ONLY]) expect(ludy, name).toContain(name);
    for (const name of API_NEEDS) expect(apiKeys, name).toContain(name);
    // Volumes: the API has no archive, keeps files, keys, context-token and the read-only status; the worker keeps the archive.
    const targets = (name: string) => (pilot[name]?.volumes ?? []).map((v) => v.target).sort();
    expect(targets('api')).toEqual(['/data/context-token', '/data/files', '/data/keys', '/data/status']);
    expect(targets('worker')).toEqual(['/data/archive', '/data/files', '/data/keys', '/data/status']);
    expect(pilot['api']?.volumes?.find((v) => v.target === '/data/status')?.read_only).toBe(true);
  });

  it('starts each role on exactly the environment it is left with: a public deployment loads its config and the api role passes its own check', () => {
    const pilot = config(['docker-compose.yml', 'compose.pilot.yml'], {
      PUBLIC_URL: 'https://books.example.com',
      PUBLIC_AUTH_URL: 'https://auth.example.com/auth/v1',
    });
    const strings = (name: string): Record<string, string> =>
      Object.fromEntries(Object.entries(pilot[name]?.environment ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    // The deployment's own secrets, in place of the sample values compose falls back to (config refuses those on a public URL). Made here
    // at random, so no literal in this file looks like a secret to the secret scan.
    const random = () => randomBytes(32).toString('base64');
    const secrets = {
      AUTH_JWT_SECRET: random(),
      AUTH_AUTOCONFIRM: 'false',
      LUDY_CONTEXT_TOKEN_KEY: random(),
      DATABASE_URL: `postgres://ludy_app:${randomBytes(18).toString('hex')}@db:5432/postgres`,
      EXPORT_ENCRYPTION_KEY: random(),
    };
    const workerSecret = { WORKER_DATABASE_URL: `postgres://ludy_worker:${randomBytes(18).toString('hex')}@db:5432/postgres` };
    // The API: loads, refuses nothing of its own, and has none of the worker's.
    const api = loadConfig({ ...strings('api'), ...secrets });
    expect(() => assertSplitRoles(api, 'api')).not.toThrow();
    // The worker: loads without the API's OAuth settings, and turning the endpoint on in the API's environment does not leak to it.
    const worker = loadConfig({ ...strings('worker'), ...secrets, ...workerSecret });
    expect(() => assertSplitRoles(worker, 'worker')).not.toThrow();
    expect(worker.OAUTH_SERVER).toBe('off');
    expect(worker.OAUTH_JWKS).toBeUndefined();
  });

  // #2704: an identity provider of the deployment's own, through the env file alone. Unset, every line is the bundled Supabase Auth.
  it('signs in at the bundled Supabase Auth unless the env file names another provider, which then reaches api, worker and prober', () => {
    const files = ['docker-compose.yml', 'compose.pilot.yml'];
    const bundled = config(files, {}, ['prober']);
    for (const name of ['api', 'worker']) {
      const env = bundled[name]?.environment;
      expect(env?.['AUTH_ISSUER'], name).toBe('crove-auth');
      expect(env?.['AUTH_SESSION_CHECK'], name).toBe('');
      expect(env?.['AUTH_UPSTREAM_URL'], name).toBe('http://auth:9999');
      expect(env?.['AUTH_JWKS_URL'], name).toBe('');
      expect(env?.['AUTH_ALLOWED_EMAILS'], name).toBe('');
    }
    expect(bundled['prober']?.environment?.['PROBER_AUTH_URL']).toBe('http://api:8080/auth/v1');
    const idp = 'https://idp.example.test/auth/v1';
    const remote = config(files, {
      AUTH_ISSUER: idp,
      AUTH_JWKS_URL: `${idp}/.well-known/jwks.json`,
      PUBLIC_AUTH_URL: idp,
      PUBLIC_AUTH_ANON_KEY: 'placeholder-publishable-key',
      AUTH_SESSION_CHECK: 'jwt',
      AUTH_UPSTREAM_URL: '',
      AUTH_ALLOWED_EMAILS: 'owner@example.test',
      PUBLIC_URL: 'https://books.example.com',
    }, ['prober']);
    for (const name of ['api', 'worker']) {
      const env = remote[name]?.environment;
      expect(env?.['AUTH_ISSUER'], name).toBe(idp);
      expect(env?.['AUTH_SESSION_CHECK'], name).toBe('jwt');
      expect(env?.['AUTH_UPSTREAM_URL'], name).toBe('');
      expect(env?.['PUBLIC_AUTH_URL'], name).toBe(idp);
      expect(env?.['AUTH_ALLOWED_EMAILS'], name).toBe('owner@example.test');
    }
    expect(remote['prober']?.environment?.['PROBER_AUTH_URL']).toBe(idp);
    // The kernel boots on exactly that environment, in jwt mode, with no bundled proxy.
    const strings = Object.fromEntries(Object.entries(remote['api']?.environment ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const random = () => randomBytes(32).toString('base64');
    const loaded = loadConfig({
      ...strings,
      AUTH_JWT_SECRET: random(),
      AUTH_AUTOCONFIRM: 'false',
      LUDY_CONTEXT_TOKEN_KEY: random(),
      DATABASE_URL: `postgres://ludy_app:${randomBytes(18).toString('hex')}@db:5432/postgres`,
      EXPORT_ENCRYPTION_KEY: random(),
    });
    expect(loaded.AUTH_SESSION_CHECK).toBe('jwt');
    expect(loaded.AUTH_UPSTREAM_URL).toBeUndefined();
    expect(loaded.AUTH_ALLOWED_EMAILS).toEqual(['owner@example.test']);
  });

  it('runs the finance module by default for api, worker and prober, follows LUDY_MODULES, and flags retired CROVE_MODULES without LUDY_MODULES', () => {
    const files = ['docker-compose.yml', 'compose.pilot.yml'];
    const envStrings = (svc: Service | undefined): Record<string, string> =>
      Object.fromEntries(Object.entries(svc?.environment ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    for (const [env, expected] of [
      [{}, 'finance'],
      [{ LUDY_MODULES: '' }, 'finance'],
      [{ LUDY_MODULES: 'finance,crm' }, 'finance,crm'],
    ] as const) {
      const services = config(files, env, ['prober']);
      for (const name of ['api', 'worker', 'prober']) {
        expect(services[name]?.environment?.['LUDY_MODULES'], `${name} ${JSON.stringify(env)}`).toBe(expected);
        expect(services[name]?.environment?.['LUDY_RETIRED_MODULES'], `${name} ${JSON.stringify(env)}`).toBe('');
      }
    }

    const retiredCases: ReadonlyArray<Record<string, string>> = [{ CROVE_MODULES: 'kernel' }, { CROVE_MODULES: 'kernel', LUDY_MODULES: ',' }];
    for (const retiredEnv of retiredCases) {
      const expectedFlag = `CROVE_MODULES:${retiredEnv['LUDY_MODULES'] ?? ''}`;
      const solo = config(['docker-compose.yml'], retiredEnv, ['prober']);
      expect(solo['ludy']?.environment?.['LUDY_RETIRED_MODULES']).toBe(expectedFlag);
      expect(solo['prober']?.environment?.['LUDY_RETIRED_MODULES']).toBe(expectedFlag);
      expect(() => loadConfig(envStrings(solo['ludy']))).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
      expect(() => loadProberConfig(envStrings(solo['prober']))).toThrow(/CROVE_MODULES.*LUDY_MODULES/);

      const retiredPilot = config(files, retiredEnv, ['prober']);
      for (const name of ['api', 'worker', 'prober']) {
        expect(retiredPilot[name]?.environment?.['LUDY_RETIRED_MODULES'], name).toBe(expectedFlag);
      }
      expect(() => loadConfig(envStrings(retiredPilot['api']))).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
      expect(() => loadConfig(envStrings(retiredPilot['worker']))).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
      expect(() => loadProberConfig(envStrings(retiredPilot['prober']))).toThrow(/CROVE_MODULES.*LUDY_MODULES/);
    }

    const replacedPilot = config(files, { CROVE_MODULES: 'kernel', LUDY_MODULES: 'finance,crm' }, ['prober']);
    for (const name of ['api', 'worker', 'prober']) {
      expect(replacedPilot[name]?.environment?.['LUDY_RETIRED_MODULES'], name).toBe('CROVE_MODULES:finance,crm');
    }
    expect(loadConfig(envStrings(replacedPilot['api'])).LUDY_MODULES).toEqual(['kernel', 'finance', 'crm']);
    expect(loadConfig(envStrings(replacedPilot['worker'])).LUDY_MODULES).toEqual(['kernel', 'finance', 'crm']);
    expect(loadProberConfig(envStrings(replacedPilot['prober'])).modules).toEqual(['kernel', 'finance', 'crm']);
  });

  it('points the prober at the API, since ludy does not run', () => {
    const prober = config(['docker-compose.yml', 'compose.pilot.yml'], {}, ['prober'])['prober'];
    expect(prober?.environment?.['PROBER_AUTH_URL']).toBe('http://api:8080/auth/v1');
    expect(config(['docker-compose.yml', 'compose.pilot.yml'], { PROBER_AUTH_URL: 'https://auth.example/auth/v1' }, ['prober'])['prober']?.environment?.['PROBER_AUTH_URL']).toBe('https://auth.example/auth/v1');
  });

  it('wires the five Ludy-branded Vietnamese auth mail templates and subjects to the ludy API alias (#3577)', () => {
    for (const [files, httpService, defaultNet] of [
      [['docker-compose.yml'], 'ludy', null],
      [['docker-compose.yml', 'compose.pilot.yml'], 'api', { aliases: ['ludy'] }],
      [['docker-compose.yml', 'docker-compose.split.yml'], 'api', { aliases: ['ludy'] }],
    ] as const) {
      const services = config([...files]);
      const auth = services['auth'];
      expect(services[httpService]?.networks?.['default']).toEqual(defaultNet);
      expect(auth?.environment?.['GOTRUE_MAILER_TEMPLATES_CONFIRMATION']).toBe('http://ludy:8080/auth-templates/confirmation.html');
      expect(auth?.environment?.['GOTRUE_MAILER_TEMPLATES_RECOVERY']).toBe('http://ludy:8080/auth-templates/recovery.html');
      expect(auth?.environment?.['GOTRUE_MAILER_TEMPLATES_MAGIC_LINK']).toBe('http://ludy:8080/auth-templates/magic_link.html');
      expect(auth?.environment?.['GOTRUE_MAILER_TEMPLATES_INVITE']).toBe('http://ludy:8080/auth-templates/invite.html');
      expect(auth?.environment?.['GOTRUE_MAILER_TEMPLATES_EMAIL_CHANGE']).toBe('http://ludy:8080/auth-templates/email_change.html');
      expect(auth?.environment?.['GOTRUE_MAILER_SUBJECTS_CONFIRMATION']).toBe('Xác nhận địa chỉ email - Ludy');
      expect(auth?.environment?.['GOTRUE_MAILER_SUBJECTS_RECOVERY']).toBe('Đặt lại mật khẩu - Ludy');
      expect(auth?.environment?.['GOTRUE_MAILER_SUBJECTS_MAGIC_LINK']).toBe('Liên kết đăng nhập - Ludy');
      expect(auth?.environment?.['GOTRUE_MAILER_SUBJECTS_INVITE']).toBe('Lời mời tạo tài khoản - Ludy');
      expect(auth?.environment?.['GOTRUE_MAILER_SUBJECTS_EMAIL_CHANGE']).toBe('Xác nhận đổi email - Ludy');
    }
    const branded = config(['docker-compose.yml'], { BRAND_NAME: 'Acme VN' })['auth'];
    expect(branded?.environment?.['GOTRUE_MAILER_SUBJECTS_CONFIRMATION']).toBe('Xác nhận địa chỉ email - Acme VN');
    const custom = config(['docker-compose.yml'], {
      AUTH_MAILER_TEMPLATES_CONFIRMATION: 'https://mail.example.com/confirm.html',
      AUTH_MAILER_SUBJECTS_CONFIRMATION: 'Custom Confirm',
    })['auth'];
    expect(custom?.environment?.['GOTRUE_MAILER_TEMPLATES_CONFIRMATION']).toBe('https://mail.example.com/confirm.html');
    expect(custom?.environment?.['GOTRUE_MAILER_SUBJECTS_CONFIRMATION']).toBe('Custom Confirm');
  });

  it('sets stop_grace_period to 20s on ludy, api and worker so drain (boss.stop + alert flush) finishes (#3981)', () => {
    expect(config(['docker-compose.yml'])['ludy']?.stop_grace_period).toBe('20s');

    const pilot = config(['docker-compose.yml', 'compose.pilot.yml', 'docker-compose.override.yml']);
    expect(pilot['api']?.stop_grace_period).toBe('20s');
    expect(pilot['worker']?.stop_grace_period).toBe('20s');
    expect(config(['docker-compose.yml', 'compose.pilot.yml'], {}, ['all-in-one'])['ludy']?.stop_grace_period).toBe('20s');

    const split = config(['docker-compose.yml', 'docker-compose.split.yml']);
    expect(split['api']?.stop_grace_period).toBe('20s');
    expect(split['worker']?.stop_grace_period).toBe('20s');
    expect(config(['docker-compose.yml', 'docker-compose.split.yml'], {}, ['all-in-one'])['ludy']?.stop_grace_period).toBe('20s');
  });

  it('defaults MEETINGS_DESKTOP_CAPTURE to on and forwards explicit off on ludy and pilot api (#6983)', () => {
    expect(config(['docker-compose.yml'])['ludy']?.environment?.['MEETINGS_DESKTOP_CAPTURE']).toBe('on');
    expect(config(['docker-compose.yml'], { MEETINGS_DESKTOP_CAPTURE: 'off' })['ludy']?.environment?.['MEETINGS_DESKTOP_CAPTURE']).toBe('off');

    const pilotDefault = config(['docker-compose.yml', 'compose.pilot.yml']);
    expect(pilotDefault['api']?.environment?.['MEETINGS_DESKTOP_CAPTURE']).toBe('on');

    const pilotOff = config(['docker-compose.yml', 'compose.pilot.yml'], { MEETINGS_DESKTOP_CAPTURE: 'off' });
    expect(pilotOff['api']?.environment?.['MEETINGS_DESKTOP_CAPTURE']).toBe('off');
  });

  it('defaults CRM_MAILBOX_SANDBOX to false in docker-compose.yml, forwards explicit true locally, and forces it false on pilot api and worker (#13111)', () => {
    expect(config(['docker-compose.yml'])['ludy']?.environment?.['CRM_MAILBOX_SANDBOX']).toBe('false');
    expect(
      config(['docker-compose.yml'], { CRM_MAILBOX_SANDBOX: 'true' })['ludy']?.environment?.['CRM_MAILBOX_SANDBOX'],
    ).toBe('true');

    const pilotDefault = config(['docker-compose.yml', 'compose.pilot.yml']);
    expect(pilotDefault['api']?.environment?.['CRM_MAILBOX_SANDBOX']).toBe('false');
    expect(pilotDefault['worker']?.environment?.['CRM_MAILBOX_SANDBOX']).toBe('false');

    const pilotEvenIfHostSetsTrue = config(['docker-compose.yml', 'compose.pilot.yml'], { CRM_MAILBOX_SANDBOX: 'true' });
    expect(pilotEvenIfHostSetsTrue['api']?.environment?.['CRM_MAILBOX_SANDBOX']).toBe('false');
    expect(pilotEvenIfHostSetsTrue['worker']?.environment?.['CRM_MAILBOX_SANDBOX']).toBe('false');
  });

  it('keeps TERMS_URL and PRIVACY_URL empty by default and forwards configured values to ludy and pilot api (#13185)', () => {
    const envStrings = (svc: Service | undefined): Record<string, string> =>
      Object.fromEntries(Object.entries(svc?.environment ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));

    const soloDefault = config(['docker-compose.yml'])['ludy'];
    expect(soloDefault?.environment?.['TERMS_URL']).toBe('');
    expect(soloDefault?.environment?.['PRIVACY_URL']).toBe('');
    const soloDefaultLoaded = loadConfig(envStrings(soloDefault));
    expect(soloDefaultLoaded.TERMS_URL).toBeUndefined();
    expect(soloDefaultLoaded.PRIVACY_URL).toBeUndefined();

    const pilotDefault = config(['docker-compose.yml', 'compose.pilot.yml']);
    expect(pilotDefault['api']?.environment?.['TERMS_URL']).toBe('');
    expect(pilotDefault['api']?.environment?.['PRIVACY_URL']).toBe('');

    const legalEnv = {
      TERMS_URL: 'https://example.test/terms',
      PRIVACY_URL: 'https://example.test/privacy',
    };
    const soloConfigured = config(['docker-compose.yml'], legalEnv)['ludy'];
    expect(soloConfigured?.environment?.['TERMS_URL']).toBe(legalEnv.TERMS_URL);
    expect(soloConfigured?.environment?.['PRIVACY_URL']).toBe(legalEnv.PRIVACY_URL);
    const soloConfiguredLoaded = loadConfig(envStrings(soloConfigured));
    expect(soloConfiguredLoaded.TERMS_URL).toBe(legalEnv.TERMS_URL);
    expect(soloConfiguredLoaded.PRIVACY_URL).toBe(legalEnv.PRIVACY_URL);

    const pilotConfigured = config(['docker-compose.yml', 'compose.pilot.yml'], legalEnv);
    expect(pilotConfigured['api']?.environment?.['TERMS_URL']).toBe(legalEnv.TERMS_URL);
    expect(pilotConfigured['api']?.environment?.['PRIVACY_URL']).toBe(legalEnv.PRIVACY_URL);
  });

  it('defines opt-in api-rolling standby slot under rolling profile with identical security isolation as api (#14109)', () => {
    const files = ['docker-compose.yml', 'compose.pilot.yml', 'docker-compose.override.yml'];
    // Hidden by default so steady-state memory stays at 1 API container.
    expect(config(files)['api-rolling']).toBeUndefined();

    const rolling = config(files, {}, ['rolling']);
    const api = rolling['api'];
    const standby = rolling['api-rolling'];
    expect(api).toBeDefined();
    expect(standby).toBeDefined();
    expect(standby?.profiles).toEqual(['rolling']);
    expect(standby?.command).toEqual(['api']);
    expect(standby?.stop_grace_period).toBe('20s');
    expect(standby?.image).toBe('registry.example/ludy@sha256:aa');

    // Exact same env & volume isolation as api (no WORKER_DATABASE_URL, no EXTRACT_URL, no archive volume).
    const apiKeys = Object.keys(api?.environment ?? {}).sort();
    const standbyKeys = Object.keys(standby?.environment ?? {}).sort();
    expect(standbyKeys).toEqual(apiKeys);
    expect(standby?.environment).not.toHaveProperty('WORKER_DATABASE_URL');
    expect(standby?.environment).not.toHaveProperty('EXTRACT_URL');
    const targets = (svc: Service | undefined) => (svc?.volumes ?? []).map((v) => v.target).sort();
    expect(targets(standby)).toEqual(targets(api));
    expect(targets(standby)).not.toContain('/data/archive');

    // Separate loopback port and no `ludy` DNS alias (internal callers always hit primary api).
    expect(['240s', '4m0s']).toContain(api?.healthcheck?.start_period);
    expect(['240s', '4m0s']).toContain(standby?.healthcheck?.start_period);
    const standbyPorts = standby?.ports as Array<{ host_ip?: string; published?: string | number; target?: number }> | undefined;
    expect(standbyPorts).toHaveLength(1);
    expect(standbyPorts?.[0]?.host_ip).toBe('127.0.0.1');
    expect(String(standbyPorts?.[0]?.published)).toBe('8081');
    expect(standbyPorts?.[0]?.target).toBe(8080);
    expect(Object.keys(standby?.networks ?? {}).sort()).toEqual(['default', 'media']);
    const standbyDefaultNet = standby?.networks?.['default'] as { aliases?: string[] } | null | undefined;
    expect(standbyDefaultNet?.aliases).toBeUndefined();

    const customPort = config(files, { API_ROLLING_PORT: '18081' }, ['rolling'])['api-rolling'];
    const customPorts = customPort?.ports as Array<{ published?: string | number }> | undefined;
    expect(String(customPorts?.[0]?.published)).toBe('18081');
  });

  it('keeps GITHUB_APP_* empty by default and forwards all seven variables to ludy, pilot api and pilot worker (#14105)', () => {
    const envStrings = (svc: Service | undefined): Record<string, string> =>
      Object.fromEntries(Object.entries(svc?.environment ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const keys = [
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'GITHUB_APP_CLIENT_ID',
      'GITHUB_APP_CLIENT_SECRET',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_APP_WEBHOOK_SECRET',
      'GITHUB_APP_WEBHOOK_SECRET_PREVIOUS',
    ] as const;

    const soloDefault = config(['docker-compose.yml'])['ludy'];
    const pilotDefault = config(['docker-compose.yml', 'compose.pilot.yml']);
    for (const k of keys) {
      expect(soloDefault?.environment?.[k], `ludy ${k}`).toBe('');
      expect(pilotDefault['api']?.environment?.[k], `api ${k}`).toBe('');
      expect(pilotDefault['worker']?.environment?.[k], `worker ${k}`).toBe('');
    }
    const soloDefaultLoaded = loadConfig(envStrings(soloDefault));
    for (const k of keys) expect(soloDefaultLoaded[k], `loaded default ${k}`).toBeUndefined();

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const githubEnv = {
      GITHUB_APP_ID: '123456',
      GITHUB_APP_SLUG: 'ludy-example-app',
      GITHUB_APP_CLIENT_ID: 'Iv1.testclientid',
      GITHUB_APP_CLIENT_SECRET: randomBytes(24).toString('hex'),
      GITHUB_APP_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
      GITHUB_APP_WEBHOOK_SECRET: randomBytes(24).toString('hex'),
      GITHUB_APP_WEBHOOK_SECRET_PREVIOUS: randomBytes(24).toString('hex'),
    };
    const soloConfigured = config(['docker-compose.yml'], githubEnv)['ludy'];
    const pilotConfigured = config(['docker-compose.yml', 'compose.pilot.yml'], githubEnv);
    for (const k of keys) {
      expect(soloConfigured?.environment?.[k], `configured ludy ${k}`).toBe(githubEnv[k]);
      expect(pilotConfigured['api']?.environment?.[k], `configured api ${k}`).toBe(githubEnv[k]);
      expect(pilotConfigured['worker']?.environment?.[k], `configured worker ${k}`).toBe(githubEnv[k]);
    }
    const random = () => randomBytes(32).toString('base64');
    const apiLoaded = loadConfig({ ...envStrings(pilotConfigured['api']), AUTH_JWT_SECRET: random(), LUDY_CONTEXT_TOKEN_KEY: random() });
    const workerLoaded = loadConfig({ ...envStrings(pilotConfigured['worker']), AUTH_JWT_SECRET: random(), LUDY_CONTEXT_TOKEN_KEY: random() });
    for (const loaded of [apiLoaded, workerLoaded]) {
      expect(loaded.GITHUB_APP_ID).toBe(githubEnv.GITHUB_APP_ID);
      expect(loaded.GITHUB_APP_SLUG).toBe(githubEnv.GITHUB_APP_SLUG);
      expect(loaded.GITHUB_APP_CLIENT_ID).toBe(githubEnv.GITHUB_APP_CLIENT_ID);
      expect(loaded.GITHUB_APP_CLIENT_SECRET).toBe(githubEnv.GITHUB_APP_CLIENT_SECRET);
      expect(loaded.GITHUB_APP_PRIVATE_KEY).toBe(pem);
      expect(loaded.GITHUB_APP_WEBHOOK_SECRET).toBe(githubEnv.GITHUB_APP_WEBHOOK_SECRET);
      expect(loaded.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS).toBe(githubEnv.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS);
    }
  });
});

describe('zero-downtime Caddyfile and deploy.sh static checks (#14109)', () => {
  it('configures active /healthz health checks and failover in Caddyfile while keeping admin off, no compression, and no passive eviction', () => {
    const caddyfile = readFileSync(join(repo, 'tools/deploy/caddy/Caddyfile'), 'utf8');
    const activeLines = caddyfile.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
    expect(activeLines).toContain('admin off');
    expect(activeLines).toContain('reverse_proxy {$LUDY_UPSTREAM:127.0.0.1:8080}');
    expect(activeLines).toContain('lb_policy first');
    expect(activeLines).toContain('health_uri /healthz');
    expect(activeLines).not.toContain('health_uri /readyz');
    expect(activeLines).toContain('health_interval 2s');
    expect(activeLines).toContain('health_timeout 2s');
    expect(activeLines).toContain('health_fails 3');
    expect(activeLines).toContain('lb_try_duration 15s');
    expect(activeLines).toContain('lb_try_interval 250ms');
    // Passive health checks must stay off so an isolated error or 503 never drops the sole steady-state upstream.
    expect(activeLines).not.toMatch(/^\s*fail_duration\b/m);
    expect(activeLines).not.toMatch(/^\s*unhealthy_status\b/m);
    // Unbuffered SSE: no encode directive outside comments.
    expect(activeLines).not.toMatch(/^\s*encode\b/m);
  });

  it('keeps cutover-ludy.sh accepting the bundled Caddyfile template', () => {
    const cutover = join(repo, 'tools/deploy/cutover-ludy.sh');
    const caddyfile = join(repo, 'tools/deploy/caddy/Caddyfile');
    const res = spawnSync(
      'bash',
      ['-c', 'eval "$(sed -n \'/^check_caddyfile_safe()/,/^}/p\' "$1")"; err() { printf "%s\\n" "$*" >&2; }; check_caddyfile_safe "$2"', '_', cutover, caddyfile],
      { encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
  });

  it('passes bash -n on deploy.sh and keeps api-rolling conditionally pinned, excluded from infra_services, and cleaned up', () => {
    const deployPath = join(repo, 'tools/deploy/deploy.sh');
    const syntax = spawnSync('bash', ['-n', deployPath], { encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
    const script = readFileSync(deployPath, 'utf8');
    expect(script).toContain('reload-api) do_reload_api');
    expect(script).toContain('compose_file_has_service "$pilot_file" api-rolling');
    expect(script).toContain('(api|api-rolling|worker): \\{ image:');
    expect(script).toContain('api | api-rolling | worker | prober');
    expect(script).toContain('remove_orphan_service api-rolling');
    expect(script).toContain('setting_value_nonempty LUDY_CADDY_HEALTH_SETTLE');
  });
});
