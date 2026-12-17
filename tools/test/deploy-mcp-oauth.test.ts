// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../..');
const script = join(repo, 'tools/deploy/deploy.sh');
const workflow = join(repo, '.github/workflows/deploy.yml');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const runHere = hasBash && (process.platform !== 'win32' || process.env['LUDY_DEPLOY_TESTS'] === '1');
const slash = (p: string) => p.replaceAll('\\', '/');
const digest = (c: string) => c.repeat(64);
const image = (c: string) => `ghcr.io/example/ludy@sha256:${digest(c)}`;
const extract = (c: string) => `ghcr.io/example/ludy-extract@sha256:${digest(c)}`;
const media = (c: string) => `ghcr.io/example/ludy-media@sha256:${digest(c)}`;

const VALID_JWKS = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: '123', y: '456', kid: '1', d: '789' }] });
const ROTATED_JWKS = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: 'abc', y: 'def', kid: '2', d: 'xyz' }] });
const VALID_COOKIE_KEYS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA,BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ROTATED_COOKIE_KEYS = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC,DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';

describe.runIf(runHere)('deploy.sh check-mcp-oauth', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-mcp-oauth-')));
    file = `${root}/mcp-oauth-settings.env`;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const check = (content: string) => {
    writeFileSync(file, content);
    return spawnSync('bash', [script, 'check-mcp-oauth', file], { encoding: 'utf8' });
  };

  it('accepts valid off configuration without emitting empty secret names', () => {
    const res = check('OAUTH_SERVER=off\n');
    if (res.status !== 0) console.error(res.stderr);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain('OAUTH_SERVER');
    expect(res.stdout).not.toContain('OAUTH_JWKS');
    expect(res.stdout).not.toContain('OAUTH_COOKIE_KEYS');
    expect(res.stdout).not.toContain('OPENAI_APPS_CHALLENGE_TOKEN');
  });

  it('accepts valid on configuration without logging secret values', () => {
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${VALID_JWKS}\nOAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}\nOPENAI_APPS_CHALLENGE_TOKEN=valid-token-123\n`);
    if (res.status !== 0) console.error(res.stderr);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain('OAUTH_SERVER OAUTH_JWKS OAUTH_COOKIE_KEYS OPENAI_APPS_CHALLENGE_TOKEN');
    expect(res.stdout).not.toContain(VALID_JWKS);
    expect(res.stdout).not.toContain(VALID_COOKIE_KEYS);
    expect(res.stdout).not.toContain('valid-token-123');
  });

  it('accepts partial opt-in with only OPENAI_APPS_CHALLENGE_TOKEN', () => {
    const res = check('OPENAI_APPS_CHALLENGE_TOKEN=valid-token-123\n');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('OPENAI_APPS_CHALLENGE_TOKEN');
    expect(res.stdout).not.toContain('OAUTH_SERVER');
    expect(res.stdout).not.toContain('valid-token-123');
  });

  it('rejects empty secrets-only file', () => {
    const res = check('OAUTH_JWKS=\nOAUTH_COOKIE_KEYS=\n');
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('the MCP OAuth settings file sets no values');
  });

  it('rejects carriage returns in settings file', () => {
    const res = check('OAUTH_SERVER=off\r\n');
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('carriage return');
  });

  it('rejects on without JWKS', () => {
    const res = check('OAUTH_SERVER=on\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n');
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_JWKS is required when OAUTH_SERVER is on');
  });

  it('rejects on without cookie keys', () => {
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${VALID_JWKS}\n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_COOKIE_KEYS is required when OAUTH_SERVER is on');
  });

  it('rejects invalid JWKS (wrong key type, empty kid, non-string d, or dollar interpolation)', () => {
    const badJwks = [
      JSON.stringify({ keys: [{ kty: 'RSA', crv: 'P-256' }] }),
      JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', kid: '', d: '789' }] }),
      JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', kid: '1', d: false }] }),
      JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', kid: '$POSTGRES_PASSWORD', d: '789' }] }),
    ];
    for (const jwks of badJwks) {
      const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${jwks}\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n`);
      expect(res.status, jwks).toBe(2);
      expect(res.stderr, jwks).toContain('OAUTH_JWKS must be a valid JSON JWKS with an EC P-256 key, including non-empty string kid and d');
    }
  });

  it('rejects invalid cookie keys', () => {
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${VALID_JWKS}\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA*\n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_COOKIE_KEYS must be a comma-separated list of base64 strings (each at least 32 chars)');
  });

  it('rejects invalid or dotenv-unsafe challenge tokens', () => {
    for (const bad of ['invalidétoken', '${POSTGRES_PASSWORD}', 'token # comment', 'token with space', '"quoted"']) {
      const res = check(`OPENAI_APPS_CHALLENGE_TOKEN=${bad}\n`);
      expect(res.status, bad).toBe(2);
      expect(res.stderr, bad).toContain('OPENAI_APPS_CHALLENGE_TOKEN must be a safe dotenv token');
    }
  });
});

describe.runIf(runHere)('deploy.sh --mcp-oauth-settings (#9561)', { timeout: 120_000 }, () => {
  let root: string;
  let dir: string;
  let log: string;
  let compose: string;

  const envFile = () => readFileSync(`${dir}/.env`, 'utf8');
  const envLines = () => envFile().split('\n');
  const copies = () => readdirSync(dir).filter((f) => f.startsWith('.env.bak-'));
  const state = (name: string) => {
    const f = join(dir, '.deploy', name);
    return existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
  };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l && !l.startsWith('curl ')) : []);
  const mcpPath = () => `${dir}/.deploy/incoming/run/mcp-oauth-settings.env`;
  const writeMcp = (raw: string, path = mcpPath()) => {
    mkdirSync(`${dir}/.deploy/incoming/run`, { recursive: true });
    writeFileSync(path, raw);
    return path;
  };

  function run(args: string[], env: Record<string, string> = {}) {
    const stubs = join(root, 'bin');
    const res = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      input: '',
      env: {
        ...process.env,
        PATH: `${stubs}${delimiter}${process.env['PATH'] ?? ''}`,
        LUDY_DEPLOY_DIR: dir,
        LUDY_READY_TIMEOUT: '1',
        LUDY_WORKER_SETTLE: '0',
        STUB_LOG: log,
        STUB_DEPLOY_DIR: dir,
        STUB_OPENSSL_KEY_FILE: `${root}/openssl-key`,
        SMOKE_EMAIL: '',
        SMOKE_PASSWORD: '',
        SMOKE_ORG: '',
        ...env,
      },
    });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  }

  const deployBase = (release: string, c: string, extraArgs: string[] = []) =>
    run(['deploy', '--release', release, '--image', image(c), '--extract-image', extract(c), '--media-image', media(c), '--compose', compose, ...extraArgs]);

  const deployMcp = (release: string, c: string, raw: string, extraArgs: string[] = []) => {
    writeMcp(raw);
    return deployBase(release, c, ['--mcp-oauth-settings', mcpPath(), ...extraArgs]);
  };

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-deploy-mcp-oauth-')));
    dir = `${root}/host`;
    log = `${root}/calls.log`;
    compose = `${root}/docker-compose.yml`;
    mkdirSync(dir);
    mkdirSync(`${root}/bin`);
    writeFileSync(`${root}/openssl-key`, `${randomBytes(32).toString('base64')}\n`);
    for (const stub of ['docker', 'curl', 'openssl']) {
      writeFileSync(`${root}/bin/${stub}`, readFileSync(join(import.meta.dirname, 'deploy-stubs', stub), 'utf8').replaceAll('\r\n', '\n'));
      chmodSync(`${root}/bin/${stub}`, 0o755);
    }
    writeFileSync(compose, 'name: ludy\nservices: {}\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('validates --mcp-oauth-settings argument and rejects unsafe paths before touching docker or .env', () => {
    const baseEnv = 'POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n';
    writeFileSync(`${dir}/.env`, baseEnv);

    // Missing file path argument.
    const missing = deployBase('v1.0.0', 'a', ['--mcp-oauth-settings']);
    expect(missing.status, missing.out).toBe(2);
    expect(missing.out).toContain('--mcp-oauth-settings requires a file path');

    // Traversal path error message prints literal '..' (not 047..047).
    const traversal = deployBase('v1.0.0', 'a', ['--mcp-oauth-settings', `${dir}/.deploy/incoming/../.env`]);
    expect(traversal.status, traversal.out).toBe(2);
    expect(traversal.out).toContain("must not contain '..'");
    expect(traversal.out).not.toContain('047..047');

    // Refuses .env and compose file.
    expect(deployBase('v1.0.0', 'a', ['--mcp-oauth-settings', `${dir}/.env`]).status).toBe(2);
    expect(deployBase('v1.0.0', 'a', ['--mcp-oauth-settings', compose]).status).toBe(2);

    // Invalid incoming file is removed and touches neither docker nor .env.
    const bad = deployMcp('v1.0.0', 'a', 'OAUTH_SERVER=on\n');
    expect(bad.status, bad.out).toBe(2);
    expect(existsSync(mcpPath())).toBe(false);
    expect(calls()).toEqual([]);
    expect(envFile()).toBe(baseEnv);
  });

  it('applies full on, off, and partial opt-in round-trips without wiping or duplicating secrets, and restores on rollback', () => {
    const baseBefore = [
      'POSTGRES_PASSWORD=x',
      'LUDY_CONTEXT_TOKEN_KEY=already-here',
      '# existing comment',
      'OTHER=1',
      '',
    ].join('\n');
    writeFileSync(`${dir}/.env`, baseBefore);
    chmodSync(`${dir}/.env`, 0o600);
    const beforeStat = statSync(`${dir}/.env`);

    // Baseline deploy without --mcp-oauth-settings leaves .env untouched.
    expect(deployBase('v1.0.0', 'a').status).toBe(0);
    expect(envFile()).toBe(baseBefore);

    // 1. Full opt-in (OAUTH_SERVER=on + all secrets).
    const fullCfg = [
      'OAUTH_SERVER=on',
      `OAUTH_JWKS=${VALID_JWKS}`,
      `OAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}`,
      'OPENAI_APPS_CHALLENGE_TOKEN=initial-token-123',
      '',
    ].join('\n');
    const first = deployMcp('v1.1.0', 'b', fullCfg);
    expect(first.status, first.out).toBe(0);
    expect(existsSync(mcpPath())).toBe(false);
    expect(first.out).toContain('MCP OAuth settings written to');
    expect(first.out).not.toContain(VALID_JWKS);
    expect(first.out).not.toContain(VALID_COOKIE_KEYS);
    expect(first.out).not.toContain('initial-token-123');
    expect(state('env-backup-kind')).toBe('mcp-oauth');
    expect(envLines()).toContain('OAUTH_SERVER=on');
    expect(envLines()).toContain(`OAUTH_JWKS=${VALID_JWKS}`);
    expect(envLines()).toContain(`OAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}`);
    expect(envLines()).toContain('OPENAI_APPS_CHALLENGE_TOKEN=initial-token-123');
    expect(envLines()).toContain('# existing comment');
    expect(envLines()).toContain('OTHER=1');

    const afterStat = statSync(`${dir}/.env`);
    expect(afterStat.ino).toBe(beforeStat.ino);
    if (process.platform !== 'win32') {
      expect(afterStat.mode & 0o777).toBe(0o600);
      expect(statSync(`${dir}/${copies()[0]}`).mode & 0o777).toBe(0o600);
    }
    expect(copies()).toHaveLength(1);

    // Re-deploy with identical settings is idempotent (no second backup).
    const afterFull = envFile();
    const idem = deployMcp('v1.1.0', 'b', fullCfg);
    expect(idem.status, idem.out).toBe(0);
    expect(idem.out).toContain('MCP OAuth settings already in');
    expect(envFile()).toBe(afterFull);
    expect(copies()).toHaveLength(1);

    // 2. Off opt-in (OAUTH_SERVER=off only): preserves existing secrets without wiping or duplicating.
    const offRes = deployMcp('v1.2.0', 'c', 'OAUTH_SERVER=off\n');
    expect(offRes.status, offRes.out).toBe(0);
    const offLines = envLines();
    expect(offLines.filter((l) => l.startsWith('OAUTH_SERVER='))).toEqual(['OAUTH_SERVER=off']);
    expect(offLines.filter((l) => l.startsWith('OAUTH_JWKS='))).toEqual([`OAUTH_JWKS=${VALID_JWKS}`]);
    expect(offLines.filter((l) => l.startsWith('OAUTH_COOKIE_KEYS='))).toEqual([`OAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}`]);
    expect(offLines.filter((l) => l.startsWith('OPENAI_APPS_CHALLENGE_TOKEN='))).toEqual(['OPENAI_APPS_CHALLENGE_TOKEN=initial-token-123']);

    // 3. Partial opt-in (challenge token only): updates challenge token and preserves OAUTH_* untouched.
    const tokenOnly = deployMcp('v1.3.0', 'd', 'OPENAI_APPS_CHALLENGE_TOKEN=rotated-token-456\n');
    expect(tokenOnly.status, tokenOnly.out).toBe(0);
    const tokenLines = envLines();
    expect(tokenLines.filter((l) => l.startsWith('OAUTH_SERVER='))).toEqual(['OAUTH_SERVER=off']);
    expect(tokenLines.filter((l) => l.startsWith('OAUTH_JWKS='))).toEqual([`OAUTH_JWKS=${VALID_JWKS}`]);
    expect(tokenLines.filter((l) => l.startsWith('OAUTH_COOKIE_KEYS='))).toEqual([`OAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}`]);
    expect(tokenLines.filter((l) => l.startsWith('OPENAI_APPS_CHALLENGE_TOKEN='))).toEqual(['OPENAI_APPS_CHALLENGE_TOKEN=rotated-token-456']);

    // 4. Partial opt-in (on + rotated JWKS & cookie keys, omitting challenge token): preserves challenge token.
    const rotatedOn = deployMcp(
      'v1.4.0',
      'e',
      `OAUTH_SERVER=on\nOAUTH_JWKS=${ROTATED_JWKS}\nOAUTH_COOKIE_KEYS=${ROTATED_COOKIE_KEYS}\n`,
    );
    expect(rotatedOn.status, rotatedOn.out).toBe(0);
    const rotatedLines = envLines();
    expect(rotatedLines.filter((l) => l.startsWith('OAUTH_SERVER='))).toEqual(['OAUTH_SERVER=on']);
    expect(rotatedLines.filter((l) => l.startsWith('OAUTH_JWKS='))).toEqual([`OAUTH_JWKS=${ROTATED_JWKS}`]);
    expect(rotatedLines.filter((l) => l.startsWith('OAUTH_COOKIE_KEYS='))).toEqual([`OAUTH_COOKIE_KEYS=${ROTATED_COOKIE_KEYS}`]);
    expect(rotatedLines.filter((l) => l.startsWith('OPENAI_APPS_CHALLENGE_TOKEN='))).toEqual(['OPENAI_APPS_CHALLENGE_TOKEN=rotated-token-456']);

    // 5. Rollback restores the pre-v1.4.0 .env and logs the MCP OAuth settings label.
    const rb = run(['rollback']);
    expect(rb.status, rb.out).toBe(0);
    expect(rb.out).toContain('the MCP OAuth settings');
    expect(envLines().filter((l) => l.startsWith('OAUTH_SERVER='))).toEqual(['OAUTH_SERVER=off']);
    expect(envLines().filter((l) => l.startsWith('OAUTH_JWKS='))).toEqual([`OAUTH_JWKS=${VALID_JWKS}`]);
    expect(envLines().filter((l) => l.startsWith('OAUTH_COOKIE_KEYS='))).toEqual([`OAUTH_COOKIE_KEYS=${VALID_COOKIE_KEYS}`]);
    expect(envLines().filter((l) => l.startsWith('OPENAI_APPS_CHALLENGE_TOKEN='))).toEqual(['OPENAI_APPS_CHALLENGE_TOKEN=rotated-token-456']);
  });
});

describe('deploy.yml MCP OAuth workflow gating (#9561)', () => {
  it('runs multiline secret validation only when OPT_IN matches ENVIRONMENT', () => {
    const content = readFileSync(workflow, 'utf8').replaceAll('\r\n', '\n');
    const stepStart = content.indexOf('- name: Prepare the MCP OAuth settings');
    const nextStep = content.indexOf('- name: Upload the deploy script', stepStart);
    expect(stepStart).toBeGreaterThan(-1);
    expect(nextStep).toBeGreaterThan(stepStart);
    const step = content.slice(stepStart, nextStep);
    const optInGuard = step.indexOf('if [ "$OPT_IN" != "$ENVIRONMENT" ]; then');
    const multilineCheck = step.indexOf('MCP OAuth settings must be single-line values');
    expect(optInGuard).toBeGreaterThan(-1);
    expect(multilineCheck).toBeGreaterThan(optInGuard);
  });
});
