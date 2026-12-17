// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../..');
const script = join(repo, 'tools/deploy/deploy.sh');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const runHere = hasBash && (process.platform !== 'win32' || process.env['LUDY_DEPLOY_TESTS'] === '1');

describe.runIf(runHere)('deploy.sh check-mcp-oauth', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ludy-mcp-oauth-'));
    file = join(root, 'mcp-oauth-settings.env');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const check = (content: string) => {
    writeFileSync(file, content);
    return spawnSync('bash', [script, 'check-mcp-oauth', file], { encoding: 'utf8' });
  };

  it('accepts valid off configuration', () => {
    const res = check('OAUTH_SERVER=off\n');
    if (res.status !== 0) console.error(res.stderr);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
  });

  it('accepts valid on configuration', () => {
    const jwks = JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "123", y: "456", kid: "1", d: "789" }] });
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${jwks}\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA,BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\nOPENAI_APPS_CHALLENGE_TOKEN=valid-token-123\n`);
    if (res.status !== 0) console.error(res.stderr);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
  });

  it('rejects on without JWKS', () => {
    const res = check('OAUTH_SERVER=on\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n');
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_JWKS is required when OAUTH_SERVER is on');
  });

  it('rejects on without cookie keys', () => {
    const jwks = JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "123", y: "456", kid: "1", d: "789" }] });
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${jwks}\n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_COOKIE_KEYS is required when OAUTH_SERVER is on');
  });

  it('rejects invalid JWKS', () => {
    const jwks = JSON.stringify({ keys: [{ kty: "RSA", crv: "P-256" }] });
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${jwks}\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_JWKS must be a valid JSON JWKS with an EC P-256 key, including kid and d');
  });

  it('rejects invalid cookie keys', () => {
    const jwks = JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", kid: "1", d: "789" }] });
    const res = check(`OAUTH_SERVER=on\nOAUTH_JWKS=${jwks}\nOAUTH_COOKIE_KEYS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA*\n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OAUTH_COOKIE_KEYS must be a comma-separated list of base64 strings (each at least 32 chars)');
  });

  it('rejects invalid token', () => {
    const res = check('OPENAI_APPS_CHALLENGE_TOKEN=invalid\ntoken\n');
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('OPENAI_APPS_CHALLENGE_TOKEN must be a plain printable ASCII token');
  });
});
