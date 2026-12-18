// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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

describe.runIf(runHere)('deploy.sh check-external-org-sync (#9821)', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-external-org-sync-')));
    file = `${root}/external-org-sync.env`;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const check = (content: string) => {
    writeFileSync(file, content);
    return spawnSync('bash', [script, 'check-external-org-sync', file], { encoding: 'utf8' });
  };

  it('accepts valid off and jwt configs without leaking values', () => {
    for (const mode of ['off', 'jwt'] as const) {
      const res = check(`EXTERNAL_ORG_SYNC_MODE=${mode}\n`);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe('');
      expect(res.stdout).toContain('EXTERNAL_ORG_SYNC_MODE');
      expect(res.stdout).not.toContain(`=${mode}`);
    }
  });

  it('rejects empty files and empty values', () => {
    const emptyFile = check('\n\n');
    expect(emptyFile.status).toBe(2);
    expect(emptyFile.stderr).toContain('the External Org Sync settings file is empty');

    const emptyVal = check('EXTERNAL_ORG_SYNC_MODE=\n');
    expect(emptyVal.status).toBe(2);
    expect(emptyVal.stderr).toContain('EXTERNAL_ORG_SYNC_MODE is required and must not be empty');
  });

  it('rejects invalid mode values without leaking them', () => {
    const badValues = ['on', 'true', '1', 'JWT', 'OFF', 'jwt#secret-marker', '${POSTGRES_PASSWORD}', 'secret-invalid-mode-999'];
    for (const bad of badValues) {
      const res = check(`EXTERNAL_ORG_SYNC_MODE=${bad}\n`);
      expect(res.status, bad).toBe(2);
      expect(res.stderr, bad).toContain('EXTERNAL_ORG_SYNC_MODE must be off or jwt');
      expect(res.stderr, bad).not.toContain(bad);
      expect(res.stdout, bad).not.toContain(bad);
    }
    for (const padded of ['jwt ', ' off']) {
      const res = check(`EXTERNAL_ORG_SYNC_MODE=${padded}\n`);
      expect(res.status, padded).toBe(2);
      expect(res.stderr, padded).toContain('EXTERNAL_ORG_SYNC_MODE must be off or jwt');
    }
  });

  it('rejects unknown keys, duplicate keys, and empty keys', () => {
    const unknown = check('EXTERNAL_ORG_SYNC_MODE=jwt\nUNEXPECTED_KEY=secret-value-xyz\n');
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('unknown External Org Sync setting UNEXPECTED_KEY');
    expect(unknown.stderr).not.toContain('secret-value-xyz');

    const dup = check('EXTERNAL_ORG_SYNC_MODE=off\nEXTERNAL_ORG_SYNC_MODE=jwt\n');
    expect(dup.status).toBe(2);
    expect(dup.stderr).toContain('External Org Sync setting EXTERNAL_ORG_SYNC_MODE is given twice');

    const emptyKey = check('=jwt\n');
    expect(emptyKey.status).toBe(2);
    expect(emptyKey.stderr).toContain('not NAME=value');
  });

  it('rejects carriage returns and multiline values', () => {
    const cr = check('EXTERNAL_ORG_SYNC_MODE=jwt\r\n');
    expect(cr.status).toBe(2);
    expect(cr.stderr).toContain('carriage return');

    const ml = check('EXTERNAL_ORG_SYNC_MODE=jwt\nSECOND_LINE_INJECTED\n');
    expect(ml.status).toBe(2);
    expect(ml.stderr).toContain('not NAME=value');
    expect(ml.stderr).not.toContain('SECOND_LINE_INJECTED');
  });

  it('rejects symlinks and non-regular files', () => {
    const dirTarget = `${root}/dir.env`;
    mkdirSync(dirTarget);
    const dirRes = spawnSync('bash', [script, 'check-external-org-sync', dirTarget], { encoding: 'utf8' });
    expect(dirRes.status).toBe(2);
    expect(dirRes.stderr).toContain('not a readable regular file');

    if (process.platform !== 'win32') {
      writeFileSync(file, 'EXTERNAL_ORG_SYNC_MODE=jwt\n');
      const link = `${root}/link.env`;
      symlinkSync(file, link);
      const linkRes = spawnSync('bash', [script, 'check-external-org-sync', link], { encoding: 'utf8' });
      expect(linkRes.status).toBe(2);
      expect(linkRes.stderr).toContain('not a readable regular file');
    }
  });
});

describe.runIf(runHere)('deploy.sh --external-org-sync-settings (#9821)', { timeout: 120_000 }, () => {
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
  const eosPath = () => `${dir}/.deploy/incoming/run/external-org-sync.env`;
  const writeEos = (raw: string, path = eosPath()) => {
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

  const deployEos = (release: string, c: string, raw: string, extraArgs: string[] = []) => {
    writeEos(raw);
    return deployBase(release, c, ['--external-org-sync-settings', eosPath(), ...extraArgs]);
  };

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-deploy-external-org-sync-')));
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

  it('validates --external-org-sync-settings argument and rejects unsafe paths before touching docker or .env', () => {
    const baseEnv = 'POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n';
    writeFileSync(`${dir}/.env`, baseEnv);

    const missing = deployBase('v1.0.0', 'a', ['--external-org-sync-settings']);
    expect(missing.status, missing.out).toBe(2);
    expect(missing.out).toContain('--external-org-sync-settings requires a file path');

    const traversal = deployBase('v1.0.0', 'a', ['--external-org-sync-settings', `${dir}/.deploy/incoming/../.env`]);
    expect(traversal.status, traversal.out).toBe(2);
    expect(traversal.out).toContain("must not contain '..'");

    expect(deployBase('v1.0.0', 'a', ['--external-org-sync-settings', `${dir}/.env`]).status).toBe(2);
    expect(deployBase('v1.0.0', 'a', ['--external-org-sync-settings', compose]).status).toBe(2);

    const bad = deployEos('v1.0.0', 'a', 'EXTERNAL_ORG_SYNC_MODE=invalid\n');
    expect(bad.status, bad.out).toBe(2);
    expect(existsSync(eosPath())).toBe(false);
    expect(calls()).toEqual([]);
    expect(envFile()).toBe(baseEnv);
  });

  it('merges settings atomically with chmod 600, stays idempotent, toggles off -> jwt -> off, and restores on rollback', () => {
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

    const first = deployEos('v1.1.0', 'b', 'EXTERNAL_ORG_SYNC_MODE=off\n');
    expect(first.status, first.out).toBe(0);
    expect(existsSync(eosPath())).toBe(false);
    expect(first.out).toContain('External Org Sync settings written to');
    expect(state('env-backup-kind')).toBe('external-org-sync');
    expect(envLines()).toContain('EXTERNAL_ORG_SYNC_MODE=off');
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
    const idem = deployEos('v1.1.0', 'b', 'EXTERNAL_ORG_SYNC_MODE=off\n');
    expect(idem.status, idem.out).toBe(0);
    expect(idem.out).toContain('External Org Sync settings already in');
    expect(envFile()).toBe(afterFirst);
    expect(copies()).toHaveLength(1);

    const toJwt = deployEos('v1.2.0', 'c', 'EXTERNAL_ORG_SYNC_MODE=jwt\n');
    expect(toJwt.status, toJwt.out).toBe(0);
    expect(envLines().filter((l) => l.startsWith('EXTERNAL_ORG_SYNC_MODE='))).toEqual(['EXTERNAL_ORG_SYNC_MODE=jwt']);

    const toOff = deployEos('v1.3.0', 'd', 'EXTERNAL_ORG_SYNC_MODE=off\n');
    expect(toOff.status, toOff.out).toBe(0);
    expect(envLines().filter((l) => l.startsWith('EXTERNAL_ORG_SYNC_MODE='))).toEqual(['EXTERNAL_ORG_SYNC_MODE=off']);

    const rb = run(['rollback']);
    expect(rb.status, rb.out).toBe(0);
    expect(rb.out).toContain('the External Org Sync settings');
    expect(envLines().filter((l) => l.startsWith('EXTERNAL_ORG_SYNC_MODE='))).toEqual(['EXTERNAL_ORG_SYNC_MODE=jwt']);
  });
});

describe('deploy.yml and docker-compose.yml External Org Sync wiring (#9821)', () => {
  it('runs multiline validation only when OPT_IN matches ENVIRONMENT and cleans up runner temp dir', () => {
    const content = readFileSync(workflow, 'utf8').replaceAll('\r\n', '\n');
    const stepStart = content.indexOf('- name: Prepare the External Org Sync settings');
    const nextStep = content.indexOf('- name: Upload the deploy script', stepStart);
    expect(stepStart).toBeGreaterThan(-1);
    expect(nextStep).toBeGreaterThan(stepStart);
    const step = content.slice(stepStart, nextStep);
    const optInGuard = step.indexOf('if [ "$OPT_IN" != "$ENVIRONMENT" ]; then');
    const multilineCheck = step.indexOf('External Org Sync settings must be single-line values');
    expect(optInGuard).toBeGreaterThan(-1);
    expect(multilineCheck).toBeGreaterThan(optInGuard);
    expect(step).toContain('OPT_IN: ${{ vars.DEPLOY_EXTERNAL_ORG_SYNC_ENVIRONMENT }}');
    expect(step).toContain('DEPLOY_EXTERNAL_ORG_SYNC_MODE: ${{ vars.DEPLOY_EXTERNAL_ORG_SYNC_MODE }}');
    expect(step).toContain('bash tools/deploy/deploy.sh check-external-org-sync "$file"');
    expect(content).toContain('--external-org-sync-settings');
    expect(content).toContain('"$RUNNER_TEMP/external-org-sync"');
  });

  it('forwards EXTERNAL_ORG_SYNC_MODE in docker-compose.yml with default off', () => {
    const content = readFileSync(composeFile, 'utf8');
    expect(content).toContain('EXTERNAL_ORG_SYNC_MODE: ${EXTERNAL_ORG_SYNC_MODE:-off}');
  });
});
