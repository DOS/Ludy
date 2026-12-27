// Pilot readiness preflight (issue #308): the settings checks, the live probe with a fake fetch, and the exit codes.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { vaultKeyId, type S3Sender } from '@ludy/kernel-runtime';
import { KNOWN_DEFAULTS, MARKETPLACE_PARTNER_APP_ENV, PILOT_EXIT, REQUIRED_SECRETS, checkEnv, parsePilotArgs, probeBuildChecks, probeCors, probeDeployment, objectLockProbe, probeEvidenceHolds, runPilotCheck, type CheckResult, type Env, type Fetch } from '../src/pilot-check.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// Stand-in secrets built at run time, so no literal looks like a leaked key to gitleaks.
const fake = (name: string, length = 20) => `${name}-`.padEnd(length, '7');

const READY: Env = {
  PUBLIC_URL: 'https://crove.example.com',
  TRUSTED_PROXY_HOPS: '1',
  POSTGRES_PASSWORD: fake('pg'),
  LUDY_APP_DB_PASSWORD: fake('app'),
  LUDY_WORKER_DB_PASSWORD: fake('worker'),
  LUDY_PROBER_DB_PASSWORD: fake('prober'),
  LUDY_REPORTER_DB_PASSWORD: fake('reporter'),
  AUTH_DB_PASSWORD: fake('auth'),
  AUTH_JWT_SECRET: fake('jwt', 40),
  EXPORT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  AUTH_AUTOCONFIRM: 'false',
  AUTH_STEP_UP: 'required',
  AUTH_DISABLE_SIGNUP: 'true',
  SMTP_HOST: 'smtp.mailprovider.example',
  ALERT_WEBHOOK_URL: `https://alerts.example.com/hook/${fake('hook')}`,
  PROBER_HEARTBEAT_URL: `https://hc.example.com/ping/${fake('check')}`,
  COMPOSE_PROFILES: 'prober',
  COMPOSE_FILE: 'docker-compose.yml:compose.pilot.yml:docker-compose.override.yml:compose.host.yml',
  LUDY_MODULES: 'finance',
  LOG_FORMAT: 'json',
  BACKUP_S3_ENDPOINT: 'https://backups.storage.example',
  BACKUP_S3_BUCKET: 'crove-backups',
  BACKUP_S3_ACCESS_KEY_ID: fake('backup-key'),
  BACKUP_S3_SECRET_ACCESS_KEY: fake('backup-secret'),
  BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  BACKUP_HEARTBEAT_URL: `https://hc.example.com/ping/${fake('backup-check')}`,
};

const failures = (results: readonly CheckResult[]) => results.filter((r) => r.status === 'fail');
const failing = (env: Env) => failures(checkEnv(env)).map((r) => `${r.item}: ${r.message}`);
// The Secrets lines only: a part of a marketplace partner app is a failure of its own (the integrations checks), apart from the secret rule.
const secretFailures = (env: Env) => failing(env).filter((message) => message.startsWith('Secrets:'));

describe('pilot-check settings', () => {
  // #2261: the web app on its own origin, calling the API cross-origin.
  describe('split app and API (#2261)', () => {
    const SPLIT = { ...READY, PUBLIC_URL: 'https://api.example.com', APP_URL: 'https://app.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com' };

    it('passes when the app origin is the only one listed, and a same-origin deployment needs neither setting', () => {
      expect(failing(SPLIT)).toEqual([]);
      expect(checkEnv(SPLIT).find((r) => r.item === 'Split app and API')?.status).toBe('pass');
      expect(checkEnv(READY).some((r) => r.item === 'Split app and API')).toBe(false);
    });

    it('fails an app origin the API does not allow, a wildcard, a path and more origins than the app', () => {
      expect(failing({ ...SPLIT, CORS_ALLOWED_ORIGINS: '' })).toEqual([expect.stringMatching(/^Split app and API: APP_URL is https:\/\/app\.example\.com.*does not list it/)]);
      expect(failing({ ...SPLIT, CORS_ALLOWED_ORIGINS: '*' })).toEqual([expect.stringMatching(/^Split app and API: .*wildcard/)]);
      expect(failing({ ...SPLIT, CORS_ALLOWED_ORIGINS: 'https://app.example.com/' })).toEqual([expect.stringMatching(/^Split app and API: .*origin only/)]);
      expect(failing({ ...SPLIT, CORS_ALLOWED_ORIGINS: 'https://app.example.com,https://other.example.com' })).toEqual([expect.stringMatching(/^Split app and API: .*remove the others/)]);
      expect(failing({ ...READY, CORS_ALLOWED_ORIGINS: 'https://app.example.com' })).toEqual([expect.stringMatching(/^Split app and API: CORS_ALLOWED_ORIGINS is set without APP_URL/)]);
    });

    it('fails an APP_URL that is not https and a CORS list that serves nobody', () => {
      expect(failing({ ...SPLIT, APP_URL: 'http://app.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com' })).toEqual(
        expect.arrayContaining([expect.stringMatching(/^TLS: APP_URL is http:\/\/app\.example\.com/)]),
      );
      expect(failing({ ...SPLIT, APP_URL: 'https://api.example.com' })).toEqual([expect.stringMatching(/^Split app and API: APP_URL is the same origin as PUBLIC_URL/)]);
    });

    it('accepts APP_URL_ALIASES when listed in CORS_ALLOWED_ORIGINS and fails missing, extra, or non-https aliases (#11158)', () => {
      const DUAL = {
        ...SPLIT,
        APP_URL_ALIASES: 'https://app.ludy.so',
        CORS_ALLOWED_ORIGINS: 'https://app.example.com,https://app.ludy.so',
      };
      expect(failing(DUAL)).toEqual([]);
      expect(checkEnv(DUAL).find((r) => r.item === 'Split app and API')?.status).toBe('pass');
      expect(failing({ ...DUAL, CORS_ALLOWED_ORIGINS: 'https://app.example.com' })).toEqual([
        expect.stringMatching(/^Split app and API: APP_URL_ALIASES lists https:\/\/app\.ludy\.so.*does not list it/),
      ]);
      expect(failing({ ...DUAL, CORS_ALLOWED_ORIGINS: 'https://app.example.com,https://app.ludy.so,https://other.example.com' })).toEqual([
        expect.stringMatching(/^Split app and API: .*remove the others/),
      ]);
      expect(failing({ ...SPLIT, APP_URL_ALIASES: 'http://app.ludy.so', CORS_ALLOWED_ORIGINS: 'https://app.example.com' })).toEqual(
        expect.arrayContaining([expect.stringMatching(/^TLS: APP_URL_ALIASES is http:\/\/app\.ludy\.so/)]),
      );
      expect(failing({ ...SPLIT, APP_URL_ALIASES: 'https://app.ludy.so/path' })).toEqual([
        expect.stringMatching(/^Split app and API: APP_URL_ALIASES/),
      ]);
    });

    it('accepts https PUBLIC_URL_ALIASES and fails malformed or plain http entries (#11196)', () => {
      expect(failing({ ...SPLIT, PUBLIC_URL_ALIASES: 'https://api.ludy.so' })).toEqual([]);
      expect(failing({ ...SPLIT, PUBLIC_URL_ALIASES: 'http://api.ludy.so' })).toEqual([
        expect.stringMatching(/^TLS: PUBLIC_URL_ALIASES is http:\/\/api\.ludy\.so/),
      ]);
      expect(failing({ ...SPLIT, PUBLIC_URL_ALIASES: 'https://api.ludy.so/path' })).toEqual([
        expect.stringMatching(/^TLS: PUBLIC_URL_ALIASES/),
      ]);
    });
  });

  it('fails TLS when TRUSTED_PROXY_HOPS does not count the reverse proxy (#564)', () => {
    for (const hops of [undefined, '0', ' ', 'one', '6']) {
      expect(failing({ ...READY, TRUSTED_PROXY_HOPS: hops }), String(hops)).toEqual([expect.stringMatching(/^TLS: TRUSTED_PROXY_HOPS is .*one email budget/)]);
    }
    expect(failing({ ...READY, TRUSTED_PROXY_HOPS: '2' })).toEqual([]);
  });

  // #1214: the previous inbound secret of a rotation, checked as the current one, never printed, and a reminder to
  // remove it.
  it('checks a previous inbound secret like the current one and asks to remove it once the rotation is done (#1214)', () => {
    const current = fake('inbound-current', 40);
    const previous = fake('inbound-previous', 40);
    const env = { ...READY, INBOUND_DOMAIN: 'in.example.com', INBOUND_SECRET: current };
    expect(failing({ ...env, INBOUND_SECRET_PREVIOUS: previous })).toEqual([]);
    const reminder = checkEnv({ ...env, INBOUND_SECRET_PREVIOUS: previous }).find((r) => r.item === 'Secrets' && r.status === 'manual');
    expect(reminder?.message).toMatch(/^INBOUND_SECRET_PREVIOUS is set: an inbound secret rotation is under way/);
    expect(checkEnv(env).some((r) => r.item === 'Secrets' && r.status === 'manual')).toBe(false);
    expect(failing({ ...env, INBOUND_SECRET_PREVIOUS: current })).toEqual(['Secrets: INBOUND_SECRET_PREVIOUS is the same as INBOUND_SECRET']);
    expect(failing({ ...READY, INBOUND_SECRET_PREVIOUS: previous })).toEqual(['Secrets: INBOUND_SECRET_PREVIOUS is set without INBOUND_SECRET']);
    expect(failing({ ...env, INBOUND_SECRET_PREVIOUS: 'short' })).toEqual(['Secrets: INBOUND_SECRET_PREVIOUS is shorter than 32 characters']);
    expect(failing({ ...env, INBOUND_SECRET_PREVIOUS: 'change-me-to-a-long-random-string-0123456789' })).toEqual([
      'Secrets: INBOUND_SECRET_PREVIOUS still has a sample value from .env.example or docker-compose.yml',
    ]);
    for (const result of checkEnv({ ...env, INBOUND_SECRET_PREVIOUS: previous })) expect(result.message).not.toContain(previous);
  });

  // #1888: the worker reports envelopes under a key it cannot open; the preflight names the keys it opens and points there.
  it('names the credential keys the worker opens and fails one that does not parse (#1888)', () => {
    const bytes = (start: number) => Buffer.from(Array.from({ length: 32 }, (_, i) => (start + i * 7) % 256));
    const [current, previous] = [bytes(1), bytes(2)];
    const line = (env: Env) => checkEnv(env).find((r) => r.item === 'Credential key');
    expect(line(READY)).toMatchObject({ status: 'manual', message: expect.stringMatching(/^the worker opens tokens and subject keys sealed under the key in CREDENTIAL_KEY_FILE .*"\[credential-reseal\] ERROR sealed under a key this worker cannot open"/) });
    expect(line({ ...READY, CREDENTIAL_KEY: current.toString('base64') })?.message).toContain(`the worker opens tokens and subject keys sealed under CREDENTIAL_KEY (${vaultKeyId(current)}); `);
    expect(line({ ...READY, CREDENTIAL_KEY: current.toString('base64'), CREDENTIAL_KEY_PREVIOUS: previous.toString('hex') })?.message).toContain(
      `the worker opens tokens and subject keys sealed under CREDENTIAL_KEY (${vaultKeyId(current)}) and CREDENTIAL_KEY_PREVIOUS (${vaultKeyId(previous)}); `,
    );
    // With the key in its file, the previous key from the environment is opened too, and named.
    expect(line({ ...READY, CREDENTIAL_KEY_PREVIOUS: previous.toString('hex') })?.message).toContain(
      `the worker opens tokens and subject keys sealed under the key in CREDENTIAL_KEY_FILE (docker compose: /data/keys/credential.key on the keys volume) and CREDENTIAL_KEY_PREVIOUS (${vaultKeyId(previous)}); `,
    );
    expect(line(READY)?.message).toContain('docker compose logs worker | grep "cannot open"');
    // A sample value fails as for every optional secret (Codex review): the worker would refuse it at start.
    expect(failing({ ...READY, CREDENTIAL_KEY_PREVIOUS: 'change-me' })).toEqual(['Secrets: CREDENTIAL_KEY_PREVIOUS still has a sample value']);
    // The MISA AMIS ClientID is an optional secret too: a sample value fails, an unset one does not (the connector is off).
    expect(failing({ ...READY, MISA_AMIS_CLIENT_ID: 'change-me' })).toEqual(['Secrets: MISA_AMIS_CLIENT_ID still has a sample value']);
    // Ludy's own Lazada partner app (#5491): its secret is an optional secret too.
    expect(secretFailures({ ...READY, MARKETPLACE_LAZADA_APP_SECRET: 'change-me' })).toEqual(['Secrets: MARKETPLACE_LAZADA_APP_SECRET still has a sample value']);
    expect(secretFailures({ ...READY, MARKETPLACE_LAZADA_APP_SECRET: fake('lazada-app-secret') })).toEqual([]);
    // The TikTok Shop partner app (#5491, slice 2): its key and secret are optional secrets too.
    expect(secretFailures({ ...READY, MARKETPLACE_TIKTOK_APP_SECRET: 'change-me' })).toEqual(['Secrets: MARKETPLACE_TIKTOK_APP_SECRET still has a sample value']);
    expect(secretFailures({ ...READY, MARKETPLACE_TIKTOK_APP_KEY: 'change-me' })).toEqual(['Secrets: MARKETPLACE_TIKTOK_APP_KEY still has a sample value']);
    expect(secretFailures({ ...READY, MARKETPLACE_TIKTOK_APP_SECRET: fake('tiktok-app-secret') })).toEqual([]);
    // The Shopee partner app (#5491, slice 3): its partner key is an optional secret too.
    expect(secretFailures({ ...READY, MARKETPLACE_SHOPEE_PARTNER_KEY: 'change-me' })).toEqual(['Secrets: MARKETPLACE_SHOPEE_PARTNER_KEY still has a sample value']);
    expect(secretFailures({ ...READY, MARKETPLACE_SHOPEE_PARTNER_KEY: fake('shopee-partner-key') })).toEqual([]);
    expect(failing({ ...READY, MISA_AMIS_CLIENT_ID: '' })).toEqual([]);
    // The previous Zalo OA secret key: a sample value fails, and while it is set a manual item reminds to remove it (#2348).
    expect(failing({ ...READY, CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS: 'change-me' })).toEqual(['Secrets: CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS still has a sample value']);
    expect(checkEnv({ ...READY, CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS: 'an-older-oa-secret-key' }).some((r) => r.item === 'Zalo OA key rotation' && r.status === 'manual')).toBe(true);
    expect(checkEnv(READY).some((r) => r.item === 'Zalo OA key rotation')).toBe(false);
    expect(failing({ ...READY, CREDENTIAL_KEY: 'not-a-key', CREDENTIAL_KEY_PREVIOUS: previous.toString('hex').slice(2) })).toEqual([
      'Secrets: CREDENTIAL_KEY is not a 32-byte key as base64 or 64 hex characters (openssl rand -base64 32)',
      'Secrets: CREDENTIAL_KEY_PREVIOUS is not a 32-byte key as base64 or 64 hex characters (openssl rand -base64 32)',
    ]);
  });

  it('requires dedicated EMAIL_UNSUBSCRIBE_KEY when email module is enabled and reminds on 12-month rotation (#543)', () => {
    const current = Buffer.alloc(32, 11).toString('base64');
    const previous = Buffer.alloc(32, 12).toString('hex');
    const emailEnv = { ...READY, LUDY_MODULES: 'finance,email' };
    expect(failing(emailEnv)).toEqual([
      'Secrets: EMAIL_UNSUBSCRIBE_KEY (or EMAIL_UNSUBSCRIBE_KEY_FILE) is required on a public deployment when LUDY_MODULES includes email',
    ]);
    expect(failing({ ...emailEnv, EMAIL_UNSUBSCRIBE_KEY: READY.EXPORT_ENCRYPTION_KEY })).toEqual([
      'Secrets: EMAIL_UNSUBSCRIBE_KEY must be separate from EXPORT_ENCRYPTION_KEY',
    ]);
    const ctxBytes = Buffer.alloc(32, 13);
    expect(
      failing({
        ...emailEnv,
        EMAIL_UNSUBSCRIBE_KEY: ctxBytes.toString('base64'),
        LUDY_CONTEXT_TOKEN_KEY: ctxBytes.toString('base64url'),
      }),
    ).toEqual(['Secrets: EMAIL_UNSUBSCRIBE_KEY must be separate from LUDY_CONTEXT_TOKEN_KEY']);
    expect(failing({ ...emailEnv, EMAIL_UNSUBSCRIBE_KEY: 'change-me' })).toEqual([
      'Secrets: EMAIL_UNSUBSCRIBE_KEY still has a sample value',
    ]);
    expect(failing({ ...emailEnv, EMAIL_UNSUBSCRIBE_KEY: current, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: previous })).toEqual([]);
    const reminder = checkEnv({ ...emailEnv, EMAIL_UNSUBSCRIBE_KEY: current, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: previous }).find(
      (r) => r.item === 'Email unsubscribe key rotation' && r.status === 'manual',
    );
    expect(reminder?.message).toContain('12 months');
    for (const result of checkEnv({ ...emailEnv, EMAIL_UNSUBSCRIBE_KEY: current, EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: previous })) {
      expect(result.message).not.toContain(current);
      expect(result.message).not.toContain(previous);
    }
  });

  // #2175: JSON logs carry the request and org id, so a public deployment is asked to turn them on; a reminder, never a failure.
  it('recommends LOG_FORMAT=json on a public URL as a manual item, not a failure', () => {
    const logs = (env: Env) => checkEnv(env).filter((r) => r.item === 'Logs');
    expect(logs(READY)).toEqual([]);
    for (const env of [{ ...READY, LOG_FORMAT: undefined }, { ...READY, LOG_FORMAT: 'text' }, { ...READY, LOG_FORMAT: '' }]) {
      expect(logs(env)).toEqual([{ item: 'Logs', status: 'manual', message: expect.stringContaining('LOG_FORMAT=json') }]);
      expect(failures(checkEnv(env))).toEqual([]);
    }
    expect(logs({ ...READY, LOG_FORMAT: undefined })[0]?.message).toContain('docs/runbooks/observability.md');
    // A laptop on localhost is not asked.
    expect(logs({ ...READY, PUBLIC_URL: 'http://localhost:8080', LOG_FORMAT: undefined })).toEqual([]);
  });

  it('passes a ready deployment and leaves the human items as manual', () => {
    const results = checkEnv(READY);
    expect(failures(results)).toEqual([]);
    expect(results.filter((r) => r.status === 'manual').map((r) => r.item)).toEqual(['Alerts', 'Credential key', 'Roles', 'WAL archiving', 'Extraction sandbox', 'RLS matrix', 'Backups', 'Evidence holds', 'Owner sign-off']);
    // Evidence holds (#1009): the bucket's Object Lock is confirmed by hand; without S3 or with holds off, the owner
    // accepts that posted files are not held.
    const holds = (env: Record<string, string | undefined>) => checkEnv(env).find((r) => r.item === 'Evidence holds')?.message;
    expect(holds(READY)).toMatch(/^posted invoice files get no retention hold/);
    expect(holds({ ...READY, STORAGE: 's3' })).toMatch(/^confirm the files bucket has Object Lock/);
    expect(holds({ ...READY, STORAGE: 's3', EVIDENCE_LOCK_DAYS: '0' })).toMatch(/^posted invoice files get no retention hold/);
    expect(results.find((r) => r.item === 'Alerts' && r.status === 'pass')?.message).toBe('alerts go to alerts.example.com, from the prober the compose profile starts');
  });

  it('requires alerts on an https webhook the prober accepts (M1-9, issue #309)', () => {
    expect(failing({ ...READY, ALERT_WEBHOOK_URL: undefined })).toEqual([expect.stringContaining('ALERT_WEBHOOK_URL is unset')]);
    expect(failing({ ...READY, ALERT_WEBHOOK_URL: 'http://alerts.example.com/hook' })).toEqual([expect.stringContaining('ALERT_WEBHOOK_URL is not https')]);
    expect(failing({ ...READY, ALERT_WEBHOOK_URL: 'not a url' })).toEqual([expect.stringContaining('ALERT_WEBHOOK_URL is not a URL')]);
    expect(failing({ ...READY, PROBER_HEARTBEAT_URL: 'http://hc.example.com/ping/x' })).toEqual([expect.stringContaining('PROBER_HEARTBEAT_URL is not https')]);
    // The prober's own rules: a Telegram webhook needs the chat id.
    const telegram = { ...READY, ALERT_WEBHOOK_URL: `https://api.telegram.org/bot${fake('token')}/sendMessage` };
    expect(failing(telegram)).toEqual([expect.stringContaining('ALERT_TELEGRAM_CHAT_ID')]);
    expect(failing({ ...telegram, ALERT_TELEGRAM_CHAT_ID: '-1001234567890' })).toEqual([]);
    // A malformed archive setting disables only the prober's marker check (#2094): the preflight says so, naming the setting.
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', S3_ENDPOINT: 'not a url' })).toEqual([
      'Alerts: the prober would not check the WORM verification marker: invalid archive settings: S3_ENDPOINT (docs/runbooks/worm-archive.md)',
    ]);
    // A bucket that is missing and a half pair of the prober's own key are reported as well.
    expect(failing({ ...READY, ARCHIVE_STORE: 's3' })).toEqual([
      'Alerts: the prober would not check the WORM verification marker: ARCHIVE_STORE=s3 needs ARCHIVE_S3_BUCKET (docs/runbooks/worm-archive.md)',
    ]);
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', PROBER_ARCHIVE_S3_ACCESS_KEY_ID: fake('reader') })).toEqual([
      expect.stringContaining('set both PROBER_ARCHIVE_S3_ACCESS_KEY_ID and PROBER_ARCHIVE_S3_SECRET_ACCESS_KEY, or neither'),
    ]);
    // No key of its own and no opt-in to the default credential chain (#2098): reported, naming both ways out.
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive' })).toEqual([
      expect.stringContaining('PROBER_ARCHIVE_S3_DEFAULT_CHAIN=true'),
    ]);
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', PROBER_ARCHIVE_S3_DEFAULT_CHAIN: 'true' })).toEqual([]);
    // The worker's own key in the shared .env is never the prober's: Compose does not pass it, so with it in the .env and no
    // key of the prober's own the preflight still reports that the prober has no credentials, and does not name the key.
    const worker = { S3_ACCESS_KEY_ID: fake('worker-key'), S3_SECRET_ACCESS_KEY: fake('worker-secret') };
    const withWorkerKey = failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', ...worker });
    expect(withWorkerKey).toEqual([expect.stringContaining('PROBER_ARCHIVE_S3_DEFAULT_CHAIN=true')]);
    expect(JSON.stringify(withWorkerKey)).not.toContain(worker.S3_ACCESS_KEY_ID);
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', ...worker, PROBER_ARCHIVE_S3_DEFAULT_CHAIN: 'true' })).toEqual([]);
    // A prober key that is the worker's key is the same mistake whatever Compose passes: reported.
    expect(
      failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', ...worker, PROBER_ARCHIVE_S3_ACCESS_KEY_ID: worker.S3_ACCESS_KEY_ID, PROBER_ARCHIVE_S3_SECRET_ACCESS_KEY: fake('reader-secret') }),
    ).toEqual([expect.stringContaining("PROBER_ARCHIVE_S3_ACCESS_KEY_ID is the worker's S3_ACCESS_KEY_ID")]);
    expect(failing({ ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', ...worker, PROBER_ARCHIVE_S3_ACCESS_KEY_ID: fake('reader'), PROBER_ARCHIVE_S3_SECRET_ACCESS_KEY: fake('reader-secret') })).toEqual([]);
  });

  it("asks a person to confirm the prober's role when it shares the worker's default credential chain (#2109)", () => {
    const manual = (env: Env) => checkEnv(env).filter((r) => r.item === 'Alerts' && r.status === 'manual').map((r) => r.message);
    const shared = { ...READY, ARCHIVE_STORE: 's3', ARCHIVE_S3_BUCKET: 'crove-archive', S3_ACCESS_KEY_ID: undefined, PROBER_ARCHIVE_S3_DEFAULT_CHAIN: 'true' };
    // A warning, not a failure: the deployment may give the prober a role of its own on a host of its own.
    expect(failing(shared)).toEqual([]);
    expect(manual(shared)).toEqual([
      expect.stringContaining('PUBLIC_URL/healthz every 5 minutes'),
      expect.stringContaining("ARCHIVE_STORE=s3 with no S3_ACCESS_KEY_ID (the worker reads and writes the archive on the SDK's default credential chain) and PROBER_ARCHIVE_S3_DEFAULT_CHAIN=true"),
    ]);
    // An empty S3_ACCESS_KEY_ID is the same as none, as the compose file passes it.
    expect(manual({ ...shared, S3_ACCESS_KEY_ID: '' })).toHaveLength(2);
    // Not when the worker has a static key (the prober's chain is then not the worker's), no opt-in, or another store.
    expect(manual({ ...shared, S3_ACCESS_KEY_ID: fake('worker-key') })).toHaveLength(1);
    expect(manual({ ...shared, PROBER_ARCHIVE_S3_DEFAULT_CHAIN: undefined })).toHaveLength(1);
    expect(manual({ ...shared, PROBER_ARCHIVE_S3_DEFAULT_CHAIN: 'false' })).toHaveLength(1);
    expect(manual({ ...shared, ARCHIVE_STORE: 'local' })).toHaveLength(1);
    // Not beside the failures it would only repeat: a pair of its own with the opt-in (refused), no bucket, a bad endpoint.
    const reader = { PROBER_ARCHIVE_S3_ACCESS_KEY_ID: fake('reader'), PROBER_ARCHIVE_S3_SECRET_ACCESS_KEY: fake('reader-secret') };
    expect(manual({ ...shared, ...reader })).toHaveLength(1);
    expect(manual({ ...shared, ARCHIVE_S3_BUCKET: undefined })).toHaveLength(1);
    expect(manual({ ...shared, S3_ENDPOINT: 'not a url' })).toHaveLength(1);
  });

  it('requires backups in a second location over https, apart from the files bucket (issues #307, #351)', () => {
    expect(checkEnv(READY).find((r) => r.item === 'Backups' && r.status === 'pass')?.message).toBe(
      'backups go to backups.storage.example, bucket crove-backups, sealed with BACKUP_ENCRYPTION_KEY',
    );
    expect(failing({ ...READY, BACKUP_S3_ENDPOINT: undefined })).toEqual([expect.stringContaining("BACKUP_S3_ENDPOINT is unset: the nightly backups stay on the server's own disk")]);
    expect(failing({ ...READY, BACKUP_S3_ENDPOINT: 'http://backups.storage.example' })).toEqual([expect.stringContaining('travel in the clear')]);
    expect(failing({ ...READY, BACKUP_S3_ENDPOINT: 'https://127.0.0.1:9000' })).toEqual([expect.stringContaining('not a second location')]);
    expect(failing({ ...READY, BACKUP_S3_SECRET_ACCESS_KEY: undefined })).toEqual([expect.stringContaining('BACKUP_S3_SECRET_ACCESS_KEY is unset')]);
    const sameBucket = { ...READY, STORAGE: 's3', S3_ENDPOINT: 'https://backups.storage.example', S3_BUCKET: 'crove-backups' };
    expect(failing(sameBucket)).toEqual([expect.stringContaining('BACKUP_S3_BUCKET is the files bucket itself')]);
    expect(failing({ ...READY, BACKUP_ENCRYPTION_KEY: 'change-me' })).toEqual([expect.stringContaining('BACKUP_ENCRYPTION_KEY is not 32 bytes')]);
    expect(failing({ ...READY, BACKUP_ENCRYPTION_KEY: READY.EXPORT_ENCRYPTION_KEY })).toEqual([expect.stringContaining('give each its own key')]);
    // The same 32 bytes written as hex are the same key.
    expect(failing({ ...READY, BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('hex') })).toEqual([expect.stringContaining('give each its own key')]);
    expect(failing({ ...READY, BACKUP_HEARTBEAT_URL: 'http://hc.example.com/ping/x' })).toEqual([expect.stringContaining('BACKUP_HEARTBEAT_URL is not https')]);
    // Without a heartbeat it passes, and asks the owner to accept or fix it. Without a key it fails (#2118, below).
    const manual = checkEnv({ ...READY, BACKUP_HEARTBEAT_URL: undefined }).filter((r) => r.item === 'Backups' && r.status !== 'pass');
    expect(manual.map((r) => r.status)).toEqual(['manual', 'manual']);
    expect(manual.map((r) => r.message)).toEqual([
      expect.stringContaining('BACKUP_HEARTBEAT_URL is unset'),
      expect.stringContaining('restore onto a scratch stack passed'),
    ]);
  });

  it('asks to confirm the prober cron and the heartbeat when the settings do not show them', () => {
    const manual = (env: Env) => checkEnv(env).filter((r) => r.item === 'Alerts' && r.status === 'manual').map((r) => r.message);
    expect(manual(READY)).toEqual([expect.stringContaining('PUBLIC_URL/healthz every 5 minutes')]);
    const bare = manual({ ...READY, COMPOSE_PROFILES: undefined, PROBER_HEARTBEAT_URL: undefined });
    expect(bare).toEqual([expect.stringContaining('healthz'), expect.stringContaining('COMPOSE_PROFILES does not include prober'), expect.stringContaining('PROBER_HEARTBEAT_URL is unset')]);
    expect(manual({ ...READY, COMPOSE_PROFILES: 'tools, prober' })).toHaveLength(1);
  });

  it('fails an empty .env: docker compose would run every local default', () => {
    const problems = failing({});
    expect(problems.some((p) => p.startsWith('TLS: PUBLIC_URL is unset'))).toBe(true);
    for (const name of REQUIRED_SECRETS) expect(problems.some((p) => p.startsWith(`Secrets: ${name} is unset`)), name).toBe(true);
    expect(problems.some((p) => p.includes('AUTH_AUTOCONFIRM is unset'))).toBe(true);
    expect(problems.some((p) => p.includes('SMTP_HOST is unset'))).toBe(true);
    expect(problems.some((p) => p.startsWith('Sign-up limited: AUTH_DISABLE_SIGNUP is unset'))).toBe(true);
  });

  // #2704: a provider of the deployment's own, where Crove cannot close sign-up but can limit who uses the deployment.
  it('counts AUTH_ALLOWED_EMAILS as the limit when the deployment signs in at a provider of its own', () => {
    const own = { ...READY, AUTH_DISABLE_SIGNUP: undefined, AUTH_UPSTREAM_URL: '', PUBLIC_AUTH_URL: 'https://idp.example.test/auth/v1' };
    expect(failing({ ...own, AUTH_ALLOWED_EMAILS: 'owner@example.test' })).toEqual([]);
    expect(failing(own).some((p) => p.startsWith('Sign-up limited'))).toBe(true);
    // A list that parses to nobody limits nothing.
    expect(failing({ ...own, AUTH_ALLOWED_EMAILS: ', ,' }).some((p) => p.startsWith('Sign-up limited'))).toBe(true);
    // An absent AUTH_UPSTREAM_URL line is compose's default, the bundled Supabase Auth: a stray PUBLIC_AUTH_URL does not make it a provider of its own.
    const { AUTH_UPSTREAM_URL: _absent, ...stray } = own;
    expect(failing({ ...stray, AUTH_ALLOWED_EMAILS: 'owner@example.test' }).some((p) => p.startsWith('Sign-up limited'))).toBe(true);
    // With the bundled Supabase Auth the list does not close its sign-up: the old rule stands.
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: undefined, AUTH_ALLOWED_EMAILS: 'owner@example.test' }).some((p) => p.startsWith('Sign-up limited'))).toBe(true);
  });

  // #2118: the settings that make a deployment other people reach safe by default.
  describe('pilot defaults (#2118)', () => {
    const stripped = (message: string) => message.replace(/^[^:]+: /, '');

    it('fails when the API and the worker run as the one all-in-one process', () => {
      for (const env of [{ COMPOSE_FILE: undefined }, { COMPOSE_FILE: 'docker-compose.yml:compose.host.yml' }, { COMPOSE_FILE: 'docker-compose.yml:docker-compose.split.yml' }]) {
        expect(failing({ ...READY, ...env }), JSON.stringify(env)).toEqual([expect.stringMatching(/^Roles: COMPOSE_FILE (?:does not list compose\.pilot\.yml|and LUDY_ROLES are unset).*command all/)]);
      }
      expect(failing({ ...READY, COMPOSE_PROFILES: 'prober,all-in-one' })).toEqual([expect.stringMatching(/^Roles: COMPOSE_PROFILES includes all-in-one/)]);
      expect(failing({ ...READY, COMPOSE_PROFILES: 'all-in-one' })).toEqual([expect.stringMatching(/^Roles: COMPOSE_PROFILES includes all-in-one/)]);
      // The kernel's own opt-in is the same statement the other way round.
      for (const allow of ['true', 'TRUE']) expect(failing({ ...READY, LUDY_ALLOW_ALL_IN_ONE: allow }), allow).toEqual([expect.stringMatching(/^Roles: LUDY_ALLOW_ALL_IN_ONE is set: /)]);
      expect(failing({ ...READY, LUDY_ALLOW_ALL_IN_ONE: 'false' })).toEqual([]);
      expect(failing({ ...READY, CROVE_ALLOW_ALL_IN_ONE: 'true' })).toEqual([]);
      // `*` starts every profile.
      for (const profiles of ['*', 'prober,*']) expect(failing({ ...READY, COMPOSE_PROFILES: profiles }), profiles).toEqual([expect.stringMatching(/^Roles: COMPOSE_PROFILES includes all-in-one \(or \*\)/)]);
    });

    it('accepts the pilot compose file in any position, as a path, with either list separator', () => {
      for (const file of ['compose.pilot.yml', '/opt/crove/docker-compose.yml:/opt/crove/compose.pilot.yml', 'docker-compose.yml;compose.pilot.yml;compose.host.yml', String.raw`C:\crove\docker-compose.yml;C:\crove\compose.pilot.yml`]) {
        expect(failing({ ...READY, COMPOSE_FILE: file }), file).toEqual([]);
      }
      // A file that only ends the same way is another file.
      expect(failing({ ...READY, COMPOSE_FILE: 'docker-compose.yml:my-compose.pilot.yml' })).toEqual([expect.stringContaining('Roles: COMPOSE_FILE does not list')]);
    });

    it('takes the roles a deployment without docker compose names in LUDY_ROLES', () => {
      expect(failing({ ...READY, COMPOSE_FILE: undefined, LUDY_ROLES: 'api, worker' })).toEqual([]);
      expect(failing({ ...READY, COMPOSE_FILE: undefined, LUDY_ROLES: 'worker,api' })).toEqual([]);
      expect(failing({ ...READY, COMPOSE_FILE: undefined, CROVE_ROLES: 'all' })).toEqual([expect.stringContaining('Roles: COMPOSE_FILE and LUDY_ROLES are unset')]);
      expect(failing({ ...READY, COMPOSE_FILE: undefined, LUDY_ROLES: 'all' })).toEqual([expect.stringContaining('Roles: LUDY_ROLES includes all')]);
      expect(failing({ ...READY, COMPOSE_FILE: undefined, LUDY_ROLES: 'api' })).toEqual([expect.stringContaining('Roles: LUDY_ROLES must name both api and worker')]);
      expect(failing({ ...READY, COMPOSE_FILE: undefined, LUDY_ROLES: 'api,worker,all' })).toEqual([expect.stringContaining('LUDY_ROLES includes all')]);
      // A COMPOSE_FILE without the pilot file wins over the statement: docker compose would run all-in-one.
      expect(failing({ ...READY, COMPOSE_FILE: 'docker-compose.yml', LUDY_ROLES: 'api,worker' })).toEqual([expect.stringMatching(/^Roles: COMPOSE_FILE does not list compose\.pilot\.yml/)]);
    });

    it('fails an empty or unknown LUDY_MODULES and ignores retired CROVE_MODULES', () => {
      for (const modules of [undefined, '', '  ', ' , ']) {
        expect(failing({ ...READY, LUDY_MODULES: modules }), String(modules)).toEqual([expect.stringMatching(/^Modules: LUDY_MODULES is empty: .*Social's public routes/)]);
      }
      // The prober refuses the same list on its own (Alerts), so look at the item.
      expect(failing({ ...READY, LUDY_MODULES: 'finance,sosial' })).toContainEqual(expect.stringContaining('Modules: LUDY_MODULES names 1 module(s) this build does not ship'));
      expect(failing({ ...READY, LUDY_MODULES: 'Finance, CRM' })).toEqual([]);
      expect(failing({ ...READY, LUDY_MODULES: 'finance', CROVE_MODULES: 'bad-ignored' })).toEqual([]);
    });

    it('fails backups with no BACKUP_ENCRYPTION_KEY and drops the manual line it replaces', () => {
      const env = { ...READY, BACKUP_ENCRYPTION_KEY: undefined };
      expect(failing(env)).toEqual([expect.stringMatching(/^Backups: BACKUP_ENCRYPTION_KEY is unset: whoever can read the backup bucket/)]);
      expect(checkEnv(env).filter((r) => r.status === 'manual' && r.message.startsWith('BACKUP_ENCRYPTION_KEY is unset'))).toEqual([]);
      expect(failing({ ...env, BACKUP_ENCRYPTION_KEY: ' ' })).toHaveLength(1);
    });

    it('fails transcription turned on with no price per minute of audio, so the hard stop never refuses one (#2578)', () => {
      const on = { ...READY, MEETINGS_TRANSCRIBE: 'on', TRANSCRIBE_BASE_URL: 'https://stt.example.com/v1', TRANSCRIBE_MODEL: 'stt-model' };
      expect(failing(on)).toEqual([expect.stringMatching(/^Transcription price: MEETINGS_TRANSCRIBE is on while AI_PRICE_AUDIO_PER_MIN is 0/)]);
      expect(failing({ ...on, AI_PRICE_AUDIO_PER_MIN: '0.0' })).toHaveLength(1);
      expect(failing({ ...on, AI_PRICE_AUDIO_PER_MIN: '0.006' })).toEqual([]);
      // A price is a decimal string, compared as one (#3481): zero in any spelling and a value that is no decimal are no price; one below what a JS number holds is still a price.
      for (const none of ['0', '0.000', 'abc', 'n/a', '-1']) expect(failing({ ...on, AI_PRICE_AUDIO_PER_MIN: none }), none).toHaveLength(1);
      for (const some of ['0.0000000001', '1e-400']) expect(failing({ ...on, AI_PRICE_AUDIO_PER_MIN: some }), some).toEqual([]);
      expect(failing({ ...READY, MEETINGS_TRANSCRIBE: 'off' })).toEqual([]);
      // A shipped sample value of the provider's key is wrong too.
      expect(failing({ ...on, AI_PRICE_AUDIO_PER_MIN: '1', TRANSCRIBE_API_KEY: 'change-me' })).toEqual([expect.stringMatching(/TRANSCRIBE_API_KEY still has a sample value/)]);
    });

    it('fails transcription turned on with no provider URL or model, which leaves it silently off (#4524)', () => {
      const priced = { ...READY, MEETINGS_TRANSCRIBE: 'on', AI_PRICE_AUDIO_PER_MIN: '0.006' };
      const url = 'https://stt.example.com/v1';
      expect(failing({ ...priced, TRANSCRIBE_MODEL: 'stt-model' })).toEqual([expect.stringMatching(/^Transcription provider: MEETINGS_TRANSCRIBE is on while TRANSCRIBE_BASE_URL is unset/)]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: url })).toEqual([expect.stringMatching(/^Transcription provider: MEETINGS_TRANSCRIBE is on while TRANSCRIBE_MODEL is unset/)]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: ' ', TRANSCRIBE_MODEL: ' ' })).toHaveLength(2);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: url, TRANSCRIBE_MODEL: 'stt-model' })).toEqual([]);
      expect(checkEnv({ ...priced, TRANSCRIBE_BASE_URL: url, TRANSCRIBE_MODEL: 'stt-model' }).find((r) => r.item === 'Transcription provider')?.message).toBe(
        'TRANSCRIBE_BASE_URL (https://stt.example.com) and TRANSCRIBE_MODEL are set, so transcription can start',
      );
      // Switch off: nothing is asked, whatever is or is not set.
      expect(failing({ ...READY, MEETINGS_TRANSCRIBE: 'off' })).toEqual([]);
      expect(checkEnv({ ...READY }).find((r) => r.item === 'Transcription provider')?.message).toBe('transcription is off');
      // Not a URL, and plain http: the kernel's own rule (https, or http for loopback, or any host with TRANSCRIBE_ALLOW_INSECURE_HTTP=1).
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'not a url', TRANSCRIBE_MODEL: 'm' })).toEqual([expect.stringMatching(/^Transcription provider: TRANSCRIBE_BASE_URL is not a URL/)]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'http://stt.example.com:8000/v1', TRANSCRIBE_MODEL: 'm' })).toEqual([expect.stringMatching(/clear text/)]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'http://stt.example.com:8000/v1', TRANSCRIBE_MODEL: 'm', TRANSCRIBE_ALLOW_INSECURE_HTTP: '1' })).toEqual([]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'http://127.0.0.1:8000/v1', TRANSCRIBE_MODEL: 'm' })).toEqual([]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'http://localhost:8000/v1', TRANSCRIBE_MODEL: 'm' })).toEqual([]);
      expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'HTTPS://stt.example.com/v1', TRANSCRIBE_MODEL: 'm' })).toEqual([]);
      // Any other scheme stops the kernel from starting, with or without the insecure opt-in, and is reported as that and not as clear text.
      for (const allow of [undefined, '1']) {
        expect(failing({ ...priced, TRANSCRIBE_BASE_URL: 'ftp://stt.lan/v1', TRANSCRIBE_MODEL: 'm', TRANSCRIBE_ALLOW_INSECURE_HTTP: allow })).toEqual([expect.stringMatching(/must start with https:\/\/ \(it starts with ftp:\/\/\)/)]);
      }
      // Only the origin is ever shown: a path or credentials in the URL may carry a secret.
      const shown = checkEnv({ ...priced, TRANSCRIBE_BASE_URL: 'https://user:hunter2@stt.example.com/v1/tok-abc', TRANSCRIBE_MODEL: 'm' }).find((r) => r.item === 'Transcription provider')?.message ?? '';
      expect(shown).not.toMatch(/hunter2|tok-abc|user/);
    });

    it('fails an AI key with every AI_PRICE_* at 0, so the cost cap does nothing', () => {
      const ai = { ...READY, AI_API_KEY: fake('ai') };
      const expected = [expect.stringMatching(/^AI cost cap: AI_API_KEY is set while AI_PRICE_INPUT_PER_MTOK and AI_PRICE_OUTPUT_PER_MTOK are both 0/)];
      expect(failing(ai)).toEqual(expected);
      expect(failing({ ...ai, AI_PRICE_INPUT_PER_MTOK: '0', AI_PRICE_OUTPUT_PER_MTOK: '0.0' })).toEqual(expected);
      expect(failing({ ...ai, AI_PRICE_INPUT_PER_MTOK: '3' })).toEqual([]);
      expect(failing({ ...ai, AI_PRICE_OUTPUT_PER_MTOK: '15.5' })).toEqual([]);
      // Decimal, never a JS number (#3481): a malformed or negative price is none, a tiny one is a price, and either side alone is enough.
      for (const none of ['abc', 'n/a', '-3', '0.000']) expect(failing({ ...ai, AI_PRICE_INPUT_PER_MTOK: none, AI_PRICE_OUTPUT_PER_MTOK: none }), none).toEqual(expected);
      expect(failing({ ...ai, AI_PRICE_INPUT_PER_MTOK: '0.0000000001' })).toEqual([]);
      expect(failing({ ...ai, AI_PRICE_OUTPUT_PER_MTOK: '1e-400' })).toEqual([]);
      // No key, no AI calls, nothing to cap.
      expect(failing({ ...READY, AI_API_KEY: undefined })).toEqual([]);
      expect(failing({ ...READY, AI_API_KEY: '' })).toEqual([]);
    });

    it('fails an AI_IMAGE_MODEL with AI_PRICE_IMAGE at 0, so image generation never counts against the AI budget', () => {
      const img = { ...READY, AI_IMAGE_MODEL: 'gpt-image-1' };
      const expected = [expect.stringMatching(/^AI image price: AI_IMAGE_MODEL is set while AI_PRICE_IMAGE is 0/)];
      expect(failing(img)).toEqual(expected);
      expect(failing({ ...img, AI_PRICE_IMAGE: '0' })).toEqual(expected);
      expect(failing({ ...img, AI_PRICE_IMAGE: '0.00' })).toEqual(expected);
      for (const none of ['abc', '-0.04', '0.000']) expect(failing({ ...img, AI_PRICE_IMAGE: none }), none).toEqual(expected);
      expect(failing({ ...img, AI_PRICE_IMAGE: '0.04' })).toEqual([]);
      expect(failing({ ...READY, AI_IMAGE_MODEL: undefined, AI_PRICE_IMAGE: '0' })).toEqual([]);
    });

    it('names the setting, never its value', () => {
      const secret = fake('never-print-this', 40);
      const env = { ...READY, COMPOSE_FILE: secret, LUDY_MODULES: secret, AI_API_KEY: secret, LUDY_ROLES: secret, BACKUP_ENCRYPTION_KEY: undefined };
      const messages = failures(checkEnv(env)).map((r) => stripped(r.message));
      expect(messages.length).toBeGreaterThanOrEqual(4);
      for (const message of messages) expect(message).not.toContain(secret);
    });

    it('checks none of this on a loopback or unset PUBLIC_URL, where TLS already fails', () => {
      const local = { ...READY, PUBLIC_URL: 'http://localhost:8080', COMPOSE_FILE: undefined, LUDY_MODULES: undefined, AI_API_KEY: fake('ai'), BACKUP_ENCRYPTION_KEY: undefined };
      const items = failures(checkEnv(local)).map((r) => r.item);
      expect(items).toEqual(['TLS']);
      expect(checkEnv(local).some((r) => r.item === 'Roles' || r.item === 'Modules' || r.item === 'AI cost cap')).toBe(false);
    });

    // #2120: whether the database archives its WAL runs inside its container; the preflight sees only the overlay.
    it('names the 24 hour recovery point of a stack without the WAL overlay, and asks to confirm one that lists it', () => {
      const line = (env: Env) => checkEnv(env).find((r) => r.item === 'WAL archiving');
      expect(line(READY)).toMatchObject({ status: 'manual', message: expect.stringContaining('archives no WAL, so a restore goes back to last night') });
      const withOverlay = { ...READY, COMPOSE_FILE: `${String(READY.COMPOSE_FILE)}:tools/backup/compose.wal.yml` };
      expect(line(withOverlay)).toMatchObject({ status: 'manual', message: expect.stringContaining('wal.sh info lists a full base backup') });
      expect(line({ ...READY, COMPOSE_FILE: String(READY.COMPOSE_FILE).replace(/$/, ':my-compose.wal.yml') })?.message).toContain('archives no WAL');
      // Never a failure: the checklist of the pilot decides when it is required.
      expect(failing(withOverlay)).toEqual([]);
      expect(failing(READY)).toEqual([]);
    });

    it('asks a person to confirm the running roles and extract sandbox', () => {
      expect(checkEnv(READY).find((r) => r.item === 'Roles' && r.status === 'manual')?.message).toMatch(/docker compose ps lists api and worker and no ludy service/);
      expect(checkEnv(READY).find((r) => r.item === 'Extraction sandbox' && r.status === 'manual')?.message).toContain('docker compose ps ludy-extract');
    });
  });

  it('requires https on the public URLs browsers open', () => {
    expect(failing({ ...READY, PUBLIC_URL: 'http://crove.example.com' })).toEqual([expect.stringContaining('PUBLIC_URL is http://crove.example.com')]);
    expect(failing({ ...READY, PUBLIC_URL: 'https://localhost:8080' })).toEqual([expect.stringContaining('loopback')]);
    expect(failing({ ...READY, PUBLIC_URL: 'not a url' })).toEqual([expect.stringContaining('not a URL')]);
    expect(failing({ ...READY, PUBLIC_AUTH_URL: 'http://auth.example.com/auth/v1' })).toEqual([expect.stringContaining('PUBLIC_AUTH_URL')]);
    const s3 = { ...READY, STORAGE: 's3', S3_ENDPOINT: 'http://minio:9000' };
    expect(failing(s3)).toEqual([expect.stringContaining('S3_ENDPOINT')]);
    expect(failing({ ...s3, S3_PUBLIC_ENDPOINT: 'https://files.example.com' })).toEqual([]);
    expect(failing({ ...s3, S3_PUBLIC_ENDPOINT: 'http://files.example.com' })).toEqual([expect.stringContaining('S3_PUBLIC_ENDPOINT')]);
    // Transfers through the kernel never send the browser to the bucket.
    expect(failing({ ...s3, S3_PRESIGNED_URLS: 'false' })).toEqual([]);
  });

  it('refuses sample, short and malformed secrets', () => {
    expect(failing({ ...READY, POSTGRES_PASSWORD: 'change-me-postgres' })).toEqual([expect.stringContaining('POSTGRES_PASSWORD still has a sample value')]);
    expect(failing({ ...READY, AUTH_DB_PASSWORD: 'my-own-Change-Me-pass' })).toEqual([expect.stringContaining('AUTH_DB_PASSWORD still has a sample value')]);
    expect(failing({ ...READY, LUDY_APP_DB_PASSWORD: 'short' })).toEqual([expect.stringContaining('shorter than 16')]);
    expect(failing({ ...READY, AUTH_JWT_SECRET: 'x'.repeat(31) })).toEqual([expect.stringContaining('shorter than 32')]);
    expect(failing({ ...READY, EXPORT_ENCRYPTION_KEY: 'not-a-key' })).toEqual([expect.stringContaining('EXPORT_ENCRYPTION_KEY is not 32 bytes')]);
    expect(failing({ ...READY, INBOUND_DOMAIN: 'in.example.com' })).toEqual([expect.stringContaining('INBOUND_SECRET is unset')]);
    expect(failing({ ...READY, INBOUND_DOMAIN: 'in.example.com', INBOUND_SECRET: 'z'.repeat(40) })).toEqual([]);
    expect(failing({ ...READY, S3_SECRET_ACCESS_KEY: 'crove-split-minio-secret' })).toEqual([expect.stringContaining('S3_SECRET_ACCESS_KEY still has a sample value')]);
    expect(failing({ ...READY, SES_SECRET_ACCESS_KEY: 'change-me-ses-secret' })).toEqual([expect.stringContaining('SES_SECRET_ACCESS_KEY still has a sample value')]);
  });

  it('checks MAIL_PROVIDER=ses settings, SNS topic readiness, and bundled Auth SMTP (#4960)', () => {
    const sesBase: Env = {
      ...READY,
      MAIL_PROVIDER: 'ses',
      SES_REGION: 'ap-southeast-1',
      SES_ACCESS_KEY_ID: fake('ses-key'),
      SES_SECRET_ACCESS_KEY: fake('ses-secret', 32),
      SMTP_FROM: 'noreply@mail.example.com',
      SMTP_HOST: 'email-smtp.ap-southeast-1.amazonaws.com',
      SMTP_PORT: '587',
      SMTP_USER: fake('ses-smtp-user'),
      SMTP_PASS: fake('ses-smtp-pass', 32),
    };
    expect(failing(sesBase)).toEqual([]);
    expect(checkEnv(sesBase).find((r) => r.item === 'Outbound mail' && r.status === 'manual')?.message).toContain('SES_SNS_TOPIC_ARN is unset');

    const sesSnsNoConfigSet: Env = {
      ...sesBase,
      SES_SNS_TOPIC_ARN: 'arn:aws:sns:ap-southeast-1:123456789012:ludy-pilot-ses-events',
    };
    expect(failing(sesSnsNoConfigSet)).toEqual([]);
    expect(checkEnv(sesSnsNoConfigSet).find((r) => r.item === 'Outbound mail' && r.status === 'pass')?.message).toContain('SES_SNS_TOPIC_ARN configured');
    expect(checkEnv(sesSnsNoConfigSet).find((r) => r.item === 'Outbound mail' && r.status === 'manual')?.message).toContain('without SES_CONFIGURATION_SET');

    const sesWithSns: Env = {
      ...sesSnsNoConfigSet,
      SES_CONFIGURATION_SET: 'ludy-pilot',
    };
    expect(failing(sesWithSns)).toEqual([]);
    expect(checkEnv(sesWithSns).some((r) => r.item === 'Outbound mail' && r.status === 'manual')).toBe(false);
    expect(checkEnv(sesWithSns).find((r) => r.item === 'Outbound mail' && r.status === 'pass')?.message).toContain('with SNS delivery webhooks (configuration set ludy-pilot)');

    expect(failing({ ...READY, MAIL_PROVIDER: 'ses' })).toEqual([
      expect.stringContaining('SES_REGION'),
      expect.stringContaining('SES_ACCESS_KEY_ID'),
      expect.stringContaining('SES_SECRET_ACCESS_KEY'),
      expect.stringContaining('SMTP_FROM'),
    ]);
    expect(failing({ ...sesBase, SES_REGION: 'bad-region' })).toEqual([expect.stringContaining('SES_REGION is not a valid AWS region')]);
    expect(failing({ ...sesBase, SES_CONFIGURATION_SET: 'bad name!' })).toEqual([expect.stringContaining('SES_CONFIGURATION_SET is invalid')]);
    expect(failing({ ...sesBase, SES_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:topic' })).toEqual([expect.stringContaining('must match SES_REGION')]);
    expect(failing({ ...sesBase, SMTP_HOST: 'mailpit' })).toEqual([expect.stringContaining('bundled Supabase Auth still sends confirmation and recovery emails over SMTP')]);
    expect(failing({ ...sesBase, SMTP_USER: undefined })).toEqual([expect.stringContaining('SMTP_USER and SMTP_PASS')]);
    expect(failing({ ...sesBase, SMTP_PASS: undefined })).toEqual([expect.stringContaining('SMTP_USER and SMTP_PASS')]);
    expect(failing({ ...sesBase, SMTP_PORT: undefined })).toEqual([expect.stringContaining('SMTP_PORT must be explicitly set')]);
    expect(failing({ ...sesBase, SMTP_PORT: '1025' })).toEqual([expect.stringContaining('SMTP_PORT must be explicitly set')]);
    expect(failing({ ...sesBase, SMTP_PORT: '465' })).toEqual([]);
    expect(failing({ ...sesBase, SMTP_FROM: 'Ludy <noreply@ludy.local>' })).toEqual([
      expect.stringContaining('SMTP_FROM must be a bare email address'),
      expect.stringContaining('SMTP_FROM set to a sender address'),
    ]);
    expect(failing({ ...sesBase, SMTP_FROM: 'Ludy <noreply@mail.example.com>' })).toEqual([
      expect.stringContaining('SMTP_FROM must be a bare email address'),
    ]);
    // With a remote IdP (no bundled Supabase Auth), MAIL_PROVIDER=ses does not require SMTP_HOST or SES SMTP credentials/port.
    expect(
      failing({
        ...sesWithSns,
        SMTP_HOST: undefined,
        SMTP_PORT: undefined,
        SMTP_USER: undefined,
        SMTP_PASS: undefined,
        AUTH_DISABLE_SIGNUP: undefined,
        AUTH_UPSTREAM_URL: '',
        PUBLIC_AUTH_URL: 'https://idp.example.test/auth/v1',
        AUTH_ALLOWED_EMAILS: 'owner@example.test',
      }),
    ).toEqual([]);
    expect(failing({ ...READY, MAIL_PROVIDER: 'mailgun' })).toEqual([expect.stringContaining('MAIL_PROVIDER=mailgun is unknown')]);
  });

  it('checks MAIL_PROVIDER=postmark configuration, webhook auth, sample secrets, and bundled Auth SMTP (#11939)', () => {
    const postmarkBase: Env = {
      ...READY,
      MAIL_PROVIDER: 'postmark',
      POSTMARK_SERVER_TOKEN: fake('pm-token', 28),
      POSTMARK_MESSAGE_STREAM: 'outbound',
      POSTMARK_BROADCAST_MESSAGE_STREAM: 'broadcast',
      SMTP_HOST: 'smtp.postmarkapp.com',
      SMTP_PORT: '587',
      SMTP_USER: fake('pm-smtp-user', 24),
      SMTP_PASS: fake('pm-smtp-pass', 24),
      SMTP_FROM: 'noreply@mail.example.com',
    };
    expect(failing(postmarkBase)).toEqual([]);
    expect(checkEnv(postmarkBase).some((r) => r.item === 'Outbound mail' && r.status === 'manual')).toBe(true);
    expect(checkEnv(postmarkBase).find((r) => r.item === 'Outbound mail' && r.status === 'pass')?.message).toBe(
      'MAIL_PROVIDER=postmark (stream outbound)',
    );

    const postmarkWithSecret: Env = {
      ...postmarkBase,
      POSTMARK_WEBHOOK_SECRET: fake('pm-hook-secret', 28),
    };
    expect(failing(postmarkWithSecret)).toEqual([]);
    expect(checkEnv(postmarkWithSecret).some((r) => r.item === 'Outbound mail' && r.status === 'manual')).toBe(false);
    expect(checkEnv(postmarkWithSecret).find((r) => r.item === 'Outbound mail' && r.status === 'pass')?.message).toContain(
      'with authenticated webhooks',
    );
    expect(
      checkEnv({ ...postmarkWithSecret, POSTMARK_BROADCAST_MESSAGE_STREAM: undefined }).some(
        (r) => r.item === 'Outbound mail' && r.status === 'manual' && r.message.includes('POSTMARK_BROADCAST_MESSAGE_STREAM'),
      ),
    ).toBe(true);

    const postmarkWithBasic: Env = {
      ...postmarkBase,
      POSTMARK_WEBHOOK_BASIC_USER: 'ludy-hook',
      POSTMARK_WEBHOOK_BASIC_PASS: fake('pm-basic-pass', 28),
    };
    expect(failing(postmarkWithBasic)).toEqual([]);
    expect(checkEnv(postmarkWithBasic).some((r) => r.item === 'Outbound mail' && r.status === 'manual')).toBe(false);

    expect(failing({ ...READY, MAIL_PROVIDER: 'postmark' })).toEqual([
      expect.stringContaining('POSTMARK_SERVER_TOKEN'),
      expect.stringContaining('SMTP_FROM'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_MESSAGE_STREAM: 'bad stream!' })).toEqual([
      expect.stringContaining('POSTMARK_MESSAGE_STREAM is invalid'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_BROADCAST_MESSAGE_STREAM: 'bad stream!' })).toEqual([
      expect.stringContaining('POSTMARK_BROADCAST_MESSAGE_STREAM is invalid'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_WEBHOOK_SECRET: 'short' })).toEqual([
      expect.stringContaining('POSTMARK_WEBHOOK_SECRET must be 16 to 256'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_WEBHOOK_BASIC_USER: 'only-user' })).toEqual([
      expect.stringContaining('set both POSTMARK_WEBHOOK_BASIC_USER and POSTMARK_WEBHOOK_BASIC_PASS'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_SERVER_TOKEN: 'change-me-token' })).toEqual([
      expect.stringContaining('POSTMARK_SERVER_TOKEN still has a sample value'),
    ]);
    expect(failing({ ...postmarkBase, POSTMARK_WEBHOOK_SECRET: 'change-me-secret-1234' })).toEqual([
      expect.stringContaining('POSTMARK_WEBHOOK_SECRET still has a sample value'),
    ]);
    expect(failing({ ...postmarkBase, SMTP_HOST: 'mailpit' })).toEqual([
      expect.stringContaining('smtp.postmarkapp.com'),
    ]);
    expect(failing({ ...postmarkBase, SMTP_USER: undefined })).toEqual([
      expect.stringContaining('SMTP_USER and SMTP_PASS'),
    ]);
    expect(failing({ ...postmarkBase, SMTP_PORT: '1025' })).toEqual([
      expect.stringContaining('valid Postmark SMTP port'),
    ]);
    expect(failing({ ...postmarkBase, SMTP_PORT: '2525' })).toEqual([]);

    // With a remote IdP (no bundled Supabase Auth), MAIL_PROVIDER=postmark does not require SMTP_HOST or SMTP credentials/port.
    expect(
      failing({
        ...postmarkWithSecret,
        SMTP_HOST: undefined,
        SMTP_PORT: undefined,
        SMTP_USER: undefined,
        SMTP_PASS: undefined,
        AUTH_DISABLE_SIGNUP: undefined,
        AUTH_UPSTREAM_URL: '',
        PUBLIC_AUTH_URL: 'https://idp.example.test/auth/v1',
        AUTH_ALLOWED_EMAILS: 'owner@example.test',
      }),
    ).toEqual([]);
  });

  it('requires email confirmation with a real SMTP server and MFA step-up', () => {
    expect(failing({ ...READY, AUTH_AUTOCONFIRM: 'true' })).toEqual([expect.stringContaining('AUTH_AUTOCONFIRM=true')]);
    expect(failing({ ...READY, AUTH_AUTOCONFIRM: undefined })).toEqual([expect.stringContaining('AUTH_AUTOCONFIRM is unset')]);
    expect(failing({ ...READY, SMTP_HOST: 'smtp.example.com' })).toEqual([expect.stringContaining('SMTP_HOST is smtp.example.com')]);
    expect(failing({ ...READY, SMTP_HOST: 'mailpit' })).toEqual([expect.stringContaining('SMTP_HOST is mailpit')]);
    expect(failing({ ...READY, SMTP_HOST: '127.0.0.1' })).toEqual([expect.stringContaining('SMTP_HOST is 127.0.0.1')]);
    expect(failing({ ...READY, AUTH_STEP_UP: 'off' })).toEqual([expect.stringContaining('AUTH_STEP_UP=off')]);
    // Unset is the kernel's and docker compose's default, required.
    expect(failing({ ...READY, AUTH_STEP_UP: undefined })).toEqual([]);
  });

  it('refuses ADS_LIVE_LAUNCH=true: the worker creating campaign objects at Meta is for the owner\'s own live check, not for a deployment others reach (#2296)', () => {
    expect(failing({ ...READY, ADS_LIVE_LAUNCH: 'true' })).toEqual([expect.stringContaining('ADS_LIVE_LAUNCH=true')]);
    // Off, or unset (the default), passes.
    expect(failing({ ...READY, ADS_LIVE_LAUNCH: 'false' })).toEqual([]);
    expect(failing({ ...READY, ADS_LIVE_LAUNCH: undefined })).toEqual([]);
  });

  it('requires sign-up to be closed', () => {
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: 'false' })).toEqual([expect.stringContaining('AUTH_DISABLE_SIGNUP is false')]);
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: undefined })).toEqual([expect.stringContaining('AUTH_DISABLE_SIGNUP is unset')]);
  });

  it('accepts sign-up limited by the invite-only or allowlist policy instead (#350)', () => {
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: 'false', AUTH_SIGNUP_POLICY: 'invite_only' })).toEqual([]);
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: 'false', AUTH_SIGNUP_POLICY: 'allowlist', AUTH_SIGNUP_ALLOWED_DOMAINS: 'partner.vn' })).toEqual([]);
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: 'false', AUTH_SIGNUP_POLICY: 'allowlist' })).toEqual([expect.stringContaining('without AUTH_SIGNUP_ALLOWED_DOMAINS')]);
    expect(failing({ ...READY, AUTH_DISABLE_SIGNUP: 'false', AUTH_SIGNUP_POLICY: 'open' })).toEqual([expect.stringContaining('AUTH_SIGNUP_POLICY is open')]);
  });

  it('knows every secret value this repository ships in .env.example and the compose files', () => {
    const secrets = new Set<string>([
      ...REQUIRED_SECRETS,
      'CROVE_APP_DB_PASSWORD',
      'CROVE_WORKER_DB_PASSWORD',
      'CROVE_PROBER_DB_PASSWORD',
      'CROVE_REPORTER_DB_PASSWORD',
      'EMAIL_UNSUBSCRIBE_KEY',
      'INBOUND_SECRET',
      'S3_SECRET_ACCESS_KEY',
    ]);
    const shipped: string[] = [];
    for (const line of readFileSync(`${ROOT}.env.example`, 'utf8').split('\n')) {
      const match = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
      if (match && secrets.has(match[1]!)) shipped.push(match[2]!);
    }
    for (const file of ['docker-compose.yml', 'docker-compose.split.yml']) {
      const text = readFileSync(`${ROOT}${file}`, 'utf8');
      for (const match of text.matchAll(/\$\{([A-Z0-9_]+):-(?:\$\{([A-Z0-9_]+):-([^{}]+)\}|([^{}]+))\}/g)) {
        if (secrets.has(match[1]!) || (match[2] && secrets.has(match[2]))) shipped.push((match[3] ?? match[4])!);
      }
      for (const match of text.matchAll(/^\s+([A-Z0-9_]+): ([^${\s][^\s]*)$/gm)) if (secrets.has(match[1]!)) shipped.push(match[2]!.replace(/^'|'$/g, ''));
    }
    expect(shipped.length).toBeGreaterThan(10);
    for (const value of shipped) expect(KNOWN_DEFAULTS.has(value), value).toBe(true);
  });
});

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(routes: Record<string, Route>): Fetch {
  return async (input, init) => {
    const route = routes[input];
    if (!route) throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    return route(input, init);
  };
}

const json = (body: unknown, status = 200) => () => Response.json(body, { status });
// What the sign-up probe meets: Crove's policy refusal, Supabase Auth with sign-up closed, or Supabase Auth refusing
// the password-less body (sign-up open).
const SIGNUP = 'https://crove.example.com/auth/v1/signup';
const refusedByPolicy = json({ code: 403, error_code: 'signup_not_allowed', msg: 'Email này chưa được phép đăng ký tài khoản' }, 403);
const signupDisabled = json({ code: 422, error_code: 'signup_disabled', msg: 'Signups not allowed for this instance' }, 422);
const reachedAuth = json({ code: 400, error_code: 'validation_failed', msg: 'Signup requires a valid password' }, 400);
const healthy = {
  'https://crove.example.com/healthz': json({ ok: true }),
  'https://crove.example.com/api/config': json({ authUrl: 'https://crove.example.com/auth/v1', authAnonKey: null }),
  'https://crove.example.com/auth/v1/settings': json({ disable_signup: true, mailer_autoconfirm: false }),
  [SIGNUP]: signupDisabled,
};

describe('pilot-check probe', () => {
  it('passes a deployment with valid TLS, closed plain http and closed sign-up', async () => {
    const results = await probeDeployment('https://crove.example.com', fakeFetch(healthy));
    expect(failures(results)).toEqual([]);
    expect(results.map((r) => r.item)).toEqual(['TLS', 'TLS', 'Sign-up limited', 'Email confirmation and MFA step-up']);
    expect(results.find((r) => r.item === 'Sign-up limited')?.message).toBe('the running Supabase Auth refuses new sign-ups (422 signup_disabled)');
  });

  it('accepts a plain-http redirect to https on the same host and refuses plain-http service', async () => {
    const redirectTo = (location: string) => ({ ...healthy, 'http://crove.example.com/healthz': () => new Response(null, { status: 301, headers: { location } }) });
    expect(failures(await probeDeployment('https://crove.example.com', fakeFetch(redirectTo('https://crove.example.com/healthz'))))).toEqual([]);
    for (const location of ['https://elsewhere.example.net/', 'http://crove.example.com/', 'not a url']) {
      expect(failures(await probeDeployment('https://crove.example.com', fakeFetch(redirectTo(location)))).map((r) => r.message), location).toEqual([
        expect.stringContaining('over plain http'),
      ]);
    }
    const served = { ...healthy, 'http://crove.example.com/healthz': json({ ok: true }) };
    expect(failures(await probeDeployment('https://crove.example.com', fakeFetch(served))).map((r) => r.message)).toEqual([expect.stringContaining('over plain http')]);
  });

  it('passes closed plain http only on a refused connection, not on a timeout', async () => {
    const timeout: Fetch = async (input, init) => {
      if (input.startsWith('http:')) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return fakeFetch(healthy)(input, init);
    };
    expect(failures(await probeDeployment('https://crove.example.com', timeout)).map((r) => r.message)).toEqual([expect.stringContaining('could not tell whether http://crove.example.com')]);
  });

  it('probes port 80 for plain http whatever port the https URL uses', async () => {
    const seen: string[] = [];
    const record: Fetch = async (input, init) => {
      seen.push(input);
      return fakeFetch({ 'https://crove.example.com:8443/healthz': json({ ok: true }) })(input, init);
    };
    await probeDeployment('https://crove.example.com:8443', record);
    expect(seen).toContain('http://crove.example.com/healthz');
  });

  it('reports a certificate error and an http origin', async () => {
    const badCert: Fetch = async (input, init) => {
      if (input.endsWith('/healthz') && input.startsWith('https:')) throw new TypeError('fetch failed', { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) });
      return fakeFetch(healthy)(input, init);
    };
    expect(failures(await probeDeployment('https://crove.example.com', badCert)).map((r) => r.message)).toEqual([expect.stringContaining('CERT_HAS_EXPIRED')]);
    expect(failures(await probeDeployment('http://crove.example.com', fakeFetch({}))).map((r) => r.message)).toEqual([
      'http://crove.example.com is not https',
      expect.stringContaining('could not read the Supabase Auth settings'),
      expect.stringContaining('could not read the Supabase Auth settings'),
    ]);
  });

  it('reads what the running Supabase Auth does', async () => {
    const open = { ...healthy, 'https://crove.example.com/auth/v1/settings': json({ disable_signup: false, mailer_autoconfirm: true }), [SIGNUP]: reachedAuth };
    expect(failures(await probeDeployment('https://crove.example.com', fakeFetch(open))).map((r) => r.item)).toEqual(['Sign-up limited', 'Email confirmation and MFA step-up']);
    // Supabase Auth open behind a restricting kernel (#350) passes when the kernel really refuses the probe.
    const settingsOpen = { ...healthy, 'https://crove.example.com/auth/v1/settings': json({ disable_signup: false, mailer_autoconfirm: false }), [SIGNUP]: reachedAuth };
    expect(failures(await probeDeployment('https://crove.example.com', fakeFetch(settingsOpen))).map((r) => r.item)).toEqual(['Sign-up limited']);
    for (const signupPolicy of ['invite_only', 'allowlist']) {
      const restricted = { ...settingsOpen, 'https://crove.example.com/api/config': json({ authUrl: 'https://crove.example.com/auth/v1', authAnonKey: null, signupPolicy }), [SIGNUP]: refusedByPolicy };
      const results = await probeDeployment('https://crove.example.com', fakeFetch(restricted));
      expect(failures(results)).toEqual([]);
      expect(results.find((r) => r.item === 'Sign-up limited')?.message).toContain(`403 signup_not_allowed, policy ${signupPolicy}`);
    }
    // Every fetch refuses redirects, except the ones that inspect them.
    const modes: (RequestRedirect | undefined)[] = [];
    const record: Fetch = async (input, init) => {
      modes.push(init?.redirect);
      return fakeFetch(healthy)(input, init);
    };
    await probeDeployment('https://crove.example.com', record);
    expect(modes).toEqual(['manual', 'manual', 'error', 'error', 'error']);
  });

  it('trusts a live sign-up probe over the policy the instance reports (#564)', async () => {
    const reported = (signupPolicy: string, signup: Route) => ({
      ...healthy,
      'https://crove.example.com/api/config': json({ authUrl: 'https://crove.example.com/auth/v1', authAnonKey: null, signupPolicy }),
      'https://crove.example.com/auth/v1/settings': json({ disable_signup: false, mailer_autoconfirm: false }),
      [SIGNUP]: signup,
    });
    const signupResult = async (routes: Record<string, Route>) => (await probeDeployment('https://crove.example.com', fakeFetch(routes))).find((r) => r.item === 'Sign-up limited')!;

    // The instance says invite_only, but a sign-up reaches Supabase Auth: not limited.
    const lying = await signupResult(reported('invite_only', reachedAuth));
    expect(lying.status).toBe('fail');
    expect(lying.message).toContain('reached Supabase Auth (400 validation_failed, although /api/config reports the policy invite_only)');
    // Sign-up closed in Supabase Auth passes whatever the policy says.
    expect((await signupResult(reported('open', signupDisabled))).status).toBe('pass');
    // An accepted sign-up fails and names the address to delete.
    const accepted = await signupResult(reported('open', json({ id: 'x' })));
    expect(accepted.status).toBe('fail');
    expect(accepted.message).toMatch(/accepted a sign-up for pilot-check-[0-9a-f]{16}@pilot-check\.invalid/);
    // Answers that prove nothing either way fail as inconclusive, never pass.
    const unknown: Route[] = [
      json({ code: 429, error_code: 'over_email_send_rate_limit' }, 429),
      json({ code: 'AUTH_UNAVAILABLE' }, 503),
      json({ code: 403, error_code: 'something_else' }, 403),
      () => new Response('<html>blocked</html>', { status: 403 }),
      () => new Response('not found', { status: 404 }),
      // A 400 or 422 without Supabase Auth's error code may be a proxy or firewall in front, not Supabase Auth.
      () => new Response('<html>Bad Request</html>', { status: 400 }),
      json({ message: 'unprocessable' }, 422),
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
    ];
    for (const signup of unknown) {
      const result = await signupResult(reported('invite_only', signup));
      expect(result.status).toBe('fail');
      expect(result.message).toMatch(/^could not tell whether sign-up is limited/);
    }
    expect((await signupResult(reported('invite_only', () => new Response('<html>Bad Request</html>', { status: 400 })))).message).toContain(
      "got 400 without Supabase Auth's error code",
    );
  });

  it('probes with a fresh random address at a reserved domain and no password', async () => {
    const bodies: { email?: unknown }[] = [];
    const record: Fetch = async (input, init) => {
      if (input === SIGNUP) {
        expect(init?.method).toBe('POST');
        expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
        bodies.push(JSON.parse(String(init?.body)) as { email?: unknown });
      }
      return fakeFetch(healthy)(input, init);
    };
    await probeDeployment('https://crove.example.com', record);
    await probeDeployment('https://crove.example.com', record);
    expect(bodies.map((b) => Object.keys(b))).toEqual([['email'], ['email']]);
    const [first, second] = bodies.map((b) => b.email);
    expect(first).toMatch(/^pilot-check-[0-9a-f]{16}@pilot-check\.invalid$/);
    expect(first).not.toBe(second);
  });

  it('never fetches an Auth URL the instance names on another origin', async () => {
    for (const authUrl of ['https://auth.example.net/auth/v1', 'http://crove.example.com/auth/v1', 'http://169.254.169.254/latest', 'http://localhost:8080/auth/v1', 'nope']) {
      const seen: string[] = [];
      const record: Fetch = async (input, init) => {
        seen.push(input);
        return fakeFetch({ ...healthy, 'https://crove.example.com/api/config': json({ authUrl }) })(input, init);
      };
      const failed = failures(await probeDeployment('https://crove.example.com', record));
      expect(failed.map((r) => r.item), authUrl).toEqual(['Sign-up limited', 'Email confirmation and MFA step-up']);
      expect(seen.filter((u) => u.endsWith('/settings')), authUrl).toEqual([]);
    }
  });
});

describe('pilot-check CORS probe (#2261)', () => {
  const API = 'https://api.example.com';
  const APP = 'https://app.example.com';
  // A fetch that answers a preflight the way an API with CORS_ALLOWED_ORIGINS=APP does, or a broken variant of it.
  const preflight = (allow: (origin: string) => string | null, status = 204, headers = 'authorization, content-type, x-ludy-org'): Fetch => async (_input, init) => {
    const origin = new Headers(init?.headers).get('origin') ?? '';
    const given = allow(origin);
    return new Response(null, { status, headers: given === null ? {} : { 'access-control-allow-origin': given, 'access-control-allow-headers': headers } });
  };

  it('passes when the app origin is answered and any other is not', async () => {
    expect(await probeCors(API, APP, preflight((o) => (o === APP ? APP : null)))).toMatchObject({ status: 'pass' });
  });

  it('fails when the app origin gets nothing, a wildcard, or another origin', async () => {
    for (const given of [null, '*', 'https://other.example.com']) {
      expect(await probeCors(API, APP, preflight(() => given)), String(given)).toMatchObject({ status: 'fail' });
    }
  });

  it('fails when the preflight is not 2xx, or does not allow the headers the app sends', async () => {
    const only = (o: string) => (o === APP ? APP : null);
    expect(await probeCors(API, APP, preflight(only, 403))).toMatchObject({ status: 'fail', message: expect.stringMatching(/answered 403/) });
    expect(await probeCors(API, APP, preflight(only, 204, 'content-type'))).toMatchObject({ status: 'fail', message: expect.stringMatching(/does not allow the header\(s\) authorization, x-ludy-org/) });
    expect(await probeCors(API, APP, preflight(only, 204, 'Authorization,Content-Type,X-Ludy-Org'))).toMatchObject({ status: 'pass' });
  });

  it('fails when an origin off the list is answered too', async () => {
    const result = await probeCors(API, APP, preflight((o) => o));
    expect(result).toMatchObject({ status: 'fail' });
    expect(result.message).toMatch(/origin off the list/);
  });

  it('fails when the API cannot be reached', async () => {
    expect(await probeCors(API, APP, fakeFetch({}))).toMatchObject({ status: 'fail', message: expect.stringMatching(/CORS probe/) });
  });

  it('runs with --url on the API when APP_URL names another origin, and not on a same-origin deployment', async () => {
    const lines: string[] = [];
    const routes: Record<string, Route> = { [`${API}/api/rpc`]: (_input, init) => preflight((o) => (o === APP ? APP : null))(_input, init) };
    await runPilotCheck(['--url', API], { ...READY, PUBLIC_URL: API, APP_URL: APP, CORS_ALLOWED_ORIGINS: APP }, fakeFetch(routes), (line) => lines.push(line));
    expect(lines.join('\n')).toContain(`${API} answers CORS for ${APP} only`);
    const same: string[] = [];
    await runPilotCheck(['--url', 'https://crove.example.com'], READY, fakeFetch({}), (line) => same.push(line));
    expect(same.join('\n')).not.toContain('CORS');
  });
});

describe('pilot-check command', () => {
  it('parses --url to an origin and refuses anything else', () => {
    expect(parsePilotArgs([])).toEqual({ url: null });
    expect(parsePilotArgs(['--', '--url', 'https://crove.example.com/inbox'])).toEqual({ url: 'https://crove.example.com' });
    for (const argv of [['--url'], ['--url', 'nope'], ['--url', 'ftp://x.example.com'], ['--env']]) expect(() => parsePilotArgs(argv), argv.join(' ')).toThrow();
  });

  it('exits 0 when ready, 1 on a failed check, 2 on bad arguments', async () => {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    expect(await runPilotCheck([], READY, fakeFetch({}), print)).toBe(PILOT_EXIT.ok);
    expect(lines.join('\n')).toContain('Automatic checks passed. Confirm the 9 manual item(s)');
    expect(await runPilotCheck(['--url', 'https://crove.example.com'], READY, fakeFetch(healthy), print)).toBe(PILOT_EXIT.ok);
    lines.length = 0;
    expect(await runPilotCheck([], { ...READY, AUTH_DISABLE_SIGNUP: 'false' }, fakeFetch({}), print)).toBe(PILOT_EXIT.failed);
    expect(lines.join('\n')).toMatch(/^FAIL +Sign-up limited/m);
    expect(lines.join('\n')).toContain('NOT READY: 1 check(s) failed');
    expect(await runPilotCheck(['--bogus'], READY, fakeFetch({}), print)).toBe(PILOT_EXIT.error);
  });
});

// #1995: the RLS matrix item reads the CI of the build the deployment runs, from GitHub, instead of asking the person.
describe('pilot-check CI of the deployed build (#1995)', () => {
  const SHA = 'a'.repeat(40);
  const VERSION = 'https://crove.example.com/version';
  const CHECKS = `https://api.github.com/repos/DOS/Ludy/commits/${SHA}/check-runs?per_page=100`;
  const run = (name: string, conclusion: string | null = 'success', status = 'completed') => ({ name, status, conclusion });
  const green = [run('Lint, typecheck, test'), run('Database tests (shard 1 of 2)'), run('Database tests (shard 2 of 2)'), run('Database tests (heavy files)'), run('Secret scan')];
  const routes = (checkRuns: unknown[], build: unknown = SHA) => ({ [VERSION]: json({ build, migrationsMissing: [] }), [CHECKS]: json({ total_count: checkRuns.length, check_runs: checkRuns }) });

  it('passes when the gate and every database-test check finished green on that commit', async () => {
    expect(await probeBuildChecks('https://crove.example.com', {}, fakeFetch(routes(green)))).toEqual({
      item: 'RLS matrix',
      status: 'pass',
      message: `CI passed on the deployed build DOS/Ludy@${SHA.slice(0, 12)}: Database tests (heavy files), Database tests (shard 1 of 2), Database tests (shard 2 of 2), Lint, typecheck, test`,
    });
  });

  it('fails naming the checks that did not pass', async () => {
    const red = [...green.slice(0, 1), run('Database tests (shard 1 of 2)', 'failure'), ...green.slice(2)];
    const result = await probeBuildChecks('https://crove.example.com', {}, fakeFetch(routes(red)));
    expect(result.status).toBe('fail');
    expect(result.message).toContain('Database tests (shard 1 of 2) (failure)');
  });

  it('leaves it to the person when it cannot tell', async () => {
    const status = async (r: Record<string, Route>, env: Env = {}) => (await probeBuildChecks('https://crove.example.com', env, fakeFetch(r))).status;
    // Still running, never run, no commit as the build, GitHub refusing, nothing answering.
    expect(await status(routes([...green.slice(1), run('Lint, typecheck, test', null, 'in_progress')]))).toBe('manual');
    expect(await status(routes([run('Secret scan')]))).toBe('manual');
    expect(await status(routes(green, 'dev'))).toBe('manual');
    expect(await status({ [VERSION]: json({ build: SHA }), [CHECKS]: json({ message: 'Not Found' }, 404) })).toBe('manual');
    expect(await status({})).toBe('manual');
    // A source repository that is not owner/name is the operator's mistake.
    for (const repo of ['not a repo', '../x', 'acme/..', 'acme/.']) expect(await status(routes(green), { LUDY_SOURCE_REPO: repo }), repo).toBe('fail');
    // More checks than one page: it cannot tell.
    expect(await status({ [VERSION]: json({ build: SHA }), [CHECKS]: json({ total_count: 140, check_runs: green }) })).toBe('manual');
  });

  it('prints nothing the instance answers but a commit id, and names the rate limit', async () => {
    const result = await probeBuildChecks('https://crove.example.com', {}, fakeFetch(routes(green, '\u001b[32mPASS fake\nline')));
    expect(result.status).toBe('manual');
    expect(result.message).not.toContain('fake');
    // The database down: /version answers 503 but still names the build.
    expect((await probeBuildChecks('https://crove.example.com', {}, fakeFetch({ ...routes(green), [VERSION]: json({ build: SHA, migrationsMissing: null }, 503) }))).status).toBe('pass');
    const limited: Fetch = async (input) => (input === VERSION ? Response.json({ build: SHA }) : new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    expect((await probeBuildChecks('https://crove.example.com', {}, limited)).message).toContain('export GITHUB_TOKEN');
  });

  it('fails a check that was cancelled or skipped, as it is not a pass', async () => {
    for (const conclusion of ['cancelled', 'skipped', 'neutral', 'timed_out']) {
      const result = await probeBuildChecks('https://crove.example.com', {}, fakeFetch(routes([...green.slice(0, 1), run('Database tests (shard 1 of 2)', conclusion), ...green.slice(2)])));
      expect(result.status, conclusion).toBe('fail');
    }
  });

  it('asks the fork LUDY_SOURCE_REPO names, with GITHUB_TOKEN when it is set', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fork = `https://api.github.com/repos/acme/ludy/commits/${SHA}/check-runs?per_page=100`;
    const fetchFn: Fetch = async (input, init) => {
      seen.push({ url: input, auth: new Headers(init?.headers).get('authorization') });
      return input === VERSION ? Response.json({ build: SHA }) : Response.json({ check_runs: green });
    };
    expect((await probeBuildChecks('https://crove.example.com', { LUDY_SOURCE_REPO: 'acme/ludy', GITHUB_TOKEN: 'ghp_test' }, fetchFn)).status).toBe('pass');
    // The token goes to GitHub only, never to the instance.
    expect(seen).toEqual([
      { url: VERSION, auth: null },
      { url: fork, auth: 'Bearer ghp_test' },
    ]);
  });

  it('replaces the manual RLS matrix line of the run with --url', async () => {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    expect(await runPilotCheck(['--url', 'https://crove.example.com'], READY, fakeFetch({ ...healthy, ...routes(green) }), print)).toBe(PILOT_EXIT.ok);
    const out = lines.join('\n');
    expect(out).toMatch(/^PASS +RLS matrix +CI passed on the deployed build/m);
    expect(out).not.toMatch(/^MANUAL +RLS matrix/m);
  });
});

// #1996: the evidence holds item asks the files bucket for its Object Lock, the way the worker does, when holds are on.
describe('pilot-check evidence holds (#1996)', () => {
  const S3: Env = { STORAGE: 's3', S3_BUCKET: 'crove-files', S3_ENDPOINT: 'https://s3.example.com', S3_ACCESS_KEY_ID: 'key', S3_SECRET_ACCESS_KEY: fake('s3-secret') };

  it('passes a bucket with Object Lock and fails one without', async () => {
    expect(await probeEvidenceHolds(S3, async () => true)).toMatchObject({ item: 'Evidence holds', status: 'pass' });
    const without = await probeEvidenceHolds(S3, async () => false);
    expect(without).toMatchObject({ item: 'Evidence holds', status: 'fail' });
    expect(without?.message).toContain('crove-files has no Object Lock');
  });

  it('leaves it to the person when the bucket does not answer, naming the permission and never the error text', async () => {
    const denied = Object.assign(new Error('Access Denied for key AKIA... on crove-files'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    const result = await probeEvidenceHolds(S3, async () => {
      throw denied;
    });
    expect(result).toMatchObject({ item: 'Evidence holds', status: 'manual' });
    expect(result?.message).toContain('AccessDenied (403)');
    expect(result?.message).toContain('s3:GetBucketObjectLockConfiguration');
    expect(result?.message).not.toContain('AKIA');
  });

  it('asks nothing when holds are off or files are on local disk', async () => {
    const asked = vi.fn(async () => true);
    expect(await probeEvidenceHolds({ ...S3, EVIDENCE_LOCK_DAYS: '0' }, asked)).toBeNull();
    expect(await probeEvidenceHolds({ ...S3, STORAGE: 'local' }, asked)).toBeNull();
    expect(await probeEvidenceHolds({}, asked)).toBeNull();
    expect(await probeEvidenceHolds({ ...S3, S3_BUCKET: '' }, asked)).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });

  it('names the network code of an unreachable bucket, and the permission only when the call is refused', async () => {
    const unreachable = Object.assign(new Error('getaddrinfo ENOTFOUND minio'), { cause: { code: 'ENOTFOUND' } });
    const result = await probeEvidenceHolds(S3, async () => {
      throw unreachable;
    });
    expect(result).toMatchObject({ status: 'manual' });
    expect(result?.message).toContain('(Error (ENOTFOUND))');
    expect(result?.message).not.toContain('s3:GetBucketObjectLockConfiguration');
  });

  it('gives up on a bucket that does not answer within the probe timeout', async () => {
    vi.useFakeTimers();
    try {
      const pending = probeEvidenceHolds(S3, () => new Promise<boolean>(() => {}));
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(result).toMatchObject({ status: 'manual' });
      expect(result?.message).toContain('(Timeout)');
    } finally {
      vi.useRealTimers();
    }
  });

  // A fake S3 client: answers GetObjectLockConfiguration as told and records every command it is sent.
  const fakeS3 = (answer: () => unknown) => {
    const sent: Array<{ name: string; input: unknown }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: unknown }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return answer();
      },
    } as unknown as S3Sender;
    return { client, sent };
  };
  const s3Error = (name: string, status: number) => Object.assign(new Error(`${name} for key AKIA-not-printed`), { name, $metadata: { httpStatusCode: status } });
  const run = async (client: S3Sender) => {
    const lines: string[] = [];
    await runPilotCheck([], { ...READY, ...S3 }, fakeFetch({}), (line) => lines.push(line), objectLockProbe(client));
    return lines.join('\n');
  };

  it('replaces the manual line of the run with what the bucket answers, writing nothing to it', async () => {
    const on = fakeS3(() => ({ ObjectLockConfiguration: { ObjectLockEnabled: 'Enabled' } }));
    const passed = await run(on.client);
    expect(passed).toMatch(/^PASS +Evidence holds +the files bucket crove-files has Object Lock enabled/m);
    expect(passed).not.toMatch(/^MANUAL +Evidence holds/m);
    // One read of the bucket's configuration, nothing else: no object is written, held or deleted.
    expect(on.sent).toEqual([{ name: 'GetObjectLockConfigurationCommand', input: { Bucket: 'crove-files' } }]);

    const off = fakeS3(() => {
      throw s3Error('ObjectLockConfigurationNotFoundError', 404);
    });
    expect(await run(off.client)).toMatch(/^FAIL +Evidence holds +the files bucket crove-files has no Object Lock/m);
    expect(await run(fakeS3(() => ({ ObjectLockConfiguration: {} })).client)).toMatch(/^FAIL +Evidence holds/m);

    const denied = await run(fakeS3(() => {
      throw s3Error('AccessDenied', 403);
    }).client);
    expect(denied).toMatch(/^MANUAL +Evidence holds +could not read the Object Lock of the files bucket crove-files \(AccessDenied \(403\); the keys need s3:GetBucketObjectLockConfiguration on it\)/m);
    expect(denied).not.toContain('AKIA');
    // A missing bucket is no answer either, not "no Object Lock".
    expect(await run(fakeS3(() => {
      throw s3Error('NoSuchBucket', 404);
    }).client)).toMatch(/^MANUAL +Evidence holds .*NoSuchBucket \(404\)/m);
  });
});

describe('retired CROVE_* fallback env vars are ignored (#3972)', () => {
  it('fails when only retired CROVE_* DB passwords are set and ignores conflicting CROVE_* overrides', () => {
    const legacyOnlyEnv: Env = {
      ...READY,
      CROVE_APP_DB_PASSWORD: fake('app'),
      LUDY_APP_DB_PASSWORD: undefined,
      LUDY_ROLES: undefined,
      LUDY_MODULES: 'finance',
      CROVE_MODULES: 'crm',
    };
    const msgs = failing(legacyOnlyEnv);
    expect(msgs).toContainEqual(expect.stringMatching(/^Secrets: LUDY_APP_DB_PASSWORD is unset/));
    expect(msgs.some((m) => m.startsWith('Modules:'))).toBe(false);
    for (const msg of msgs) expect(msg).not.toContain(String(READY.LUDY_APP_DB_PASSWORD));
  });

  it('ignores CROVE_SOURCE_REPO in probeBuildChecks when LUDY_SOURCE_REPO is unset', async () => {
    const result = await probeBuildChecks('https://ludy.example.com', { CROVE_SOURCE_REPO: 'other/repo' }, fakeFetch({}));
    expect(result).toMatchObject({ item: 'RLS matrix', status: 'manual' });
  });
});

describe('Meta app secret *_PREVIOUS checks (#2776)', () => {
  const META_PREVIOUS = [
    'CHANNEL_META_APP_SECRET_PREVIOUS',
    'CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS',
    'CHANNEL_THREADS_APP_SECRET_PREVIOUS',
    'CHANNEL_META_ADS_APP_SECRET_PREVIOUS',
    'CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS',
  ] as const;

  it('refuses sample values, emits manual rotation reminders without printing secrets, and wires compose/.env.example', () => {
    for (const name of META_PREVIOUS) {
      expect(failing({ ...READY, [name]: 'change-me' })).toContain(`Secrets: ${name} still has a sample value`);
      const prevSecret = fake(`old-${name}`, 32);
      const results = checkEnv({ ...READY, [name]: prevSecret });
      const reminder = results.find((r) => r.item === 'Meta app secret rotation' && r.status === 'manual');
      expect(reminder?.message, name).toContain(name);
      for (const r of results) expect(r.message).not.toContain(prevSecret);
    }

    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    for (const name of META_PREVIOUS) {
      expect(compose, name).toContain(`${name}: \${${name}:-}`);
      expect(example, name).toMatch(new RegExp(`^${name}=$`, 'm'));
    }
  });
});

// The integrations the owner's registrations switch on (#2522, #5491, #5492): the addresses to register, the silent traps, the test-only flags.
describe('pilot-check integrations (#2522)', () => {
  // Every secret value ends in TAIL, so a test can also tell that not even the last characters of a secret reach a message.
  const TAIL = 'Zq9X';
  const PARTNER: Env = {
    MARKETPLACE_PROVIDERS: 'lazada,tiktok_shop,shopee',
    MARKETPLACE_LAZADA_APP_KEY: 'lazada-app-key-id',
    MARKETPLACE_LAZADA_APP_SECRET: `${fake('lazada-app-secret', 32)}${TAIL}`,
    MARKETPLACE_TIKTOK_APP_KEY: 'tiktok-app-key-id',
    MARKETPLACE_TIKTOK_APP_SECRET: `${fake('tiktok-app-secret', 32)}${TAIL}`,
    MARKETPLACE_TIKTOK_SERVICE_ID: 'tiktok-service-id',
    MARKETPLACE_SHOPEE_PARTNER_ID: '1234567',
    MARKETPLACE_SHOPEE_PARTNER_KEY: `${fake('shopee-partner-key', 32)}${TAIL}`,
  };
  const CREDENTIAL_KEY = Buffer.alloc(32, 5).toString('base64');
  const integrations = (env: Env) => checkEnv(env).filter((r) => /^(Marketplace|Bank feed)/.test(r.item));
  const of = (env: Env, item: string) => integrations(env).filter((r) => r.item === item);
  const messageOf = (env: Env, item: string) => of(env, item).map((r) => r.message).join('\n');

  it('adds nothing to a deployment that names no marketplace and no bank feed, and breaks no other check', () => {
    expect(integrations(READY)).toEqual([]);
    expect(failing(READY)).toEqual([]);
    expect(failing({ ...READY, ...PARTNER })).toEqual([]);
  });

  it('lists the redirect and push addresses to register for each adapter on the same origin; Shopee gets the domain', () => {
    const env = { ...READY, ...PARTNER };
    const lazada = of(env, 'Marketplace partner app (lazada)');
    expect(lazada).toEqual([expect.objectContaining({ status: 'manual' })]);
    // Unset MARKETPLACE_APP_PUSH means lazada only: its push address is listed, the others say push is off.
    expect(lazada[0]?.message).toContain('https://crove.example.com/marketplace/oauth/lazada/callback');
    expect(lazada[0]?.message).toContain('https://crove.example.com/api/marketplace/lazada/webhook');
    expect(messageOf(env, 'Marketplace partner app (tiktok_shop)')).toContain('https://crove.example.com/marketplace/oauth/tiktok_shop/callback');
    expect(messageOf(env, 'Marketplace partner app (tiktok_shop)')).toContain('push is off');
    expect(messageOf(env, 'Marketplace partner app (shopee)')).toContain('the domain crove.example.com');
    expect(messageOf(env, 'Marketplace partner app (shopee)')).toContain('https://crove.example.com/marketplace/oauth/shopee/callback');
  });

  it('builds the redirect address from APP_URL and the push address from PUBLIC_URL on a split deployment', () => {
    const env = { ...READY, ...PARTNER, PUBLIC_URL: 'https://api.example.com', APP_URL: 'https://app.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com', MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee' };
    const lazada = messageOf(env, 'Marketplace partner app (lazada)');
    expect(lazada).toContain('https://app.example.com/marketplace/oauth/lazada/callback');
    expect(lazada).toContain('https://api.example.com/api/marketplace/lazada/webhook');
    expect(lazada).not.toContain('https://api.example.com/marketplace/oauth');
    expect(messageOf(env, 'Marketplace partner app (shopee)')).toContain('the domain app.example.com');
    for (const adapter of ['lazada', 'tiktok_shop', 'shopee']) expect(messageOf(env, `Marketplace partner app (${adapter})`), adapter).not.toContain('push is off');
  });

  it('treats an empty MARKETPLACE_APP_PUSH as no push, and an unset one as lazada only (docker-compose.yml passes ${MARKETPLACE_APP_PUSH-lazada})', () => {
    const none = { ...READY, ...PARTNER, MARKETPLACE_APP_PUSH: '' };
    expect(messageOf(none, 'Marketplace partner app (lazada)')).toContain('push is off');
    expect(of(none, 'Marketplace push')).toEqual([]);
    const unset = { ...READY, ...PARTNER };
    expect(messageOf(unset, 'Marketplace partner app (lazada)')).not.toContain('push is off');
    expect(of(unset, 'Marketplace push')).toEqual([expect.objectContaining({ status: 'manual' })]);
  });

  it('reminds about the proxy chain only when an app-level push is really on', () => {
    expect(messageOf({ ...READY, ...PARTNER }, 'Marketplace push')).toContain('TRUSTED_PROXY_HOPS');
    expect(of({ ...READY, ...PARTNER, MARKETPLACE_APP_PUSH: '' }, 'Marketplace push')).toEqual([]);
    // Lazada is the default push, but with no app set it is not on.
    expect(of({ ...READY, MARKETPLACE_PROVIDERS: 'lazada' }, 'Marketplace push')).toEqual([]);
  });

  it('fails a push listed for an adapter that is not offered or has no app (it is silently off), and an id it does not know; lazada, the unset default, is never flagged', () => {
    const env = { ...READY, MARKETPLACE_PROVIDERS: 'lazada,tiktok_shop', MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee,etsy' };
    const messages = of(env, 'Marketplace push').map((r) => `${r.status}: ${r.message}`);
    expect(messages).toEqual([
      expect.stringMatching(/^fail: MARKETPLACE_APP_PUSH lists tiktok_shop but its app \(MARKETPLACE_TIKTOK_APP_KEY, MARKETPLACE_TIKTOK_APP_SECRET, MARKETPLACE_TIKTOK_SERVICE_ID\) is not set: its push is off/),
      expect.stringMatching(/^fail: MARKETPLACE_APP_PUSH lists shopee but shopee is not named in MARKETPLACE_PROVIDERS: its push is off/),
      expect.stringMatching(/^fail: MARKETPLACE_APP_PUSH lists etsy, which is not one of lazada, tiktok_shop, shopee/),
    ]);
    // The offered adapter with no app is the self-hosted model: a manual note, not a failure.
    expect(of(env, 'Marketplace partner app (lazada)')).toEqual([expect.objectContaining({ status: 'manual', message: expect.stringContaining('each seller registers their own app') })]);
    // MARKETPLACE_APP_PUSH=lazada is what unset means: a self-hosted deployment that uncomments the line of .env.example is not failed, named or not, app or not.
    expect(of({ ...READY, MARKETPLACE_PROVIDERS: 'lazada', MARKETPLACE_APP_PUSH: 'lazada' }, 'Marketplace push')).toEqual([]);
    expect(of({ ...READY, MARKETPLACE_PROVIDERS: 'shopee', MARKETPLACE_APP_PUSH: 'lazada' }, 'Marketplace push')).toEqual([]);
  });

  it('fails a part of an app, and says that an app set for an adapter that is not named is unused', () => {
    const unused = of({ ...READY, MARKETPLACE_PROVIDERS: '', MARKETPLACE_LAZADA_APP_KEY: 'k', MARKETPLACE_LAZADA_APP_SECRET: fake('s', 32) }, 'Marketplace partner app (lazada)');
    expect(unused).toEqual([expect.objectContaining({ status: 'manual', message: expect.stringContaining('lazada is not named in MARKETPLACE_PROVIDERS') })]);
    expect(of({ ...READY, MARKETPLACE_PROVIDERS: 'tiktok_shop', MARKETPLACE_TIKTOK_APP_KEY: 'k' }, 'Marketplace partner app (tiktok_shop)')).toEqual([
      expect.objectContaining({ status: 'fail', message: expect.stringContaining('only MARKETPLACE_TIKTOK_APP_KEY of MARKETPLACE_TIKTOK_APP_KEY, MARKETPLACE_TIKTOK_APP_SECRET, MARKETPLACE_TIKTOK_SERVICE_ID is set') }),
    ]);
  });

  it('never prints a key, a secret or a service id', () => {
    const env = { ...READY, ...PARTNER, MARKETPLACE_APP_PUSH: 'lazada,tiktok_shop,shopee', CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true' };
    const text = JSON.stringify(integrations(env));
    for (const name of Object.values(MARKETPLACE_PARTNER_APP_ENV).flat()) expect(text, name).not.toContain(PARTNER[name] as string);
    expect(text).not.toContain(CREDENTIAL_KEY);
    // Not a part either: the last characters of a secret, the credential key's last four and the first part of the Shopee partner id.
    expect(text).not.toContain(TAIL);
    expect(text).not.toContain(CREDENTIAL_KEY.slice(-4));
    expect(text).not.toContain('1234567');
  });

  it('says what to do in Vietnamese on every failure', () => {
    const bare: Env = { ...READY, COMPOSE_FILE: undefined, COMPOSE_PROFILES: undefined };
    const envs: Env[] = [
      { ...READY, MARKETPLACE_PROVIDERS: 'tiktok_shop', MARKETPLACE_TIKTOK_APP_KEY: 'k' },
      { ...READY, MARKETPLACE_PROVIDERS: 'tiktok_shop,shopee', MARKETPLACE_APP_PUSH: 'tiktok_shop,shopee,etsy' },
      { ...READY, BANK_FEED_SEPAY_SANDBOX: 'true' },
      { ...READY, BANK_FEED_TINGEE_UAT: 'true' },
      { ...bare, BANK_FEED_SEPAY: 'true' },
      { ...READY, CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true', BANK_FEED_SEPAY_SANDBOX: 'true' },
      { ...READY, PUBLIC_URL: 'not a url', ...PARTNER },
    ];
    const fails = envs.flatMap((env) => integrations(env).filter((r) => r.status === 'fail'));
    expect(fails.length).toBeGreaterThanOrEqual(8);
    for (const r of fails) expect(r.message, r.message).toMatch(/ Cần làm: .+\.$/);
  });

  it('decides what a public deployment is by the rule of config.ts: PUBLIC_URL is not localhost, 127.0.0.1 or [::1]', () => {
    const on = { CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true', BANK_FEED_SEPAY_SANDBOX: 'true' };
    // 127.0.0.2 is not a localhost address to config.ts (so the server refuses the flag there), though it is loopback.
    expect(of({ ...READY, PUBLIC_URL: 'http://127.0.0.2:8080', ...on }, 'Bank feed (SePay)').map((r) => r.status)).toEqual(['fail']);
    for (const url of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
      expect(of({ ...READY, PUBLIC_URL: url, ...on }, 'Bank feed (SePay)').map((r) => r.status), url).toEqual(['manual']);
    }
    // PUBLIC_URL unset is the compose default, http://localhost:8080.
    expect(of({ ...READY, PUBLIC_URL: undefined, ...on }, 'Bank feed (SePay)').map((r) => r.status)).toEqual(['manual']);
  });

  it('keeps the partner app variables in step with .env.example and docker-compose.yml', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    for (const name of Object.values(MARKETPLACE_PARTNER_APP_ENV).flat()) {
      expect(compose, name).toContain(`${name}: \${${name}:-}`);
      expect(example, name).toMatch(new RegExp(`^${name}=$`, 'm'));
    }
  });

  it('fails a bank feed that is on with no credential key only where docker compose cannot supply it, and a test flag without its feed', () => {
    // Under docker compose the ludy service always has CREDENTIAL_KEY_FILE, so READY (a compose deployment with neither variable) is not failed.
    expect(of({ ...READY, BANK_FEED_SEPAY: 'true' }, 'Bank feed (SePay)').map((r) => r.status)).toEqual(['manual']);
    const bare: Env = { ...READY, COMPOSE_FILE: undefined, COMPOSE_PROFILES: undefined };
    expect(of({ ...bare, BANK_FEED_SEPAY: 'true' }, 'Bank feed (SePay)').map((r) => `${r.status}: ${r.message}`)).toContainEqual(expect.stringMatching(/^fail: BANK_FEED_SEPAY=true seals each org's SePay token: set CREDENTIAL_KEY \(or CREDENTIAL_KEY_FILE\)\. Cần làm: /));
    expect(of({ ...bare, BANK_FEED_TINGEE: 'true' }, 'Bank feed (Tingee)').map((r) => r.status)).toContain('fail');
    expect(of({ ...bare, BANK_FEED_TINGEE: 'true', CREDENTIAL_KEY_FILE: '/run/secrets/credential.key' }, 'Bank feed (Tingee)')).toEqual([]);
    expect(messageOf({ ...READY, BANK_FEED_SEPAY_SANDBOX: 'true' }, 'Bank feed (SePay)')).toContain('BANK_FEED_SEPAY_SANDBOX=true is set without BANK_FEED_SEPAY=true');
    expect(messageOf({ ...READY, BANK_FEED_TINGEE_UAT: 'true' }, 'Bank feed (Tingee)')).toContain('BANK_FEED_TINGEE_UAT=true is set without BANK_FEED_TINGEE=true');
  });

  it('fails a test-host flag on a public deployment and asks to take it off on a local one', () => {
    const publicEnv = { ...READY, CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true', BANK_FEED_SEPAY_SANDBOX: 'true' };
    expect(of(publicEnv, 'Bank feed (SePay)')).toEqual([expect.objectContaining({ status: 'fail', message: expect.stringContaining('test machine only') })]);
    const local = { ...READY, PUBLIC_URL: 'http://localhost:8080', CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true', BANK_FEED_SEPAY_SANDBOX: 'true' };
    expect(of(local, 'Bank feed (SePay)')).toEqual([expect.objectContaining({ status: 'manual', message: expect.stringContaining('take it off when the UAT run ends') })]);
    const tingee = { ...READY, PUBLIC_URL: 'http://localhost:8080', CREDENTIAL_KEY, BANK_FEED_TINGEE: 'true', BANK_FEED_TINGEE_UAT: 'true' };
    expect(of(tingee, 'Bank feed (Tingee)')).toEqual([expect.objectContaining({ status: 'manual', message: expect.stringContaining('take it off when the UAT run ends') })]);
  });

  it('reminds that SePay on a public deployment waits for the sandbox check and SePay\'s written answer, and says nothing for Tingee', () => {
    const sepay = { ...READY, CREDENTIAL_KEY, BANK_FEED_SEPAY: 'true' };
    expect(of(sepay, 'Bank feed (SePay)')).toEqual([expect.objectContaining({ status: 'manual', message: expect.stringContaining('docs/runbooks/sepay-uat-check.md') })]);
    expect(of(sepay, 'Bank feed (SePay)')[0]?.message).toContain('#5492');
    expect(of({ ...READY, CREDENTIAL_KEY, BANK_FEED_TINGEE: 'true' }, 'Bank feed (Tingee)')).toEqual([]);
  });
});

// MISA AMIS and MISA ASP on the preflight (#3854, #4103): the callback address to give MISA, a switch without its ClientID, and no ClientID in any message.
describe('pilot-check MISA (#3854)', () => {
  // A ClientID is a secret: every value ends in TAIL, so a test can tell that not even its last characters reach a message.
  const TAIL = 'Zq9X';
  const AMIS_ID = `${fake('amis-client', 24)}${TAIL}`;
  const ASP_ID = `${fake('asp-client', 24)}${TAIL}`;
  const misa = (env: Env) => checkEnv(env).filter((r) => r.item.startsWith('MISA '));
  const of = (env: Env, item: string) => misa(env).filter((r) => r.item === item);
  const text = (env: Env, item: string) => of(env, item).map((r) => r.message).join('\n');

  it('adds nothing to a deployment with no MISA setting, and breaks no other check', () => {
    expect(misa(READY)).toEqual([]);
    expect(failing({ ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_ASP_CLIENT_ID: ASP_ID, MISA_AMIS_PUSH: 'on', MISA_ASP_PUSH: 'off' })).toEqual([]);
  });

  it('gives the one callback address for both products from PUBLIC_URL, with the rule never to log its body', () => {
    const both = { ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_ASP_CLIENT_ID: ASP_ID };
    const callback = of(both, 'MISA callback');
    expect(callback).toEqual([expect.objectContaining({ status: 'manual' })]);
    expect(callback[0]?.message).toContain('https://crove.example.com/api/webhooks/misa-amis');
    expect(callback[0]?.message).toContain('never log or capture the body');
    expect(callback[0]?.message).toContain('misa-amis-sandbox-check.md');
    // One ClientID alone brings the callback too; none brings none.
    expect(of({ ...READY, MISA_ASP_CLIENT_ID: ASP_ID }, 'MISA callback')).toHaveLength(1);
    // A split deployment tells MISA the API origin (PUBLIC_URL), not the web app's.
    const split = { ...both, PUBLIC_URL: 'https://api.example.com', APP_URL: 'https://app.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com' };
    expect(text(split, 'MISA callback')).toContain('https://api.example.com/api/webhooks/misa-amis');
    expect(text(split, 'MISA callback')).not.toContain('https://app.example.com');
  });

  it('says the push is off while its switch is not on, and asks for the sandbox check before it is on, product by product', () => {
    const env = { ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_ASP_CLIENT_ID: ASP_ID, MISA_AMIS_PUSH: 'on' };
    expect(text(env, 'MISA AMIS')).toContain('MISA_AMIS_PUSH=on');
    expect(text(env, 'MISA AMIS')).toContain('docs/runbooks/misa-amis-sandbox-check.md');
    expect(text(env, 'MISA AMIS')).toContain('#3854');
    // ASP has its own switch: with only AMIS on, ASP says its push is off, and names its own runbook and issue.
    expect(text(env, 'MISA ASP')).toContain('MISA_ASP_PUSH is not on');
    expect(text(env, 'MISA ASP')).toContain('docs/runbooks/misa-asp-sandbox-check.md');
    expect(text(env, 'MISA ASP')).toContain('#4103');
    expect(text({ ...env, MISA_ASP_PUSH: 'on' }, 'MISA ASP')).toContain('MISA_ASP_PUSH=on');
    expect(text({ ...env, MISA_AMIS_PUSH: 'off' }, 'MISA AMIS')).toContain('MISA_AMIS_PUSH is not on');
  });

  it('fails a switch on without its ClientID (silently off), a switch that is neither on nor off, a ClientID of the wrong shape, and a missing PUBLIC_URL', () => {
    expect(of({ ...READY, MISA_AMIS_PUSH: 'on' }, 'MISA AMIS').map((r) => r.status)).toEqual(['fail']);
    expect(text({ ...READY, MISA_AMIS_PUSH: 'on' }, 'MISA AMIS')).toContain('MISA_AMIS_PUSH=on but MISA_AMIS_CLIENT_ID is not set: the push is silently off');
    expect(text({ ...READY, MISA_ASP_PUSH: 'on' }, 'MISA ASP')).toContain('MISA_ASP_PUSH=on but MISA_ASP_CLIENT_ID is not set');
    // off, or an empty switch, without a ClientID is nothing to flag.
    expect(misa({ ...READY, MISA_AMIS_PUSH: 'off', MISA_ASP_PUSH: '' })).toEqual([]);
    expect(text({ ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_AMIS_PUSH: 'yes' }, 'MISA AMIS')).toContain('MISA_AMIS_PUSH has a value other than on or off');
    const badId = 'short';
    const shape = of({ ...READY, MISA_ASP_CLIENT_ID: badId }, 'MISA ASP');
    expect(shape.map((r) => r.status)).toEqual(['fail']);
    expect(shape[0]?.message).toContain('MISA_ASP_CLIENT_ID is not in the shape of a ClientID');
    expect(shape[0]?.message).not.toContain(badId);
    expect(of({ ...READY, PUBLIC_URL: 'not a url', MISA_AMIS_CLIENT_ID: AMIS_ID }, 'MISA callback').map((r) => r.status)).toEqual(['fail']);
  });

  it('says what to do in Vietnamese on every failure', () => {
    const envs: Env[] = [
      { ...READY, MISA_AMIS_PUSH: 'on' },
      { ...READY, MISA_ASP_PUSH: 'on' },
      { ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_AMIS_PUSH: 'maybe' },
      { ...READY, MISA_ASP_CLIENT_ID: 'x' },
      { ...READY, PUBLIC_URL: 'not a url', MISA_ASP_CLIENT_ID: ASP_ID },
    ];
    const fails = envs.flatMap((env) => misa(env).filter((r) => r.status === 'fail'));
    expect(fails).toHaveLength(5);
    for (const r of fails) expect(r.message, r.message).toMatch(/ Cần làm: .+\.$/);
  });

  it('never prints a ClientID, nor the end of one', () => {
    const env = { ...READY, MISA_AMIS_CLIENT_ID: AMIS_ID, MISA_ASP_CLIENT_ID: ASP_ID, MISA_AMIS_PUSH: 'on', MISA_ASP_PUSH: 'on' };
    const out = JSON.stringify(misa(env));
    for (const id of [AMIS_ID, ASP_ID]) expect(out).not.toContain(id);
    expect(out).not.toContain(TAIL);
    expect(out).not.toContain('amis-client');
    expect(out).not.toContain('asp-client');
  });

  it('keeps the variable names in step with .env.example and docker-compose.yml', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const example = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    for (const name of ['MISA_AMIS_CLIENT_ID', 'MISA_AMIS_PUSH', 'MISA_ASP_CLIENT_ID', 'MISA_ASP_PUSH']) {
      expect(compose, name).toContain(`${name}: \${${name}:-}`);
      expect(example, name).toMatch(new RegExp(`^${name}=$`, 'm'));
    }
  });
});

describe('Meta Ads OAuth callback audit in pilot-check (#13206)', () => {
  const metaItems = (env: Env) => checkEnv(env).filter((r) => r.item.startsWith('Meta Ads OAuth ('));

  it('emits nothing when neither meta_ads nor metawrite_ads is configured', () => {
    expect(metaItems(READY)).toEqual([]);
  });

  it('audits direct self-hosted mode and outputs exact callback URIs without requiring OAuth Hub', () => {
    const readSecret = fake('meta-read-secret');
    const writeSecret = fake('meta-write-secret');
    const env: Env = {
      ...READY,
      APP_URL: 'https://app.ludy.example',
      CHANNEL_META_ADS_APP_ID: '1234567890',
      CHANNEL_META_ADS_APP_SECRET: readSecret,
      CHANNEL_META_ADS_WRITE_APP_ID: '9876543210',
      CHANNEL_META_ADS_WRITE_APP_SECRET: writeSecret,
    };
    const items = metaItems(env);
    expect(items.map((r) => [r.item, r.status])).toEqual([
      ['Meta Ads OAuth (meta_ads)', 'manual'],
      ['Meta Ads OAuth (metawrite_ads)', 'manual'],
    ]);
    expect(items[0]?.message).toContain('mode=direct');
    expect(items[0]?.message).toContain('https://app.ludy.example/channels/oauth/meta_ads/callback');
    expect(items[1]?.message).toContain('https://app.ludy.example/channels/oauth/metawrite_ads/callback');
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain(readSecret);
    expect(serialized).not.toContain(writeSecret);
  });

  it('fails partial direct pairs and non-numeric App IDs', () => {
    const halfPair = metaItems({ ...READY, CHANNEL_META_ADS_APP_ID: '123456' });
    expect(halfPair.map((r) => r.status)).toEqual(['fail']);
    expect(halfPair[0]?.message).toContain('CHANNEL_META_ADS_APP_ID and CHANNEL_META_ADS_APP_SECRET');

    const badDigits = metaItems({
      ...READY,
      CHANNEL_META_ADS_WRITE_APP_ID: 'abc-not-digits',
      CHANNEL_META_ADS_WRITE_APP_SECRET: fake('meta-write-secret'),
    });
    expect(badDigits.map((r) => r.status)).toEqual(['fail']);
    expect(badDigits[0]?.message).toContain('CHANNEL_META_ADS_WRITE_APP_ID must be numeric digits');
  });

  it('audits OAuth Hub mode with both hub callback and app return callback and never prints the API key', () => {
    const hubKey = fake('hub-api-key');
    const env: Env = {
      ...READY,
      APP_URL: 'https://app.ludy.example',
      CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example',
      CHANNEL_OAUTH_HUB_API_KEY: hubKey,
      CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads,metawrite_ads',
    };
    const items = metaItems(env);
    expect(items.map((r) => [r.item, r.status])).toEqual([
      ['Meta Ads OAuth (meta_ads)', 'manual'],
      ['Meta Ads OAuth (metawrite_ads)', 'manual'],
    ]);
    expect(items[0]?.message).toContain('https://hub.ludy.example/oauth/meta-ads/callback');
    expect(items[0]?.message).toContain('https://app.ludy.example/channels/oauth/meta_ads/callback');
    expect(items[1]?.message).toContain('https://hub.ludy.example/oauth/metawrite-ads/callback');
    expect(items[1]?.message).toContain('https://app.ludy.example/channels/oauth/metawrite_ads/callback');
    expect(JSON.stringify(items)).not.toContain(hubKey);

    // Fails when hub URL or API key is missing, non-https, loopback on public deploy, carries query params, has sample key, bad app_id, or broken hybrid direct pair
    expect(metaItems({ ...READY, CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map((r) => r.status)).toEqual(['fail']);
    expect(
      metaItems({ ...READY, CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example', CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map((r) => r.status),
    ).toEqual(['fail']);
    expect(
      metaItems({ ...READY, CHANNEL_OAUTH_HUB_URL: 'http://hub.ludy.example', CHANNEL_OAUTH_HUB_API_KEY: hubKey, CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map(
        (r) => r.status,
      ),
    ).toEqual(['fail']);
    expect(
      metaItems({ ...READY, CHANNEL_OAUTH_HUB_URL: 'https://localhost:8443', CHANNEL_OAUTH_HUB_API_KEY: hubKey, CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map(
        (r) => r.status,
      ),
    ).toEqual(['fail']);
    const queryLeak = metaItems({
      ...READY,
      CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example?token=secret_query_leak',
      CHANNEL_OAUTH_HUB_API_KEY: hubKey,
      CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
    });
    expect(queryLeak.map((r) => r.status)).toEqual(['fail']);
    expect(JSON.stringify(queryLeak)).not.toContain('secret_query_leak');
    expect(
      metaItems({ ...READY, CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example', CHANNEL_OAUTH_HUB_API_KEY: 'change-me', CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map(
        (r) => r.status,
      ),
    ).toEqual(['fail']);
    expect(
      metaItems({ ...READY, CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example', CHANNEL_OAUTH_HUB_API_KEY: hubKey, CHANNEL_OAUTH_HUB_APP_ID: 'BAD APP!', CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads' }).map(
        (r) => r.status,
      ),
    ).toEqual(['fail']);
    expect(
      metaItems({
        ...READY,
        CHANNEL_OAUTH_HUB_URL: 'https://hub.ludy.example',
        CHANNEL_OAUTH_HUB_API_KEY: hubKey,
        CHANNEL_OAUTH_HUB_PROVIDERS: 'meta_ads',
        CHANNEL_META_ADS_APP_SECRET: fake('orphan-direct-secret'),
      }).map((r) => r.status),
    ).toEqual(['fail']);
  });
});
