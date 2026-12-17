// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../..');
const script = join(repo, 'tools/deploy/deploy.sh');
const workflow = join(repo, '.github/workflows/deploy.yml');
const composeFile = join(repo, 'docker-compose.yml');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const runHere = hasBash && (process.platform !== 'win32' || process.env['LUDY_DEPLOY_TESTS'] === '1');
const slash = (p: string) => p.replaceAll('\\', '/');
const digest = (c: string) => c.repeat(64);
const image = (c: string) => `ghcr.io/example/ludy@sha256:${digest(c)}`;
const extract = (c: string) => `ghcr.io/example/ludy-extract@sha256:${digest(c)}`;
const media = (c: string) => `ghcr.io/example/ludy-media@sha256:${digest(c)}`;

function makeEscapedPem(type: 'pkcs8' | 'sec1' = 'pkcs8'): string {
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type, format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return privateKey.trim().replaceAll('\n', '\\n');
}

const VALID_URL = 'https://gateway.example.test';
const ROTATED_URL = 'https://gateway-v2.example.test/api';
const VALID_CLIENT_ID = 'ludy-cloud-client';
const VALID_KEY_ID = 'key-2026-12';
const VALID_PKCS8_PEM = makeEscapedPem('pkcs8');
const VALID_SEC1_PEM = makeEscapedPem('sec1');
const ROTATED_PKCS8_PEM = makeEscapedPem('pkcs8');

function validConfig(overrides: Partial<Record<string, string>> = {}): string {
  const entries: Record<string, string> = {
    AGENT_GATEWAY_URL: VALID_URL,
    AGENT_GATEWAY_CLIENT_ID: VALID_CLIENT_ID,
    AGENT_GATEWAY_KEY_ID: VALID_KEY_ID,
    AGENT_GATEWAY_PRIVATE_KEY_PEM: VALID_PKCS8_PEM,
    ...overrides,
  };
  return `${Object.entries(entries).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

describe.runIf(runHere)('deploy.sh check-agent-gateway (#9656)', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-agent-gateway-')));
    file = `${root}/agent-gateway.env`;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const check = (content: string) => {
    writeFileSync(file, content);
    return spawnSync('bash', [script, 'check-agent-gateway', file], { encoding: 'utf8' });
  };

  it('accepts valid 4-key PKCS#8 and SEC1 EC PEM configs without leaking any values', () => {
    for (const pem of [VALID_PKCS8_PEM, VALID_SEC1_PEM, `${VALID_PKCS8_PEM}\\n`]) {
      const res = check(validConfig({ AGENT_GATEWAY_PRIVATE_KEY_PEM: pem }));
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('AGENT_GATEWAY_URL AGENT_GATEWAY_CLIENT_ID AGENT_GATEWAY_KEY_ID AGENT_GATEWAY_PRIVATE_KEY_PEM');
      expect(res.stdout).not.toContain(VALID_URL);
      expect(res.stdout).not.toContain(VALID_CLIENT_ID);
      expect(res.stdout).not.toContain(VALID_KEY_ID);
      expect(res.stdout).not.toContain(pem);
      expect(res.stdout).not.toContain('BEGIN ');
    }
  });

  it('rejects missing or empty required keys', () => {
    const keys = ['AGENT_GATEWAY_URL', 'AGENT_GATEWAY_CLIENT_ID', 'AGENT_GATEWAY_KEY_ID', 'AGENT_GATEWAY_PRIVATE_KEY_PEM'] as const;
    for (const missing of keys) {
      const lines = validConfig()
        .split('\n')
        .filter((l) => l && !l.startsWith(`${missing}=`));
      const resMissing = check(`${lines.join('\n')}\n`);
      expect(resMissing.status, `missing ${missing}`).toBe(2);
      expect(resMissing.stderr, `missing ${missing}`).toContain(`${missing} is required and must not be empty`);
      expect(resMissing.stderr).not.toContain(VALID_PKCS8_PEM);

      const resEmpty = check(validConfig({ [missing]: '' }));
      expect(resEmpty.status, `empty ${missing}`).toBe(2);
      expect(resEmpty.stderr, `empty ${missing}`).toContain(`${missing} is required and must not be empty`);
      expect(resEmpty.stderr).not.toContain(VALID_PKCS8_PEM);
    }
  });

  it('rejects disallowed keys and duplicate keys', () => {
    const unknown = check(`${validConfig()}UNEXPECTED_KEY=secret-value-xyz\n`);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('unknown Agent Gateway setting UNEXPECTED_KEY');
    expect(unknown.stderr).not.toContain('secret-value-xyz');
    expect(unknown.stderr).not.toContain(VALID_PKCS8_PEM);

    const dup = check(`${validConfig()}AGENT_GATEWAY_KEY_ID=key-duplicate\n`);
    expect(dup.status).toBe(2);
    expect(dup.stderr).toContain('Agent Gateway setting AGENT_GATEWAY_KEY_ID is given twice');
    expect(dup.stderr).not.toContain('key-duplicate');
  });

  it('rejects http://, localhost, loopback IPs, and unsafe URLs without leaking the value', () => {
    const badUrls = [
      'http://gateway.example.test',
      'https://localhost',
      'https://localhost:8443',
      'https://sub.localhost/api',
      'https://127.0.0.1:8443',
      'https://[::1]:8443',
      'https://user:pass@gateway.example.test',
      'https://gateway.example.test?token=secret',
      'https://gateway.example.test#frag',
    ];
    for (const url of badUrls) {
      const res = check(validConfig({ AGENT_GATEWAY_URL: url }));
      expect(res.status, url).toBe(2);
      expect(res.stderr, url).toContain('AGENT_GATEWAY_URL must be an https address');
      expect(res.stderr, url).not.toContain(url);
      expect(res.stdout, url).not.toContain(url);
    }
  });

  it('rejects carriage returns and multiline PEM values without leaking secret content', () => {
    const cr = check(validConfig().replaceAll('\n', '\r\n'));
    expect(cr.status).toBe(2);
    expect(cr.stderr).toContain('carriage return');
    expect(cr.stderr).not.toContain(VALID_PKCS8_PEM);

    const multilinePem = VALID_PKCS8_PEM.replaceAll('\\n', '\n');
    const ml = check(validConfig({ AGENT_GATEWAY_PRIVATE_KEY_PEM: multilinePem }));
    expect(ml.status).toBe(2);
    expect(ml.stderr).toContain('not NAME=value');
    expect(ml.stderr).not.toContain(multilinePem.split('\n')[1] ?? '');
  });

  it('rejects invalid PEM markers, empty body, or dotenv-unsafe characters without leaking the secret', () => {
    const secretMarker = 'SUPER_SECRET_BODY_DO_NOT_LEAK_999';
    const marker = (edge: 'BEGIN' | 'END', label: string) => `${'-'.repeat(5)}${edge} ${label}${'-'.repeat(5)}`;
    const badPems = [
      `not-a-pem-${secretMarker}`,
      `${marker('BEGIN', 'RSA PRIVATE KEY')}\\n${secretMarker}\\n${marker('END', 'RSA PRIVATE KEY')}`,
      `${marker('BEGIN', 'PRIVATE KEY')}\\n${secretMarker}`,
      `${marker('BEGIN', 'PRIVATE KEY')}\\n${marker('END', 'PRIVATE KEY')}`,
      `${marker('BEGIN', 'EC PRIVATE KEY')}\\n${secretMarker}\\n${marker('END', 'PRIVATE KEY')}`,
      `${marker('BEGIN', 'PRIVATE KEY')}\\n$POSTGRES_PASSWORD${secretMarker}\\n${marker('END', 'PRIVATE KEY')}`,
      `${marker('BEGIN', 'PRIVATE KEY')}\\n${secretMarker} # comment\\n${marker('END', 'PRIVATE KEY')}`,
    ];
    for (const badPem of badPems) {
      const res = check(validConfig({ AGENT_GATEWAY_PRIVATE_KEY_PEM: badPem }));
      expect(res.status, badPem).toBe(2);
      expect(res.stderr, badPem).toContain('AGENT_GATEWAY_PRIVATE_KEY_PEM must be a single-line PEM');
      expect(res.stderr, badPem).not.toContain(secretMarker);
      expect(res.stdout, badPem).not.toContain(secretMarker);
    }
  });

  it('rejects unsafe client_id and key_id values without leaking them', () => {
    for (const bad of ['${POSTGRES_PASSWORD}', 'id with space', 'id#comment', '"quoted"']) {
      const resClient = check(validConfig({ AGENT_GATEWAY_CLIENT_ID: bad }));
      expect(resClient.status, bad).toBe(2);
      expect(resClient.stderr).toContain('AGENT_GATEWAY_CLIENT_ID must be a safe single-line identifier');
      expect(resClient.stderr).not.toContain(bad);

      const resKey = check(validConfig({ AGENT_GATEWAY_KEY_ID: bad }));
      expect(resKey.status, bad).toBe(2);
      expect(resKey.stderr).toContain('AGENT_GATEWAY_KEY_ID must be a safe single-line identifier');
      expect(resKey.stderr).not.toContain(bad);
    }
  });
});

describe.runIf(runHere)('deploy.sh --agent-gateway-settings (#9656)', { timeout: 120_000 }, () => {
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
  const agPath = () => `${dir}/.deploy/incoming/run/agent-gateway.env`;
  const writeAg = (raw: string, path = agPath()) => {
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

  const deployAg = (release: string, c: string, raw: string, extraArgs: string[] = []) => {
    writeAg(raw);
    return deployBase(release, c, ['--agent-gateway-settings', agPath(), ...extraArgs]);
  };

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-deploy-agent-gateway-')));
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

  it('validates --agent-gateway-settings argument and rejects unsafe paths before touching docker or .env', () => {
    const baseEnv = 'POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n';
    writeFileSync(`${dir}/.env`, baseEnv);

    const missing = deployBase('v1.0.0', 'a', ['--agent-gateway-settings']);
    expect(missing.status, missing.out).toBe(2);
    expect(missing.out).toContain('--agent-gateway-settings requires a file path');

    const traversal = deployBase('v1.0.0', 'a', ['--agent-gateway-settings', `${dir}/.deploy/incoming/../.env`]);
    expect(traversal.status, traversal.out).toBe(2);
    expect(traversal.out).toContain("must not contain '..'");

    expect(deployBase('v1.0.0', 'a', ['--agent-gateway-settings', `${dir}/.env`]).status).toBe(2);
    expect(deployBase('v1.0.0', 'a', ['--agent-gateway-settings', compose]).status).toBe(2);

    const bad = deployAg('v1.0.0', 'a', 'AGENT_GATEWAY_URL=http://localhost:8080\n');
    expect(bad.status, bad.out).toBe(2);
    expect(existsSync(agPath())).toBe(false);
    expect(calls()).toEqual([]);
    expect(envFile()).toBe(baseEnv);
  });

  it('merges settings atomically with chmod 600, stays idempotent, rotates cleanly, and restores on rollback', () => {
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

    expect(deployBase('v1.0.0', 'a').status).toBe(0);
    expect(envFile()).toBe(baseBefore);

    const firstCfg = validConfig();
    const first = deployAg('v1.1.0', 'b', firstCfg);
    expect(first.status, first.out).toBe(0);
    expect(existsSync(agPath())).toBe(false);
    expect(first.out).toContain('Agent Gateway settings written to');
    expect(first.out).not.toContain(VALID_PKCS8_PEM);
    expect(first.out).not.toContain(VALID_URL);
    expect(state('env-backup-kind')).toBe('agent-gateway');
    expect(envLines()).toContain(`AGENT_GATEWAY_URL=${VALID_URL}`);
    expect(envLines()).toContain(`AGENT_GATEWAY_CLIENT_ID=${VALID_CLIENT_ID}`);
    expect(envLines()).toContain(`AGENT_GATEWAY_KEY_ID=${VALID_KEY_ID}`);
    expect(envLines()).toContain(`AGENT_GATEWAY_PRIVATE_KEY_PEM=${VALID_PKCS8_PEM}`);
    expect(envLines()).toContain('# existing comment');
    expect(envLines()).toContain('OTHER=1');

    const afterStat = statSync(`${dir}/.env`);
    expect(afterStat.ino).toBe(beforeStat.ino);
    if (process.platform !== 'win32') {
      expect(afterStat.mode & 0o777).toBe(0o600);
      expect(statSync(`${dir}/${copies()[0]}`).mode & 0o777).toBe(0o600);
    }
    expect(copies()).toHaveLength(1);

    const afterFirst = envFile();
    const idem = deployAg('v1.1.0', 'b', firstCfg);
    expect(idem.status, idem.out).toBe(0);
    expect(idem.out).toContain('Agent Gateway settings already in');
    expect(envFile()).toBe(afterFirst);
    expect(copies()).toHaveLength(1);

    const rotatedCfg = validConfig({
      AGENT_GATEWAY_URL: ROTATED_URL,
      AGENT_GATEWAY_KEY_ID: 'key-2027-01',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: ROTATED_PKCS8_PEM,
    });
    const rotated = deployAg('v1.2.0', 'c', rotatedCfg);
    expect(rotated.status, rotated.out).toBe(0);
    expect(rotated.out).not.toContain(ROTATED_PKCS8_PEM);
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_URL='))).toEqual([`AGENT_GATEWAY_URL=${ROTATED_URL}`]);
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_KEY_ID='))).toEqual(['AGENT_GATEWAY_KEY_ID=key-2027-01']);
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_PRIVATE_KEY_PEM='))).toEqual([`AGENT_GATEWAY_PRIVATE_KEY_PEM=${ROTATED_PKCS8_PEM}`]);

    const rb = run(['rollback']);
    expect(rb.status, rb.out).toBe(0);
    expect(rb.out).toContain('the Agent Gateway settings');
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_URL='))).toEqual([`AGENT_GATEWAY_URL=${VALID_URL}`]);
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_KEY_ID='))).toEqual([`AGENT_GATEWAY_KEY_ID=${VALID_KEY_ID}`]);
    expect(envLines().filter((l) => l.startsWith('AGENT_GATEWAY_PRIVATE_KEY_PEM='))).toEqual([`AGENT_GATEWAY_PRIVATE_KEY_PEM=${VALID_PKCS8_PEM}`]);
  });
});

describe('deploy.yml and docker-compose.yml Agent Gateway wiring (#9656)', () => {
  it('runs multiline secret validation only when OPT_IN matches ENVIRONMENT and cleans up runner temp dir', () => {
    const content = readFileSync(workflow, 'utf8').replaceAll('\r\n', '\n');
    const stepStart = content.indexOf('- name: Prepare the Agent Gateway settings');
    const nextStep = content.indexOf('- name: Upload the deploy script', stepStart);
    expect(stepStart).toBeGreaterThan(-1);
    expect(nextStep).toBeGreaterThan(stepStart);
    const step = content.slice(stepStart, nextStep);
    const optInGuard = step.indexOf('if [ "$OPT_IN" != "$ENVIRONMENT" ]; then');
    const multilineCheck = step.indexOf('Agent Gateway settings must be single-line values');
    expect(optInGuard).toBeGreaterThan(-1);
    expect(multilineCheck).toBeGreaterThan(optInGuard);
    expect(step).toContain('bash tools/deploy/deploy.sh check-agent-gateway "$file"');
    expect(content).toContain('--agent-gateway-settings');
    expect(content).toContain('"$RUNNER_TEMP/agent-gateway"');
  });

  it('forwards all 4 AGENT_GATEWAY_* vars in docker-compose.yml with empty defaults', () => {
    const content = readFileSync(composeFile, 'utf8');
    expect(content).toContain('AGENT_GATEWAY_URL: ${AGENT_GATEWAY_URL:-}');
    expect(content).toContain('AGENT_GATEWAY_CLIENT_ID: ${AGENT_GATEWAY_CLIENT_ID:-}');
    expect(content).toContain('AGENT_GATEWAY_KEY_ID: ${AGENT_GATEWAY_KEY_ID:-}');
    expect(content).toContain('AGENT_GATEWAY_PRIVATE_KEY_PEM: ${AGENT_GATEWAY_PRIVATE_KEY_PEM:-}');
  });
});
