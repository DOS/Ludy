// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained unit tests for tools/deploy/live-preflight.mjs (#12771) using a local mock HTTP
// server and an ephemeral runtime-generated P-256 keypair. Verifies all PASS/WARN/FAIL paths
// and asserts zero secret, private-key, assertion, or bearer-token leakage.
import { execFile } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auditMetaAdsOAuthCallbacks,
  checkAgentGateway,
  checkFrontendUrls,
  checkOAuthHubConsistency,
  checkPostLogoutUrl,
  checkReadyzAndVersion,
  parseArgs,
  parseEnvFileContent,
  redactSecrets,
  runPreflight,
} from '../deploy/live-preflight.mjs';

const execFileAsync = promisify(execFile);

const SCRIPT_PATH = fileURLToPath(new URL('../deploy/live-preflight.mjs', import.meta.url));

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const TEST_PRIVATE_PEM = TEST_PRIVATE_KEY.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_PUBLIC_PEM = TEST_PUBLIC_KEY.export({ type: 'spki', format: 'pem' }).toString();
function makeSyntheticJwt(claims: Record<string, string>, sigSuffix: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' }), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${h}.${p}.${sigSuffix}`;
}

const TEST_HUB_API_KEY = ['hub', 'sentinel', '0123456789abcdef'].join('-');
const TEST_PROVISION_TOKEN = makeSyntheticJwt({ scope: 'agents:provision' }, 'provision-token-sentinel');
const TEST_COMPANY_TOKEN = makeSyntheticJwt({ grant: 'grant-company' }, 'company-token-sentinel');

interface MockState {
  readyzStatus: number;
  readyzBody: unknown;
  versionStatus: number;
  versionBody: unknown;
  appStatus: number;
  webStatus: number;
  logoutStatus: number;
  provisionStatus: number;
  provisionBody: unknown;
  companyGrantStatus: number;
  companyGrantBody: unknown;
  receivedTokenRequests: Array<{
    params: Record<string, string>;
    verifiedAssertion: boolean;
    assertionClaims?: Record<string, unknown>;
    assertionHeader?: Record<string, unknown>;
  }>;
}

function defaultMockState(): MockState {
  return {
    readyzStatus: 200,
    readyzBody: { ready: true },
    versionStatus: 200,
    versionBody: { build: 'v1.2.3-beta', migrationsMissing: [] },
    appStatus: 200,
    webStatus: 200,
    logoutStatus: 302,
    provisionStatus: 200,
    provisionBody: { access_token: TEST_PROVISION_TOKEN, expires_in: 300 },
    companyGrantStatus: 200,
    companyGrantBody: { access_token: TEST_COMPANY_TOKEN, expires_in: 300 },
    receivedTokenRequests: [],
  };
}

function verifyEs256Jwt(jwt: string, publicPem: string): {
  valid: boolean;
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
} {
  const parts = jwt.split('.');
  if (parts.length !== 3) return { valid: false };
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return { valid: false };
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
    const sig = Buffer.from(sigB64, 'base64url');
    const pubKey = createPublicKey(publicPem);
    const ok = verify(
      'sha256',
      Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
      { key: pubKey, dsaEncoding: 'ieee-p1363' },
      sig,
    );
    return { valid: ok, header, claims };
  } catch {
    return { valid: false };
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('live-preflight', () => {
  let server: Server;
  let baseUrl = '';
  let state: MockState = defaultMockState();

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/readyz') {
        sendJson(res, state.readyzStatus, state.readyzBody);
        return;
      }
      if (url.pathname === '/version') {
        sendJson(res, state.versionStatus, state.versionBody);
        return;
      }
      if (url.pathname === '/app') {
        res.writeHead(state.appStatus, { 'content-type': 'text/html' });
        res.end('<html>app</html>');
        return;
      }
      if (url.pathname === '/web') {
        res.writeHead(state.webStatus, { 'content-type': 'text/html' });
        res.end('<html>web</html>');
        return;
      }
      if (url.pathname === '/post-logout') {
        const headers: Record<string, string> = {};
        if (state.logoutStatus === 301 || state.logoutStatus === 302) {
          headers.location = 'https://example.invalid/after-logout';
        }
        res.writeHead(state.logoutStatus, headers);
        res.end('ok');
        return;
      }
      if (url.pathname === '/v1/apps/oauth/token' && req.method === 'POST') {
        const raw = await readBody(req);
        const form = new URLSearchParams(raw);
        const params: Record<string, string> = {};
        for (const [k, v] of form.entries()) params[k] = v;
        const assertion = params.client_assertion ?? '';
        const checked = verifyEs256Jwt(assertion, TEST_PUBLIC_PEM);
        state.receivedTokenRequests.push({
          params,
          verifiedAssertion: checked.valid,
          ...(checked.header ? { assertionHeader: checked.header } : {}),
          ...(checked.claims ? { assertionClaims: checked.claims } : {}),
        });
        if (!checked.valid) {
          sendJson(res, 401, { error: 'invalid_client', debug_leak: TEST_PRIVATE_PEM });
          return;
        }
        if (params.scope === 'agents:provision') {
          sendJson(res, state.provisionStatus, state.provisionBody);
          return;
        }
        if (params.grant_id) {
          sendJson(res, state.companyGrantStatus, state.companyGrantBody);
          return;
        }
        sendJson(res, 400, { error: 'invalid_request' });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    state = defaultMockState();
  });

  it('passes all checks against a healthy mock deployment and verifies ES256 RFC 7523 assertions', async () => {
    const res = await runPreflight({
      env: {
        PUBLIC_URL: baseUrl,
        APP_URL: `${baseUrl}/app`,
        WEB_URL: `${baseUrl}/web`,
        AGENT_GATEWAY_URL: baseUrl,
        AGENT_GATEWAY_CLIENT_ID: 'ludy-pilot',
        AGENT_GATEWAY_KEY_ID: 'kid-2026-01',
        AGENT_GATEWAY_PRIVATE_KEY_PEM: TEST_PRIVATE_PEM,
        PREFLIGHT_SAMPLE_GRANT_ID: 'grant-company-001',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page,instagram,google_ads',
        AUTH_POST_LOGOUT_URL: `${baseUrl}/post-logout`,
      },
      allowLoopbackPostLogout: true,
    });

    expect(res.ok).toBe(true);
    expect(res.results.every((r) => r.status === 'PASS')).toBe(true);
    expect(res.output).toContain('Summary: 8 passed, 0 warned, 0 failed');

    // Verify both token requests used valid ES256 JWTs and company-mode omitted member
    expect(state.receivedTokenRequests).toHaveLength(2);
    const provisionReq = state.receivedTokenRequests.find((r) => r.params.scope === 'agents:provision');
    const companyReq = state.receivedTokenRequests.find((r) => r.params.grant_id === 'grant-company-001');
    expect(provisionReq?.verifiedAssertion).toBe(true);
    expect(provisionReq?.assertionHeader).toMatchObject({ alg: 'ES256', typ: 'JWT', kid: 'kid-2026-01' });
    expect(provisionReq?.assertionClaims).toMatchObject({
      iss: 'ludy-pilot',
      sub: 'ludy-pilot',
      aud: `${baseUrl}/v1/apps/oauth/token`,
    });
    expect(companyReq?.verifiedAssertion).toBe(true);
    expect(companyReq?.params.member).toBeUndefined();
    expect(companyReq?.params.client_assertion_type).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    expect(companyReq?.assertionClaims?.jti).not.toBe(provisionReq?.assertionClaims?.jti);

    // Zero secret leakage in output or check details
    const combined = `${res.output}\n${JSON.stringify(res.results)}`;
    expect(combined).not.toContain('-----BEGIN');
    expect(combined).not.toContain(TEST_PRIVATE_PEM.slice(30, 60));
    expect(combined).not.toContain(TEST_HUB_API_KEY);
    expect(combined).not.toContain(TEST_PROVISION_TOKEN);
    expect(combined).not.toContain(TEST_COMPANY_TOKEN);
    expect(combined).not.toContain(provisionReq?.params.client_assertion ?? 'IMPOSSIBLE');
    expect(combined).not.toContain(companyReq?.params.client_assertion ?? 'IMPOSSIBLE');
  });

  it('fails readyz and version checks when deployment is unhealthy or missing migrations', async () => {
    state.readyzStatus = 503;
    state.readyzBody = { ready: false, reason: 'schema' };
    state.versionBody = { build: 'v1.2.3-beta', migrationsMissing: ['20261225000000_ludy_test.sql'] };

    const results = await checkReadyzAndVersion({ publicUrl: baseUrl });
    expect(results.find((r) => r.id === 'readyz')).toMatchObject({ status: 'FAIL' });
    expect(results.find((r) => r.id === 'readyz')?.detail).toContain('reason=schema');
    expect(results.find((r) => r.id === 'version')).toMatchObject({ status: 'FAIL' });
    expect(results.find((r) => r.id === 'version')?.detail).toContain('1 migration(s) missing');
  });

  it('handles APP_URL and WEB_URL pass, fail, and unset WARN', async () => {
    state.appStatus = 502;
    const res = await checkFrontendUrls({ appUrl: `${baseUrl}/app`, webUrl: undefined });
    expect(res.find((r) => r.id === 'app_url')).toMatchObject({ status: 'FAIL' });
    expect(res.find((r) => r.id === 'web_url')).toMatchObject({ status: 'WARN' });
  });

  it('supports AGENT_GATEWAY_PRIVATE_KEY_FILE and fails cleanly on bad credentials without leaking secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ludy-preflight-'));
    const keyPath = join(dir, 'gateway.pem');
    try {
      writeFileSync(keyPath, TEST_PRIVATE_PEM, 'utf8');
      state.provisionStatus = 401;
      state.provisionBody = { error: 'invalid_client', access_token: TEST_PROVISION_TOKEN };

      const results = await checkAgentGateway({
        env: {
          AGENT_GATEWAY_URL: baseUrl,
          AGENT_GATEWAY_CLIENT_ID: 'ludy-pilot',
          AGENT_GATEWAY_KEY_ID: 'kid-file',
          AGENT_GATEWAY_PRIVATE_KEY_FILE: keyPath,
        },
      });
      expect(results.find((r) => r.id === 'agent_gateway_provision')).toMatchObject({ status: 'FAIL' });
      expect(results.find((r) => r.id === 'agent_gateway_provision')?.detail).toContain('HTTP 401 (error=invalid_client)');
      expect(results.find((r) => r.id === 'agent_gateway_company_grant')).toMatchObject({ status: 'WARN' });
      const serialized = JSON.stringify(results);
      expect(serialized).not.toContain('-----BEGIN');
      expect(serialized).not.toContain(TEST_PROVISION_TOKEN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects AGENT_GATEWAY config errors (partial vars, both PEM and FILE, non-EC key)', async () => {
    const { privateKey: rsaKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const bothRes = await checkAgentGateway({
      env: {
        AGENT_GATEWAY_URL: baseUrl,
        AGENT_GATEWAY_CLIENT_ID: 'c',
        AGENT_GATEWAY_KEY_ID: 'k',
        AGENT_GATEWAY_PRIVATE_KEY_PEM: TEST_PRIVATE_PEM,
        AGENT_GATEWAY_PRIVATE_KEY_FILE: '/tmp/key.pem',
      },
    });
    expect(bothRes[0]?.status).toBe('FAIL');

    const rsaRes = await checkAgentGateway({
      env: {
        AGENT_GATEWAY_URL: baseUrl,
        AGENT_GATEWAY_CLIENT_ID: 'c',
        AGENT_GATEWAY_KEY_ID: 'k',
        AGENT_GATEWAY_PRIVATE_KEY_PEM: rsaPem,
      },
    });
    expect(rsaRes[0]?.status).toBe('FAIL');
    expect(rsaRes[0]?.detail).toContain('EC private key');
    expect(rsaRes[0]?.detail).not.toContain('-----BEGIN');

    const skipped = await checkAgentGateway({ env: {} });
    expect(skipped[0]).toMatchObject({ id: 'agent_gateway', status: 'WARN' });

    const grantWithoutGateway = await checkAgentGateway({ env: {}, sampleGrantId: 'grant-orphan' });
    expect(grantWithoutGateway[0]).toMatchObject({ id: 'agent_gateway_company_grant', status: 'FAIL' });
  });

  it('enforces CHANNEL_OAUTH_HUB_URL and CHANNEL_OAUTH_HUB_PROVIDERS consistency', () => {
    // Unallowlisted direct OAuth fallback when hub is active -> FAIL
    const drift = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page',
        CHANNEL_ZALO_APP_ID: '123456',
      },
    });
    expect(drift[0]?.status).toBe('FAIL');
    expect(drift[0]?.detail).toContain('zalo_oa(CHANNEL_ZALO_APP_ID)');
    expect(drift[0]?.detail).not.toContain(TEST_HUB_API_KEY);

    // Kernel multi-provider fallbacks:
    // 1. CHANNEL_META_APP_ID falls back to instagram when CHANNEL_INSTAGRAM_APP_ID is unset
    const metaIgFallback = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page',
        CHANNEL_META_APP_ID: '123456789',
      },
    });
    expect(metaIgFallback[0]?.status).toBe('FAIL');
    expect(metaIgFallback[0]?.detail).toContain('instagram(CHANNEL_META_APP_ID)');

    // 2. CHANNEL_LINKEDIN_CLIENT_ID falls back to linkedin_page when CHANNEL_LINKEDIN_ORGANIZATIONS=true
    const liPageFallback = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'linkedin',
        CHANNEL_LINKEDIN_CLIENT_ID: 'li-client',
        CHANNEL_LINKEDIN_ORGANIZATIONS: 'true',
      },
    });
    expect(liPageFallback[0]?.status).toBe('FAIL');
    expect(liPageFallback[0]?.detail).toContain('linkedin_page(CHANNEL_LINKEDIN_CLIENT_ID)');

    // 3. CHANNEL_LINKEDIN_PAGE_CLIENT_ID is ignored when CHANNEL_LINKEDIN_ORGANIZATIONS is not true
    const liPageDisabled = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page',
        CHANNEL_LINKEDIN_PAGE_CLIENT_ID: 'li-page-unused',
      },
    });
    expect(liPageDisabled[0]?.status).toBe('PASS');

    // 4. CHANNEL_GOOGLE_CLIENT_ID enables direct-only google_business when CHANNEL_GOOGLE_BUSINESS=true
    const googleBizFallback = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'youtube',
        CHANNEL_GOOGLE_CLIENT_ID: 'g-client',
        CHANNEL_GOOGLE_BUSINESS: 'true',
      },
    });
    expect(googleBizFallback[0]?.status).toBe('FAIL');
    expect(googleBizFallback[0]?.detail).toContain('google_business(CHANNEL_GOOGLE_CLIENT_ID)');

    // Same with explicit allowlist -> WARN (not FAIL)
    const allowlisted = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page',
        CHANNEL_ZALO_APP_ID: '123456',
        PREFLIGHT_ALLOW_DIRECT_OAUTH: 'zalo_oa',
      },
    });
    expect(allowlisted[0]?.status).toBe('WARN');

    // Unknown provider -> FAIL
    const unknown = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page,not_a_provider',
      },
    });
    expect(unknown[0]?.status).toBe('FAIL');
    expect(unknown[0]?.detail).toContain('not_a_provider');

    // Providers without hub URL -> FAIL
    const missingUrl = checkOAuthHubConsistency({
      env: { CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page' },
    });
    expect(missingUrl[0]?.status).toBe('FAIL');

    // Hub URL without API key -> FAIL
    const missingKey = checkOAuthHubConsistency({
      env: {
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page',
      },
    });
    expect(missingKey[0]?.status).toBe('FAIL');

    // No hub + direct OAuth without allowlist -> WARN; with allowlist -> PASS
    const directWarn = checkOAuthHubConsistency({
      env: { CHANNEL_TIKTOK_CLIENT_KEY: 'tk-client-key' },
    });
    expect(directWarn[0]?.status).toBe('WARN');
    const directPass = checkOAuthHubConsistency({
      env: { CHANNEL_TIKTOK_CLIENT_KEY: 'tk-client-key', PREFLIGHT_ALLOW_DIRECT_OAUTH: 'tiktok' },
    });
    expect(directPass[0]?.status).toBe('PASS');
  });

  it('validates AUTH_POST_LOGOUT_URL HTTPS safety and HTTP 200/301/302 responses', async () => {
    expect((await checkPostLogoutUrl({ postLogoutUrl: 'http://example.invalid/logout' })).status).toBe('FAIL');
    expect((await checkPostLogoutUrl({ postLogoutUrl: `${baseUrl}/post-logout` })).status).toBe('FAIL');
    expect((await checkPostLogoutUrl({ postLogoutUrl: 'https://user:pass@example.invalid/logout' })).status).toBe('FAIL');
    expect((await checkPostLogoutUrl({ postLogoutUrl: 'https://example.invalid/logout\r\nX-Test: 1' })).status).toBe('FAIL');
    expect((await checkPostLogoutUrl({ postLogoutUrl: 'https://example.invalid/logout#frag' })).status).toBe('FAIL');

    for (const status of [200, 301, 302]) {
      state.logoutStatus = status;
      const okRes = await checkPostLogoutUrl({
        postLogoutUrl: `${baseUrl}/post-logout`,
        allowLoopbackHttp: true,
      });
      expect(okRes.status).toBe('PASS');
      expect(okRes.detail).toContain(`HTTP ${status}`);
    }

    state.logoutStatus = 404;
    const badRes = await checkPostLogoutUrl({
      postLogoutUrl: `${baseUrl}/post-logout`,
      allowLoopbackHttp: true,
    });
    expect(badRes.status).toBe('FAIL');
  });

  it('parses CLI arguments and .env files and scrubs secrets defensively', () => {
    const args = parseArgs([
      '--env-file',
      '/tmp/test.env',
      '--sample-grant-id',
      'grant-1',
      '--timeout-ms',
      '5000',
    ]);
    expect(args).toMatchObject({
      envFile: '/tmp/test.env',
      sampleGrantId: 'grant-1',
      timeoutMs: 5000,
    });

    const parsedEnv = parseEnvFileContent([
      '# comment',
      'export PUBLIC_URL="https://api.example.invalid" # prod api',
      "CHANNEL_OAUTH_HUB_PROVIDERS='facebook_page,instagram' # hub list",
      'AGENT_GATEWAY_PRIVATE_KEY_PEM="line1\\nline2\\\\nliteral"',
      'PLAIN_VAR=hello # trailing comment',
    ].join('\n'));
    expect(parsedEnv).toEqual({
      PUBLIC_URL: 'https://api.example.invalid',
      CHANNEL_OAUTH_HUB_PROVIDERS: 'facebook_page,instagram',
      AGENT_GATEWAY_PRIVATE_KEY_PEM: 'line1\nline2\\nliteral',
      PLAIN_VAR: 'hello',
    });

    const scrubbed = redactSecrets(
      `pem=${TEST_PRIVATE_PEM} jwt=${TEST_PROVISION_TOKEN} url=https://u:p@example.invalid key=${TEST_HUB_API_KEY}`,
      [TEST_PRIVATE_PEM, TEST_HUB_API_KEY],
    );
    expect(scrubbed).not.toContain('-----BEGIN');
    expect(scrubbed).not.toContain(TEST_PROVISION_TOKEN);
    expect(scrubbed).not.toContain(TEST_HUB_API_KEY);
    expect(scrubbed).not.toContain('u:p@');
  });

  it('runs as a read-only CLI exiting 0 on pass and 1 on fail without leaking secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ludy-preflight-cli-'));
    const envPath = join(dir, 'pilot.env');
    try {
      const escapedPem = TEST_PRIVATE_PEM.trim().replaceAll('\n', '\\n');
      writeFileSync(
        envPath,
        [
          `PUBLIC_URL=${baseUrl}`,
          `APP_URL=${baseUrl}/app`,
          `WEB_URL=${baseUrl}/web`,
          `AGENT_GATEWAY_URL=${baseUrl}`,
          'AGENT_GATEWAY_CLIENT_ID=ludy-pilot',
          'AGENT_GATEWAY_KEY_ID=kid-cli',
          `AGENT_GATEWAY_PRIVATE_KEY_PEM="${escapedPem}"`,
          'CHANNEL_OAUTH_HUB_URL=https://hub.example.invalid',
          `CHANNEL_OAUTH_HUB_API_KEY=${TEST_HUB_API_KEY}`,
          'CHANNEL_OAUTH_HUB_PROVIDERS=facebook_page',
        ].join('\n'),
        'utf8',
      );

      const { stdout } = await execFileAsync(process.execPath, [SCRIPT_PATH, '--env-file', envPath, '--sample-grant-id', 'grant-cli'], {
        encoding: 'utf8',
      });
      expect(stdout).toContain('PASS');
      expect(stdout).toContain('0 failed');
      expect(stdout).not.toContain('-----BEGIN');
      expect(stdout).not.toContain(TEST_HUB_API_KEY);
      expect(stdout).not.toContain(TEST_PROVISION_TOKEN);
      expect(stdout).not.toContain(TEST_COMPANY_TOKEN);

      // Fail path returns non-zero exit code (1) and still leaks nothing
      state.readyzStatus = 503;
      state.readyzBody = { ready: false, reason: 'database' };
      let exitStatus = 0;
      let failOut = '';
      try {
        await execFileAsync(process.execPath, [SCRIPT_PATH, '--env-file', envPath], { encoding: 'utf8' });
      } catch (err) {
        const execErr = err as { code?: number; stdout?: string; stderr?: string };
        exitStatus = execErr.code ?? 0;
        failOut = `${execErr.stdout ?? ''}${execErr.stderr ?? ''}`;
      }
      expect(exitStatus).toBe(1);
      expect(failOut).toContain('FAIL');
      expect(failOut).not.toContain('-----BEGIN');
      expect(failOut).not.toContain(TEST_HUB_API_KEY);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('contains no file-writing calls (read-only guarantee)', () => {
    const source = readFileSync(SCRIPT_PATH, 'utf8');
    expect(source).not.toMatch(/\b(writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|mkdirSync)\b/);
  });

  it('audits Meta Ads OAuth callbacks in direct and hub modes including /connect Location alignment (#13206)', async () => {
    // Neither meta_ads nor metawrite_ads configured -> returns empty array
    expect(await auditMetaAdsOAuthCallbacks({ env: { APP_URL: 'https://app.example.invalid' } })).toEqual([]);

    // Direct self-hosted mode (AGPL default): pure PASS with exact callback URIs
    const directRes = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_META_ADS_APP_ID: '1234567890',
        CHANNEL_META_ADS_APP_SECRET: 'meta-read-secret-sentinel',
        CHANNEL_META_ADS_WRITE_APP_ID: '9876543210',
        CHANNEL_META_ADS_WRITE_APP_SECRET: 'meta-write-secret-sentinel',
      },
    });
    expect(directRes).toEqual([
      {
        id: 'oauth_callback_meta_ads',
        status: 'PASS',
        detail: 'mode=direct; meta_callback=https://app.example.invalid/channels/oauth/meta_ads/callback; app_callback=https://app.example.invalid/channels/oauth/meta_ads/callback',
      },
      {
        id: 'oauth_callback_metawrite_ads',
        status: 'PASS',
        detail: 'mode=direct; meta_callback=https://app.example.invalid/channels/oauth/metawrite_ads/callback; app_callback=https://app.example.invalid/channels/oauth/metawrite_ads/callback',
      },
    ]);
    expect(JSON.stringify(directRes)).not.toContain('meta-read-secret-sentinel');
    expect(JSON.stringify(directRes)).not.toContain('meta-write-secret-sentinel');

    // Direct mode validation failures: partial pair & non-numeric app id
    const directBad = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_META_ADS_APP_ID: 'not-digits',
        CHANNEL_META_ADS_APP_SECRET: 'meta-read-secret-sentinel',
        CHANNEL_META_ADS_WRITE_APP_ID: '9876543210',
      },
    });
    expect(directBad.map((r) => [r.id, r.status])).toEqual([
      ['oauth_callback_meta_ads', 'FAIL'],
      ['oauth_callback_metawrite_ads', 'FAIL'],
    ]);

    // Hub mode: verifies /oauth/<slug>/connect redirect_uri alignment without sending API key
    const seenHeaders: Array<HeadersInit | undefined> = [];
    const seenUrls: string[] = [];
    const alignedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      seenHeaders.push(init?.headers);
      expect(init?.redirect).toBe('manual');
      const slug = url.includes('/metawrite-ads/connect') ? 'metawrite-ads' : 'meta-ads';
      const metaLoc = new URL('https://www.facebook.com/v24.0/dialog/oauth');
      metaLoc.searchParams.set('client_id', '123456');
      metaLoc.searchParams.set('redirect_uri', `https://hub.example.invalid/oauth/${slug}/callback`);
      return new Response(null, { status: 302, headers: { location: metaLoc.toString() } });
    }) as typeof fetch;

    const hubOk = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads,metawrite_ads',
      },
      fetchImpl: alignedFetch,
    });
    expect(hubOk).toEqual([
      {
        id: 'oauth_callback_meta_ads',
        status: 'PASS',
        detail: 'mode=hub; meta_callback=https://hub.example.invalid/oauth/meta-ads/callback; app_callback=https://app.example.invalid/channels/oauth/meta_ads/callback; location_redirect_uri=aligned',
      },
      {
        id: 'oauth_callback_metawrite_ads',
        status: 'PASS',
        detail: 'mode=hub; meta_callback=https://hub.example.invalid/oauth/metawrite-ads/callback; app_callback=https://app.example.invalid/channels/oauth/metawrite_ads/callback; location_redirect_uri=aligned',
      },
    ]);
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]).toContain('/oauth/meta-ads/connect?');
    expect(seenUrls[1]).toContain('/oauth/metawrite-ads/connect?');
    for (const h of seenHeaders) expect(h).toBeUndefined();
    expect(JSON.stringify(hubOk)).not.toContain(TEST_HUB_API_KEY);

    // Hub mode: detects redirect_uri mismatch on Location header
    const mismatchFetch = (async () => {
      const metaLoc = new URL('https://www.facebook.com/v24.0/dialog/oauth');
      metaLoc.searchParams.set('redirect_uri', 'https://wrong-hub.example.invalid/oauth/meta-ads/callback?secret=leak123');
      return new Response(null, { status: 302, headers: { location: metaLoc.toString() } });
    }) as typeof fetch;
    const hubMismatch = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      },
      fetchImpl: mismatchFetch,
    });
    expect(hubMismatch[0]?.status).toBe('FAIL');
    expect(hubMismatch[0]?.detail).toContain('redirect_uri mismatch');
    expect(hubMismatch[0]?.detail).not.toContain('leak123');

    // Hub mode: rejects non-Meta Location host, non-default port/path, loopback hub on public app, hybrid half-pair, and non-3xx status
    const badHostFetch = (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.invalid/oauth' } })) as typeof fetch;
    const hubBadHost = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      },
      fetchImpl: badHostFetch,
    });
    expect(hubBadHost[0]?.status).toBe('FAIL');
    expect(hubBadHost[0]?.detail).toContain('Location target not allowed');

    const badPathFetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://www.facebook.com:8443/unrelated?redirect_uri=https://hub.example.invalid/oauth/meta-ads/callback' } })) as typeof fetch;
    const hubBadPath = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      },
      fetchImpl: badPathFetch,
    });
    expect(hubBadPath[0]?.status).toBe('FAIL');
    expect(hubBadPath[0]?.detail).toContain('Location target not allowed');

    const hubLoopbackOnPublic = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://localhost:9000',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      },
      fetchImpl: alignedFetch,
    });
    expect(hubLoopbackOnPublic[0]?.status).toBe('FAIL');
    expect(hubLoopbackOnPublic[0]?.detail).toContain('loopback');

    const hybridHalfPair = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
        CHANNEL_META_ADS_APP_SECRET: 'orphan-secret-sentinel',
      },
      fetchImpl: alignedFetch,
    });
    expect(hybridHalfPair[0]?.status).toBe('FAIL');
    expect(hybridHalfPair[0]?.detail).toContain('CHANNEL_META_ADS_APP_ID');

    const nonRedirectFetch = (async () => new Response('ok', { status: 200 })) as typeof fetch;
    const hubNonRedirect = await auditMetaAdsOAuthCallbacks({
      env: {
        APP_URL: 'https://app.example.invalid',
        CHANNEL_OAUTH_HUB_URL: 'https://hub.example.invalid',
        CHANNEL_OAUTH_HUB_API_KEY: TEST_HUB_API_KEY,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
      },
      fetchImpl: nonRedirectFetch,
    });
    expect(hubNonRedirect[0]?.status).toBe('FAIL');
    expect(hubNonRedirect[0]?.detail).toContain('HTTP 200');
  });
});
