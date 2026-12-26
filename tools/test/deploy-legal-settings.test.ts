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

const VALID_TERMS = 'https://example.test/terms';
const VALID_PRIVACY = 'https://example.test/privacy';
const ROTATED_TERMS = 'https://example.test/en/terms-of-service';
const ROTATED_PRIVACY = 'https://example.test/en/privacy-notice';

describe.runIf(runHere)('deploy.sh check-legal-settings (#13185)', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-legal-settings-')));
    file = `${root}/legal-settings.env`;
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const check = (content: string) => {
    writeFileSync(file, content);
    return spawnSync('bash', [script, 'check-legal-settings', file], { encoding: 'utf8' });
  };

  it('accepts valid both-set, terms-only, and privacy-only configs without leaking values', () => {
    const both = check(`TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(both.status, both.stderr).toBe(0);
    expect(both.stderr).toBe('');
    expect(both.stdout).toContain('TERMS_URL PRIVACY_URL');
    expect(both.stdout).not.toContain(VALID_TERMS);
    expect(both.stdout).not.toContain(VALID_PRIVACY);

    const termsOnly = check(`TERMS_URL=${VALID_TERMS}\n`);
    expect(termsOnly.status, termsOnly.stderr).toBe(0);
    expect(termsOnly.stdout).toContain('TERMS_URL');
    expect(termsOnly.stdout).not.toContain('PRIVACY_URL');
    expect(termsOnly.stdout).not.toContain(VALID_TERMS);

    const privacyOnly = check(`PRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(privacyOnly.status, privacyOnly.stderr).toBe(0);
    expect(privacyOnly.stdout).toContain('PRIVACY_URL');
    expect(privacyOnly.stdout).not.toContain('TERMS_URL');
    expect(privacyOnly.stdout).not.toContain(VALID_PRIVACY);
  });

  it('rejects empty files and empty values', () => {
    const emptyFile = check('\n\n');
    expect(emptyFile.status).toBe(2);
    expect(emptyFile.stderr).toContain('the legal settings file is empty');

    const emptyTerms = check(`TERMS_URL=\nPRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(emptyTerms.status).toBe(2);
    expect(emptyTerms.stderr).toContain('TERMS_URL must not be empty');
    expect(emptyTerms.stderr).not.toContain(VALID_PRIVACY);

    const emptyPrivacy = check(`TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=\n`);
    expect(emptyPrivacy.status).toBe(2);
    expect(emptyPrivacy.stderr).toContain('PRIVACY_URL must not be empty');
    expect(emptyPrivacy.stderr).not.toContain(VALID_TERMS);
  });

  it('rejects http://, localhost, loopback IPs, credentials, queries, fragments, and unsafe characters without leaking values', () => {
    const badUrls = [
      'http://example.test/terms',
      'javascript:alert(1)',
      'https://localhost/terms',
      'https://localhost:8443/terms',
      'https://sub.localhost/terms',
      'https://127.0.0.1/terms',
      'https://[::1]/terms',
      'https://user:pass@example.test/terms',
      'https://example.test/terms?token=secret',
      'https://example.test/terms#frag',
      'https://example.test/terms/../secret',
      'https://example.test/terms #comment',
      'https://example.test/${POSTGRES_PASSWORD}',
    ];
    for (const bad of badUrls) {
      for (const key of ['TERMS_URL', 'PRIVACY_URL'] as const) {
        const res = check(`${key}=${bad}\n`);
        expect(res.status, `${key}=${bad}`).toBe(2);
        expect(res.stderr, `${key}=${bad}`).toContain(`${key} must be an https address`);
        expect(res.stderr, `${key}=${bad}`).not.toContain(bad);
        expect(res.stdout, `${key}=${bad}`).not.toContain(bad);
      }
    }
  });

  it('rejects unknown keys, duplicate keys, and empty keys without leaking values', () => {
    const unknown = check(`TERMS_URL=${VALID_TERMS}\nUNEXPECTED_KEY=secret-value-xyz\n`);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('unknown legal setting UNEXPECTED_KEY');
    expect(unknown.stderr).not.toContain('secret-value-xyz');

    const dup = check(`TERMS_URL=${VALID_TERMS}\nTERMS_URL=${ROTATED_TERMS}\n`);
    expect(dup.status).toBe(2);
    expect(dup.stderr).toContain('legal setting TERMS_URL is given twice');
    expect(dup.stderr).not.toContain(ROTATED_TERMS);

    const emptyKey = check(`=${VALID_TERMS}\n`);
    expect(emptyKey.status).toBe(2);
    expect(emptyKey.stderr).toContain('not NAME=value');
  });

  it('rejects carriage returns and multiline values', () => {
    const cr = check(`TERMS_URL=${VALID_TERMS}\r\n`);
    expect(cr.status).toBe(2);
    expect(cr.stderr).toContain('carriage return');

    const ml = check(`TERMS_URL=${VALID_TERMS}\nSECOND_LINE_INJECTED\n`);
    expect(ml.status).toBe(2);
    expect(ml.stderr).toContain('not NAME=value');
    expect(ml.stderr).not.toContain('SECOND_LINE_INJECTED');
  });

  it('rejects symlinks and non-regular files', () => {
    const dirTarget = `${root}/dir.env`;
    mkdirSync(dirTarget);
    const dirRes = spawnSync('bash', [script, 'check-legal-settings', dirTarget], { encoding: 'utf8' });
    expect(dirRes.status).toBe(2);
    expect(dirRes.stderr).toContain('not a readable regular file');

    if (process.platform !== 'win32') {
      writeFileSync(file, `TERMS_URL=${VALID_TERMS}\n`);
      const link = `${root}/link.env`;
      symlinkSync(file, link);
      const linkRes = spawnSync('bash', [script, 'check-legal-settings', link], { encoding: 'utf8' });
      expect(linkRes.status).toBe(2);
      expect(linkRes.stderr).toContain('not a readable regular file');
    }
  });
});

describe.runIf(runHere)('deploy.sh --legal-settings (#13185)', { timeout: 120_000 }, () => {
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
  const legalPath = () => `${dir}/.deploy/incoming/run/legal-settings.env`;
  const writeLegal = (raw: string, path = legalPath()) => {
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

  const deployBase = (release: string, c: string, extraArgs: string[] = [], env: Record<string, string> = {}) =>
    run(['deploy', '--release', release, '--image', image(c), '--extract-image', extract(c), '--media-image', media(c), '--compose', compose, ...extraArgs], env);

  const deployLegal = (release: string, c: string, raw: string, extraArgs: string[] = [], env: Record<string, string> = {}) => {
    writeLegal(raw);
    return deployBase(release, c, ['--legal-settings', legalPath(), ...extraArgs], env);
  };

  beforeEach(() => {
    root = slash(mkdtempSync(join(tmpdir(), 'ludy-deploy-legal-settings-')));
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

  it('validates --legal-settings argument and rejects unsafe paths before touching docker or .env', () => {
    const baseEnv = 'POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n';
    writeFileSync(`${dir}/.env`, baseEnv);

    const missing = deployBase('v1.0.0', 'a', ['--legal-settings']);
    expect(missing.status, missing.out).toBe(2);
    expect(missing.out).toContain('--legal-settings requires a file path');

    const traversal = deployBase('v1.0.0', 'a', ['--legal-settings', `${dir}/.deploy/incoming/../.env`]);
    expect(traversal.status, traversal.out).toBe(2);
    expect(traversal.out).toContain("must not contain '..'");

    expect(deployBase('v1.0.0', 'a', ['--legal-settings', `${dir}/.env`]).status).toBe(2);
    expect(deployBase('v1.0.0', 'a', ['--legal-settings', compose]).status).toBe(2);

    const bad = deployLegal('v1.0.0', 'a', 'TERMS_URL=http://example.test/terms\n');
    expect(bad.status, bad.out).toBe(2);
    expect(existsSync(legalPath())).toBe(false);
    expect(calls()).toEqual([]);
    expect(envFile()).toBe(baseEnv);
  });

  it('merges atomically with mode 600, verifies /api/config, stays idempotent, rotates/clears optional keys, and restores on rollback', () => {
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

    const first = deployLegal('v1.1.0', 'b', `TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(first.status, first.out).toBe(0);
    expect(existsSync(legalPath())).toBe(false);
    expect(first.out).toContain('legal URL settings written to');
    expect(first.out).toContain('smoke ok: /api/config names the configured terms URL (TERMS_URL)');
    expect(first.out).toContain('smoke ok: /api/config names the configured privacy URL (PRIVACY_URL)');
    expect(state('env-backup-kind')).toBe('legal');
    expect(envLines()).toContain(`TERMS_URL=${VALID_TERMS}`);
    expect(envLines()).toContain(`PRIVACY_URL=${VALID_PRIVACY}`);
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
    const idem = deployLegal('v1.1.0', 'b', `TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(idem.status, idem.out).toBe(0);
    expect(idem.out).toContain('legal URL settings already in');
    expect(envFile()).toBe(afterFirst);
    expect(copies()).toHaveLength(1);

    const rotated = deployLegal('v1.2.0', 'c', `TERMS_URL=${ROTATED_TERMS}\nPRIVACY_URL=${ROTATED_PRIVACY}\n`);
    expect(rotated.status, rotated.out).toBe(0);
    expect(envLines().filter((l) => l.startsWith('TERMS_URL='))).toEqual([`TERMS_URL=${ROTATED_TERMS}`]);
    expect(envLines().filter((l) => l.startsWith('PRIVACY_URL='))).toEqual([`PRIVACY_URL=${ROTATED_PRIVACY}`]);

    // Removing PRIVACY_URL while opted in removes the stale key cleanly and verifies /api/config returns null for privacyUrl.
    const stalePrivacy = deployLegal('v1.3.0', 'd', `TERMS_URL=${ROTATED_TERMS}\n`, [], {
      STUB_PRIVACY_URL: ROTATED_PRIVACY,
    });
    expect(stalePrivacy.status, stalePrivacy.out).toBe(1);
    expect(stalePrivacy.out).toContain('smoke failed: /api/config clears the privacy URL (PRIVACY_URL)');
    expect(envLines().filter((l) => l.startsWith('PRIVACY_URL='))).toEqual([`PRIVACY_URL=${ROTATED_PRIVACY}`]);

    const termsOnly = deployLegal('v1.3.0', 'd', `TERMS_URL=${ROTATED_TERMS}\n`);
    expect(termsOnly.status, termsOnly.out).toBe(0);
    expect(termsOnly.out).toContain('smoke ok: /api/config clears the privacy URL (PRIVACY_URL)');
    expect(envLines().filter((l) => l.startsWith('TERMS_URL='))).toEqual([`TERMS_URL=${ROTATED_TERMS}`]);
    expect(envLines().filter((l) => l.startsWith('PRIVACY_URL='))).toEqual([]);

    const rb = run(['rollback'], { SMOKE_EXPECT_TERMS_URL: VALID_TERMS, SMOKE_EXPECT_PRIVACY_URL: VALID_PRIVACY });
    expect(rb.status, rb.out).toBe(0);
    expect(rb.out).toContain('the legal URL settings');
    expect(envLines().filter((l) => l.startsWith('TERMS_URL='))).toEqual([`TERMS_URL=${ROTATED_TERMS}`]);
    expect(envLines().filter((l) => l.startsWith('PRIVACY_URL='))).toEqual([`PRIVACY_URL=${ROTATED_PRIVACY}`]);
  });

  it('rolls back and restores .env when /api/config does not report the configured legal URLs', () => {
    const baseBefore = 'POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n';
    writeFileSync(`${dir}/.env`, baseBefore);
    expect(deployBase('v1.0.0', 'a').status).toBe(0);

    const mismatch = deployLegal('v1.1.0', 'b', `TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=${VALID_PRIVACY}\n`, [], {
      STUB_TERMS_URL: '',
    });
    expect(mismatch.status, mismatch.out).toBe(1);
    expect(mismatch.out).toContain('smoke failed: /api/config names the configured terms URL (TERMS_URL)');
    expect(mismatch.out).toContain('the legal URL settings');
    expect(envFile()).toBe(baseBefore);
  });

  it('checks SMOKE_EXPECT_TERMS_URL and SMOKE_EXPECT_PRIVACY_URL in standalone smoke', () => {
    writeFileSync(`${dir}/.env`, `POSTGRES_PASSWORD=x\nLUDY_CONTEXT_TOKEN_KEY=already-here\n`);
    const ok = run(['smoke', 'https://ludy.example.test'], {
      STUB_TERMS_URL: VALID_TERMS,
      STUB_PRIVACY_URL: VALID_PRIVACY,
      SMOKE_EXPECT_TERMS_URL: VALID_TERMS,
      SMOKE_EXPECT_PRIVACY_URL: VALID_PRIVACY,
    });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toContain('smoke ok: /api/config names the configured terms URL (TERMS_URL)');
    expect(ok.out).toContain('smoke ok: /api/config names the configured privacy URL (PRIVACY_URL)');

    const missing = run(['smoke', 'https://ludy.example.test'], {
      SMOKE_EXPECT_TERMS_URL: VALID_TERMS,
      SMOKE_EXPECT_PRIVACY_URL: VALID_PRIVACY,
    });
    expect(missing.status, missing.out).toBe(1);
    expect(missing.out).toContain('smoke failed: /api/config names the configured terms URL (TERMS_URL)');
    expect(missing.out).toContain('smoke failed: /api/config names the configured privacy URL (PRIVACY_URL)');

    const wrong = run(['smoke', 'https://ludy.example.test'], {
      STUB_TERMS_URL: VALID_TERMS,
      STUB_PRIVACY_URL: ROTATED_PRIVACY,
      SMOKE_EXPECT_TERMS_URL: VALID_TERMS,
      SMOKE_EXPECT_PRIVACY_URL: VALID_PRIVACY,
    });
    expect(wrong.status, wrong.out).toBe(1);
    expect(wrong.out).toContain('smoke ok: /api/config names the configured terms URL (TERMS_URL)');
    expect(wrong.out).toContain('smoke failed: /api/config names the configured privacy URL (PRIVACY_URL)');

    const clearedOk = run(['smoke', 'https://ludy.example.test'], {
      STUB_TERMS_URL: VALID_TERMS,
      STUB_PRIVACY_URL: '',
      SMOKE_EXPECT_TERMS_URL: VALID_TERMS,
      SMOKE_EXPECT_PRIVACY_URL: 'null',
    });
    expect(clearedOk.status, clearedOk.out).toBe(0);
    expect(clearedOk.out).toContain('smoke ok: /api/config clears the privacy URL (PRIVACY_URL)');

    const clearedFail = run(['smoke', 'https://ludy.example.test'], {
      STUB_TERMS_URL: VALID_TERMS,
      STUB_PRIVACY_URL: VALID_PRIVACY,
      SMOKE_EXPECT_TERMS_URL: VALID_TERMS,
      SMOKE_EXPECT_PRIVACY_URL: 'null',
    });
    expect(clearedFail.status, clearedFail.out).toBe(1);
    expect(clearedFail.out).toContain('smoke failed: /api/config clears the privacy URL (PRIVACY_URL)');
  });

  it('preserves CRLF line endings when writing legal URL settings', () => {
    writeFileSync(`${dir}/.env`, 'POSTGRES_PASSWORD=x\r\nLUDY_CONTEXT_TOKEN_KEY=already-here\r\n');
    const res = deployLegal('v1.0.0', 'a', `TERMS_URL=${VALID_TERMS}\nPRIVACY_URL=${VALID_PRIVACY}\n`);
    expect(res.status, res.out).toBe(0);
    expect(envFile()).toContain(`TERMS_URL=${VALID_TERMS}\r\n`);
    expect(envFile()).toContain(`PRIVACY_URL=${VALID_PRIVACY}\r\n`);
  });
});

describe('deploy.yml and docker-compose.yml legal URL wiring (#13185)', () => {
  it('runs multiline validation only when OPT_IN matches ENVIRONMENT, wires smoke expectations, and cleans up runner temp dir', () => {
    const content = readFileSync(workflow, 'utf8').replaceAll('\r\n', '\n');
    const stepStart = content.indexOf('- name: Prepare the legal URL settings');
    const nextStep = content.indexOf('- name: Upload the deploy script', stepStart);
    expect(stepStart).toBeGreaterThan(-1);
    expect(nextStep).toBeGreaterThan(stepStart);
    const step = content.slice(stepStart, nextStep);
    const optInGuard = step.indexOf('if [ "$OPT_IN" != "$ENVIRONMENT" ]; then');
    const multilineCheck = step.indexOf('legal URL settings must be single-line values');
    expect(optInGuard).toBeGreaterThan(-1);
    expect(multilineCheck).toBeGreaterThan(optInGuard);
    expect(step).toContain('OPT_IN: ${{ vars.DEPLOY_LEGAL_ENVIRONMENT }}');
    expect(step).toContain('DEPLOY_TERMS_URL: ${{ vars.DEPLOY_TERMS_URL }}');
    expect(step).toContain('DEPLOY_PRIVACY_URL: ${{ vars.DEPLOY_PRIVACY_URL }}');
    expect(step).toContain('bash tools/deploy/deploy.sh check-legal-settings "$file"');
    expect(content).toContain('--legal-settings');
    expect(content).toContain('SMOKE_EXPECT_TERMS_URL: ${{ steps.legal.outputs.terms_url }}');
    expect(content).toContain('SMOKE_EXPECT_PRIVACY_URL: ${{ steps.legal.outputs.privacy_url }}');
    expect(content).toContain('"$RUNNER_TEMP/legal-settings"');
  });

  it('forwards TERMS_URL and PRIVACY_URL in docker-compose.yml with empty defaults', () => {
    const content = readFileSync(composeFile, 'utf8');
    expect(content).toContain('TERMS_URL: ${TERMS_URL:-}');
    expect(content).toContain('PRIVACY_URL: ${PRIVACY_URL:-}');
  });
});
