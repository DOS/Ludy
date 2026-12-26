// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for the release VERCEL_TOKEN pre-flight gate (#12650):
// an invalid, missing, or mis-scoped VERCEL_TOKEN must fail closed without leaking the token
// and must stop pilot v* releases before Docker image builds, backend deploys, or DB migrations.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const root = (p: string) => new URL(`../../../${p}`, import.meta.url);
const releaseWorkflow = readFileSync(root('.github/workflows/release-branch.yml'), 'utf8').replaceAll('\r\n', '\n');
const deployWorkflow = readFileSync(root('.github/workflows/deploy.yml'), 'utf8').replaceAll('\r\n', '\n');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;

function extractStepRun(workflow: string, name: string): string {
  const marker = `\n      - name: ${name}\n`;
  const start = workflow.indexOf(marker);
  expect(start, `step ${name} must exist`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {6}- (?:name|uses): /);
  const block = next === -1 ? rest : rest.slice(0, next + 1);
  const runMarker = '\n        run: |\n';
  const runStart = block.indexOf(runMarker);
  expect(runStart, `step ${name} must have run: |`).toBeGreaterThan(-1);
  const lines = block.slice(runStart + runMarker.length).split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === '') {
      out.push('');
      continue;
    }
    if (!line.startsWith('          ')) break;
    out.push(line.slice(10));
  }
  return `${out.join('\n')}\n`;
}

describe('release VERCEL_TOKEN pre-flight security invariants (#12650)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps vercel-token-preflight least-privileged in vercel-production and gates move on main', () => {
    const preflightIdx = releaseWorkflow.indexOf('\n  vercel-token-preflight:\n');
    const moveIdx = releaseWorkflow.indexOf('\n  move:\n');
    expect(preflightIdx).toBeGreaterThan(0);
    expect(moveIdx).toBeGreaterThan(preflightIdx);

    const preflightBlock = releaseWorkflow.slice(preflightIdx, moveIdx);
    expect(preflightBlock).toContain('environment: vercel-production');
    expect(preflightBlock).toContain('permissions: {}');
    expect(preflightBlock).toContain("github.ref == 'refs/heads/main'");

    const moveBlock = releaseWorkflow.slice(moveIdx);
    expect(moveBlock).toContain('needs: vercel-token-preflight');
    expect(moveBlock).toContain("github.ref == 'refs/heads/main'");
    expect(moveBlock).toContain('inputs.preflight_only != true');
    expect(moveBlock).toContain("needs.vercel-token-preflight.result == 'success' || needs.vercel-token-preflight.result == 'skipped'");
  });

  it('gates pilot v* tag builds and backend deploys behind vercel-preflight with minimal permissions', () => {
    const preflightIdx = deployWorkflow.indexOf('\n  vercel-preflight:\n');
    const buildIdx = deployWorkflow.indexOf('\n  build:\n');
    const deployIdx = deployWorkflow.indexOf('\n  deploy:\n');
    expect(preflightIdx).toBeGreaterThan(0);
    expect(buildIdx).toBeGreaterThan(preflightIdx);
    expect(deployIdx).toBeGreaterThan(buildIdx);

    const preflightBlock = deployWorkflow.slice(preflightIdx, buildIdx);
    expect(preflightBlock).toContain('needs: target');
    expect(preflightBlock).toContain("needs.target.outputs.action == 'deploy'");
    expect(preflightBlock).toContain("needs.target.outputs.environment == 'pilot'");
    expect(preflightBlock).toContain("github.ref_type == 'tag'");
    expect(preflightBlock).toContain("vars.VERCEL_PREBUILT_PROD_ENABLED == 'true'");
    expect(preflightBlock).toContain('actions: write');
    expect(preflightBlock).toContain('contents: read');
    expect(preflightBlock).not.toContain('contents: write');
    expect(preflightBlock).not.toContain('packages: write');
    expect(preflightBlock).toContain('/cancel');

    const buildBlock = deployWorkflow.slice(buildIdx, deployIdx);
    expect(buildBlock).toContain('needs: [target, vercel-preflight]');
    expect(buildBlock).toContain("needs.vercel-preflight.result == 'success' || needs.vercel-preflight.result == 'skipped'");

    const deployBlock = deployWorkflow.slice(deployIdx, deployWorkflow.indexOf('\n  release-notes:\n'));
    expect(deployBlock).toContain('needs: [target, vercel-preflight, build]');
    expect(deployBlock).toContain("needs.vercel-preflight.result == 'success' || needs.vercel-preflight.result == 'skipped'");
  });

  describe.skipIf(!hasBash)('token validation script behavior', () => {
    it('fails closed on missing, malformed, rejected, or wrong-scoped tokens without leaking VERCEL_TOKEN', () => {
      const script = extractStepRun(releaseWorkflow, 'Validate VERCEL_TOKEN against Vercel API');
      type CurlMode = 'ok' | 'invalid-token' | 'missing-user' | 'server-error' | 'scope-denied';
      const runPreflight = (mode: CurlMode, token: string, projectsJson = '') => {
        const dir = mkdtempSync(join(tmpdir(), 'ludy-vercel-preflight-inv-'));
        tempDirs.push(dir);
        const binDir = join(dir, 'bin');
        const runnerTemp = join(dir, 'runner-temp');
        const summary = join(dir, 'summary.md');
        const curlLog = join(dir, 'curl.log');
        const curlStdin = join(dir, 'curl.stdin');
        mkdirSync(binDir, { recursive: true });
        mkdirSync(runnerTemp, { recursive: true });
        writeFileSync(summary, '');
        writeFileSync(curlLog, '');
        writeFileSync(curlStdin, '');

        const curlStub = join(binDir, 'curl');
        writeFileSync(
          curlStub,
          [
            '#!/usr/bin/env bash',
            'set -euo pipefail',
            `echo "ARGS:$*" >> "${curlLog}"`,
            `cat >> "${curlStdin}"`,
            'out=""',
            'url=""',
            'while [ "$#" -gt 0 ]; do',
            '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
            '  url="$1"',
            '  shift',
            'done',
            `mode='${mode}'`,
            'if [[ "$url" == *"/v6/deployments"* ]]; then',
            '  if [ "$mode" = "scope-denied" ]; then',
            '    printf \'%s\' \'{"error":{"code":"forbidden","message":"Not authorized for team"}}\' > "$out"',
            '    printf "403"',
            '  else',
            '    printf \'%s\' \'{"deployments":[]}\' > "$out"',
            '    printf "200"',
            '  fi',
            '  exit 0',
            'fi',
            'case "$mode" in',
            '  invalid-token)',
            '    printf \'%s\' \'{"error":{"code":"forbidden","message":"Not authorized","invalidToken":true}}\' > "$out"',
            '    printf "403"',
            '    ;;',
            '  server-error)',
            '    printf \'%s\' \'{"error":{"code":"internal_error","message":"Upstream error"}}\' > "$out"',
            '    printf "503"',
            '    ;;',
            '  missing-user)',
            '    printf \'%s\' \'{"user":{}}\' > "$out"',
            '    printf "200"',
            '    ;;',
            '  *)',
            '    printf \'%s\' \'{"user":{"id":"usr_test123"}}\' > "$out"',
            '    printf "200"',
            '    ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(curlStub, 0o755);

        const res = spawnSync('bash', ['-c', script], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
            RUNNER_TEMP: runnerTemp,
            GITHUB_STEP_SUMMARY: summary,
            VERCEL_TOKEN: token,
            PROJECTS_JSON: projectsJson,
          },
        });
        return {
          ...res,
          summary: readFileSync(summary, 'utf8'),
          curlLog: readFileSync(curlLog, 'utf8'),
          curlStdin: readFileSync(curlStdin, 'utf8'),
          tempLeftovers: readdirSync(runnerTemp),
        };
      };

      const missing = runPreflight('ok', '');
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain('VERCEL_TOKEN is not set');
      expect(missing.curlLog).toBe('');

      const badChars = runPreflight('ok', 'bad"token');
      expect(badChars.status).toBe(1);
      expect(badChars.stdout).toContain('invalid control or quote characters');
      expect(badChars.curlLog).toBe('');

      const secret = 'vercel_ci_secret_token_999';
      const rejected = runPreflight('invalid-token', secret);
      expect(rejected.status).toBe(1);
      expect(rejected.stdout).toContain('HTTP 403');
      expect(rejected.stdout).toContain('invalidToken=true');
      expect(rejected.stdout).toContain('Replace VERCEL_TOKEN');
      expect(rejected.stdout).not.toContain(secret);
      expect(rejected.stderr).not.toContain(secret);
      expect(rejected.curlLog).not.toContain(secret);
      expect(rejected.tempLeftovers).toEqual([]);

      const serverErr = runPreflight('server-error', secret);
      expect(serverErr.status).toBe(1);
      expect(serverErr.stdout).toContain('HTTP 503');
      expect(serverErr.stdout).toContain('Check Vercel API availability');
      expect(serverErr.stdout).not.toContain('Replace VERCEL_TOKEN');
      expect(serverErr.tempLeftovers).toEqual([]);

      const noUser = runPreflight('missing-user', secret);
      expect(noUser.status).toBe(1);
      expect(noUser.stdout).toContain('without a user object');
      expect(noUser.tempLeftovers).toEqual([]);

      const projectsJson = JSON.stringify({
        orgId: 'team_abcdefgh1234',
        app: { projectId: 'prj_abcdefgh1234' },
      });
      const scopeDenied = runPreflight('scope-denied', secret, projectsJson);
      expect(scopeDenied.status).toBe(1);
      expect(scopeDenied.stdout).toContain('app project scope');
      expect(scopeDenied.stdout).toContain('HTTP 403');
      expect(scopeDenied.stdout).not.toContain(secret);
      expect(scopeDenied.tempLeftovers).toEqual([]);

      const ok = runPreflight('ok', secret, projectsJson);
      expect(ok.status).toBe(0);
      expect(ok.summary).toContain('Vercel token pre-flight passed (HTTP 200).');
      expect(ok.stdout).not.toContain(secret);
      expect(ok.stderr).not.toContain(secret);
      expect(ok.curlLog).not.toContain(secret);
      expect(ok.curlLog).toContain('https://api.vercel.com/v2/user');
      expect(ok.curlLog).toContain('https://api.vercel.com/v6/deployments?projectId=prj_abcdefgh1234&teamId=team_abcdefgh1234&limit=1');
      expect(ok.curlStdin).toContain(`header = "Authorization: Bearer ${secret}"`);
      expect(ok.tempLeftovers).toEqual([]);
    });
  });
});
