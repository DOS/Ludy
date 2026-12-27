// The `pilot-check` image role (issue #308, backlog review 2026-10-17 M1-8): a preflight for a deployment that a
// consenting design partner will use. It reads the deployment's settings (the .env that docker compose reads), asks the
// files bucket for its Object Lock when evidence holds are on, and, with --url, probes the running instance. It fails loudly on anything the pilot readiness checklist forbids and lists
// the items only a person can confirm (docs/runbooks/pilot-readiness.md).
//
//   pilot-check [--url https://ludy.example.com]
//
// Exit codes: 0 every automatic check passed, 1 a check failed, 2 the check could not run (bad arguments).
import { randomBytes } from 'node:crypto';
import { ORG_HEADER } from '@ludy/kernel-contract';
import { S3BlobStore, contextTokenKeyBytes, parseVaultKey, type S3Sender } from '@ludy/kernel-runtime';
import { POSTMARK_MESSAGE_STREAM_PATTERN, SES_CONFIGURATION_SET_PATTERN, SES_REGION_PATTERN, SES_SNS_TOPIC_ARN_PATTERN } from '@ludy/mail';
import { AVAILABLE_MODULES, SAMPLE_DB_PASSWORDS, isLocalUrl, parseAppUrlAliases, parsePublicUrlAliases } from './config.ts';
import { parseAllowedOrigins } from './cors.ts';
import { parseUnsubscribeKey } from './email-unsubscribe-tokens.ts';
import { parseExportKey } from './export-seal.ts';
import { isPositivePrice } from './price.ts';
import { loadProberConfig } from './prober.ts';
import { parseAllowedEmails } from './auth-access.ts';
import {
  META_PREVIOUS_APP_SPECS,
  isMetaPreviousSignatureAllowed,
  parseMetaPreviousUntilMs,
  resolveMetaPreviousPolicies,
  type MetaPreviousEnvInput,
} from './meta-previous-signatures.ts';

export const PILOT_EXIT = { ok: 0, failed: 1, error: 2 } as const;

export type CheckStatus = 'pass' | 'fail' | 'manual';

export interface CheckResult {
  /** The checklist item of issue #308 this result belongs to. */
  item: string;
  status: CheckStatus;
  message: string;
}

export interface PilotArgs {
  url: string | null;
}

export type Env = Readonly<Record<string, string | undefined>>;

const SES_SMTP_PORTS = new Set(['25', '465', '587', '2465', '2587']);
const POSTMARK_SMTP_PORTS = new Set(['25', '2525', '587']);

// Secrets every pilot deployment sets, with the sample values shipped in .env.example and the fallbacks
// docker-compose.yml and docker-compose.split.yml use when a variable is unset. pilot-check.test.ts keeps these lists
// in step with those files.
export const REQUIRED_SECRETS = [
  'POSTGRES_PASSWORD',
  'LUDY_APP_DB_PASSWORD',
  'LUDY_WORKER_DB_PASSWORD',
  'LUDY_PROBER_DB_PASSWORD',
  'LUDY_REPORTER_DB_PASSWORD',
  'AUTH_DB_PASSWORD',
  'AUTH_JWT_SECRET',
  'EXPORT_ENCRYPTION_KEY',
] as const;

export const KNOWN_DEFAULTS: ReadonlySet<string> = new Set([
  // The database passwords of .env.example and the docker-compose.yml fallbacks, which the kernel also refuses in a
  // database URL on a public PUBLIC_URL (config.ts).
  ...SAMPLE_DB_PASSWORDS,
  // .env.example
  'change-me-to-a-long-random-string-0123456789',
  // docker-compose.yml fallback
  'local-only-jwt-secret-change-me-0123456789',
  // docker-compose.split.yml (a local test stack)
  'split-stack-inbound-secret-0123456789abcdef',
  '73706c69742d737461636b2d756e7375627363726962652d6b65792d30313233',
  'ludy-split-minio-secret',
  'crove-split-minio-secret',
]);

// Shortest value accepted for a database password; AUTH_JWT_SECRET and INBOUND_SECRET need 32 (the kernel's own rule).
const MIN_PASSWORD_LENGTH = 16;
const MIN_TOKEN_SECRET_LENGTH = 32;

export function parsePilotArgs(argv: readonly string[]): PilotArgs {
  const args: PilotArgs = { url: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // `pnpm pilot:check -- --url ...` passes the separator on.
    if (arg === '--') continue;
    if (arg === '--url') {
      const raw = argv[++i] ?? '';
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw new Error('--url needs the public URL of the deployment, such as https://crove.example.com');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('--url needs an http(s) URL');
      args.url = url.origin;
    } else throw new Error(`unknown pilot-check argument ${arg}; use --url <public URL>`);
  }
  return args;
}

function value(env: Env, name: string): string | undefined {
  const raw = env[name];
  return raw === undefined || raw.trim() === '' ? undefined : raw.trim();
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host.startsWith('127.');
}

function httpsProblem(name: string, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${name} is not a URL (${raw})`;
  }
  if (url.protocol !== 'https:') return `${name} is ${url.origin}: browsers must reach it over https`;
  if (isLocalHost(url.hostname)) return `${name} is ${url.origin}: a loopback address is not reachable by the partner`;
  return null;
}

// A URL that carries its own secret (a webhook's token or path, a heartbeat check's id) goes over https only.
function secretUrlProblem(name: string, raw: string): string | null {
  if (!URL.canParse(raw)) return `${name} is not a URL`;
  if (new URL(raw).protocol !== 'https:') return `${name} is not https: the URL carries its secret (a bot token, a webhook path, a check id)`;
  return null;
}

function secretProblem(name: string, secret: string | undefined, minLength: number): string | null {
  if (secret === undefined) return `${name} is unset (docker compose then falls back to a value published in this repository)`;
  if (KNOWN_DEFAULTS.has(secret) || /change-?me/i.test(secret)) return `${name} still has a sample value from .env.example or docker-compose.yml`;
  if (secret.length < minLength) return `${name} is shorter than ${minLength} characters`;
  return null;
}

// The compose files a split pilot lists in COMPOSE_FILE (docs/runbooks/deploy.md): compose.pilot.yml moves the all-in-one
// `ludy` service behind the `all-in-one` profile and starts `api` and `worker` apart (tools/deploy/compose.pilot.yml).
const PILOT_COMPOSE_FILE = 'compose.pilot.yml';

function list(raw: string | undefined, separator: RegExp): string[] {
  return (raw ?? '')
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);
}

// Whether the API and the worker run as separate processes. The all-in-one role (`all`) gives the HTTP edge the worker's
// database login, which enters the system context of every org, and every secret. The deployment's compose files tell
// (COMPOSE_FILE lists compose.pilot.yml, COMPOSE_PROFILES does not start the all-in-one service); a deployment without
// docker compose names its roles in LUDY_ROLES. Names settings only, never a value.
function rolesProblem(env: Env): string | null {
  // The kernel's own opt-in to run the all role on a public URL (config.ts assertSplitRoles).
  if (value(env, 'LUDY_ALLOW_ALL_IN_ONE')?.toLowerCase() === 'true') {
    return 'LUDY_ALLOW_ALL_IN_ONE is set: the kernel then accepts the all-in-one role (the API on the worker database login and every secret) on a public PUBLIC_URL; unset it and run api and worker apart (docs/runbooks/deploy.md)';
  }
  // `*` is every profile, the all-in-one service among them.
  const profiles = list(value(env, 'COMPOSE_PROFILES'), /,/);
  if (profiles.includes('all-in-one') || profiles.includes('*')) {
    return 'COMPOSE_PROFILES includes all-in-one (or *): the API then runs with the worker in one container (command all), on the worker database login and every secret; drop that profile and run api and worker apart (docs/runbooks/deploy.md)';
  }
  // The list separator is ':' (';' on Windows hosts), and an entry may be a path: the file name is matched as a whole entry.
  const composeFile = value(env, 'COMPOSE_FILE');
  const listsPilotFile = /(?:^|[:;/\\])compose\.pilot\.yml(?:$|[:;])/.test(composeFile ?? '');
  // LUDY_ROLES is the deployment's own statement, for one without docker compose; it never outvotes a COMPOSE_FILE that
  // says the opposite.
  if (composeFile !== undefined && !listsPilotFile) {
    return `COMPOSE_FILE does not list ${PILOT_COMPOSE_FILE}: docker compose then starts the all-in-one ludy service (command all), with the API on the worker database login and every secret; list ${PILOT_COMPOSE_FILE} (docs/runbooks/deploy.md)`;
  }
  const roles = list(value(env, 'LUDY_ROLES')?.toLowerCase(), /[\s,]+/);
  if (roles.length > 0) {
    if (roles.includes('all')) return 'LUDY_ROLES includes all: run api and worker as separate processes (docs/runbooks/deploy.md)';
    return roles.includes('api') && roles.includes('worker') ? null : 'LUDY_ROLES must name both api and worker, each as its own container or service (docs/runbooks/deploy.md)';
  }
  if (listsPilotFile) return null;
  return `COMPOSE_FILE and LUDY_ROLES are unset: docker compose then starts the all-in-one ludy service (command all), with the API on the worker database login and every secret; list ${PILOT_COMPOSE_FILE} in COMPOSE_FILE (docs/runbooks/deploy.md), or name the roles in LUDY_ROLES for a deployment without docker compose`;
}

// LUDY_MODULES names the modules the pilot runs; empty runs every module, Social's public routes included.
function modulesProblem(env: Env): string | null {
  const names = list(value(env, 'LUDY_MODULES')?.toLowerCase(), /,/);
  if (names.length === 0) {
    return `LUDY_MODULES is empty: the deployment then runs every module (${AVAILABLE_MODULES.join(', ')}), Social's public routes among them; set LUDY_MODULES=finance, or the modules the pilot uses (docs/runbooks/deploy.md)`;
  }
  const unknown = names.filter((name) => !(AVAILABLE_MODULES as readonly string[]).includes(name));
  return unknown.length > 0 ? `LUDY_MODULES names ${unknown.length} module(s) this build does not ship (available: ${AVAILABLE_MODULES.join(', ')}); the kernel refuses to start on it` : null;
}

// The prices are decimal strings and are compared as decimals (the money rule, #3481).
// Speech to text for meetings is priced by the minute of audio: on with a zero price, the hard-stop budget never refuses a transcription (#2578).
function transcribePriceProblem(env: Env): string | null {
  if (value(env, 'MEETINGS_TRANSCRIBE') !== 'on') return null;
  return isPositivePrice(value(env, 'AI_PRICE_AUDIO_PER_MIN') ?? '0') ? null : 'MEETINGS_TRANSCRIBE is on while AI_PRICE_AUDIO_PER_MIN is 0: a transcription then costs nothing to the AI budget and its hard stop never refuses one; set the price of a minute of audio';
}

// With the switch on, the provider the worker calls must be named: without TRANSCRIBE_BASE_URL and TRANSCRIBE_MODEL the kernel treats transcription as off (`transcribeEnabled`), so the
// redeploy of runbook step T2 would show no "Nhờ Vy ghi lời" button and nothing says why (#4524). The check reads names only: the provider's key is checked elsewhere as a secret, never printed.
function transcribeProviderProblems(env: Env): (string | null)[] {
  if (value(env, 'MEETINGS_TRANSCRIBE') !== 'on') return [];
  const problems: (string | null)[] = [];
  const base = value(env, 'TRANSCRIBE_BASE_URL');
  if (base === undefined) {
    problems.push('MEETINGS_TRANSCRIBE is on while TRANSCRIBE_BASE_URL is unset: transcription stays off and the meeting screen shows no "Nhờ Vy ghi lời" button; set the provider\'s https base URL');
  } else if (!URL.canParse(base)) {
    problems.push('TRANSCRIBE_BASE_URL is not a URL');
  } else {
    const url = new URL(base);
    // The kernel accepts only http and https here (`z.url({ protocol: /^https?$/ })` in config.ts), so any other scheme would stop it from starting.
    if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push(`TRANSCRIBE_BASE_URL must start with https:// (it starts with ${url.protocol}//); the kernel refuses to start on it`);
    // The kernel's own rule (config.ts): http only for localhost or 127.0.0.1, or any host with TRANSCRIBE_ALLOW_INSECURE_HTTP=1 on a private network.
    else if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname) && value(env, 'TRANSCRIBE_ALLOW_INSECURE_HTTP') !== '1') {
      problems.push(`TRANSCRIBE_BASE_URL is ${url.origin}: the audio and the key would travel in clear text and the kernel refuses to start on it; use https (TRANSCRIBE_ALLOW_INSECURE_HTTP=1 is for a provider on a private network only)`);
    }
  }
  if (value(env, 'TRANSCRIBE_MODEL') === undefined) {
    problems.push('MEETINGS_TRANSCRIBE is on while TRANSCRIBE_MODEL is unset: transcription stays off; set the provider\'s model name');
  }
  return problems;
}

// AI image generation is priced per generated image: on with a zero price, the hard-stop budget never refuses an image (#13207).
function imagePriceProblem(env: Env): string | null {
  if (value(env, 'AI_IMAGE_MODEL') === undefined) return null;
  return isPositivePrice(value(env, 'AI_PRICE_IMAGE') ?? '0')
    ? null
    : 'AI_IMAGE_MODEL is set while AI_PRICE_IMAGE is 0: image generation then costs nothing to the AI budget and its hard stop never refuses one; set the price of one generated image';
}

// The per-org AI cost limit counts tokens at AI_PRICE_*; with both at 0 every call costs nothing to the cap.
function aiCostProblem(env: Env): string | null {
  if (value(env, 'AI_API_KEY') === undefined) return null;
  const priced = ['AI_PRICE_INPUT_PER_MTOK', 'AI_PRICE_OUTPUT_PER_MTOK'].some((name) => isPositivePrice(value(env, name) ?? '0'));
  return priced ? null : 'AI_API_KEY is set while AI_PRICE_INPUT_PER_MTOK and AI_PRICE_OUTPUT_PER_MTOK are both 0: AI usage then costs nothing to ORG_LIMIT_AI_COST_PER_DAY and the cap does nothing; set the price of the model per million tokens';
}

// A web app on another origin than the API (#2261) calls it cross-origin, which a browser allows only for an exact origin
// the API lists: the app's own. A wildcard, a path, plain http or a missing app origin each break or weaken that.
function splitProblem(env: Env, appUrl: string | undefined, publicUrl: string | undefined): string | null {
  let allowed: readonly string[];
  try {
    allowed = parseAllowedOrigins(value(env, 'CORS_ALLOWED_ORIGINS'));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  let aliases: readonly string[];
  try {
    aliases = parseAppUrlAliases(value(env, 'APP_URL_ALIASES'));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const publicOrigin = publicUrl !== undefined && URL.canParse(publicUrl) ? new URL(publicUrl).origin : null;
  const crossAliases = aliases.filter((origin) => origin !== publicOrigin);
  if (appUrl === undefined || !URL.canParse(appUrl)) {
    if (crossAliases.length === 0) {
      return allowed.length > 0 ? 'CORS_ALLOWED_ORIGINS is set without APP_URL: set APP_URL to where people open the app (the origin that calls the API), or unset it for a same-origin deployment' : null;
    }
    for (const alias of crossAliases) {
      if (!allowed.includes(alias)) return `APP_URL_ALIASES lists ${alias}, another origin than PUBLIC_URL, but CORS_ALLOWED_ORIGINS does not list it: the browser refuses every call the app makes`;
    }
    const others = allowed.filter((origin) => !crossAliases.includes(origin));
    return others.length > 0 ? `CORS_ALLOWED_ORIGINS also lists ${others.join(', ')}: only the web app's origin needs to call the API; remove the others` : null;
  }
  const appOrigin = new URL(appUrl).origin;
  const expected: string[] = [];
  if (publicOrigin === null || publicOrigin !== appOrigin) expected.push(appOrigin);
  for (const alias of crossAliases) {
    if (!expected.includes(alias)) expected.push(alias);
  }
  if (expected.length === 0) {
    return allowed.length > 0 ? 'APP_URL is the same origin as PUBLIC_URL, so nothing calls the API cross-origin: unset CORS_ALLOWED_ORIGINS' : null;
  }
  if ((publicOrigin === null || publicOrigin !== appOrigin) && !allowed.includes(appOrigin)) {
    return `APP_URL is ${appOrigin}, another origin than PUBLIC_URL, but CORS_ALLOWED_ORIGINS does not list it: the browser refuses every call the app makes`;
  }
  for (const alias of crossAliases) {
    if (!allowed.includes(alias)) return `APP_URL_ALIASES lists ${alias}, another origin than PUBLIC_URL, but CORS_ALLOWED_ORIGINS does not list it: the browser refuses every call the app makes`;
  }
  const others = allowed.filter((origin) => !expected.includes(origin));
  return others.length > 0 ? `CORS_ALLOWED_ORIGINS also lists ${others.join(', ')}: only the web app's origin needs to call the API; remove the others` : null;
}

// The integrations a deployment switches on with the owner's registrations (issue #2522, #5491, #5492), read from the settings only: no secret is read into
// a message and no platform is called. The owner registers Ludy's own marketplace apps in the platforms' consoles and the coordinator sets the keys; this
// part gives the coordinator the exact addresses to register (a wrong one blocks the seller at the last step) and catches what the server leaves silently
// off: a push listed for an adapter that is not offered or has no app, an app set for an adapter that is not named, a test-only flag on a public deployment. A listed push for `lazada` is
// never flagged when Lazada is not named or has no app: the unset default lists it and a deployment without Lazada is valid.
// The environment variables of each adapter's partner app (kernel.ts: lazadaPartnerApp, tiktokPartnerApp, shopeePartnerApp); pilot-check.test.ts keeps them in step with .env.example.
export const MARKETPLACE_PARTNER_APP_ENV = {
  lazada: ['MARKETPLACE_LAZADA_APP_KEY', 'MARKETPLACE_LAZADA_APP_SECRET'],
  tiktok_shop: ['MARKETPLACE_TIKTOK_APP_KEY', 'MARKETPLACE_TIKTOK_APP_SECRET', 'MARKETPLACE_TIKTOK_SERVICE_ID'],
  shopee: ['MARKETPLACE_SHOPEE_PARTNER_ID', 'MARKETPLACE_SHOPEE_PARTNER_KEY'],
} as const satisfies Record<string, readonly string[]>;

const MARKETPLACE_ADAPTERS = Object.keys(MARKETPLACE_PARTNER_APP_ENV) as ReadonlyArray<keyof typeof MARKETPLACE_PARTNER_APP_ENV>;

// The bank feeds whose adapter is switched on by a flag, with the flag that points it at the provider's test host (config.ts).
const BANK_FEED_FLAGS = [
  { name: 'SePay', on: 'BANK_FEED_SEPAY', test: 'BANK_FEED_SEPAY_SANDBOX' },
  { name: 'Tingee', on: 'BANK_FEED_TINGEE', test: 'BANK_FEED_TINGEE_UAT' },
] as const;

// The MISA products a deployment can connect (config.ts, kernel.ts): the ClientID and the push switch of each, and the sandbox check that comes before its push is turned on.
const MISA_PRODUCTS = [
  { name: 'AMIS', id: 'MISA_AMIS_CLIENT_ID', push: 'MISA_AMIS_PUSH', runbook: 'docs/runbooks/misa-amis-sandbox-check.md', issue: '#3854' },
  { name: 'ASP', id: 'MISA_ASP_CLIENT_ID', push: 'MISA_ASP_PUSH', runbook: 'docs/runbooks/misa-asp-sandbox-check.md', issue: '#4103' },
] as const;
// The shape config.ts accepts for a MISA ClientID.
const MISA_CLIENT_ID_SHAPE = /^[0-9A-Za-z._-]{8,128}$/;

// Meta Ads OAuth providers audited for effective direct vs OAuth Hub callback URIs (#13206).
const META_ADS_OAUTH_SPECS = [
  { provider: 'meta_ads', hubSlug: 'meta-ads', appId: 'CHANNEL_META_ADS_APP_ID', appSecret: 'CHANNEL_META_ADS_APP_SECRET' },
  { provider: 'metawrite_ads', hubSlug: 'metawrite-ads', appId: 'CHANNEL_META_ADS_WRITE_APP_ID', appSecret: 'CHANNEL_META_ADS_WRITE_APP_SECRET' },
] as const;
const META_APP_ID_SHAPE = /^\d{1,32}$/;
const OAUTH_HUB_APP_ID_SHAPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Validates and normalizes an http(s) base URL with no credentials, query, or hash for OAuth callback audit output.
function safeOAuthBaseUrl(raw: string | undefined, requirePublicHttps: boolean): string | null {
  if (raw === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '' || raw.includes('#')) {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const local = isLocalHost(parsed.hostname);
  if (requirePublicHttps && (parsed.protocol !== 'https:' || local)) return null;
  if (!requirePublicHttps && parsed.protocol !== 'https:' && !local) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

const baseUrlOf = (raw: string | undefined): string | null => (raw !== undefined && URL.canParse(raw) ? raw.replace(/\/+$/, '') : null);

export function checkIntegrations(env: Env): CheckResult[] {
  const results: CheckResult[] = [];
  // Public in the server's own sense (config.ts: PUBLIC_URL is not a localhost address; unset is the compose default http://localhost:8080), so a test-host flag fails here exactly where the server refuses it.
  const publicDeployment = !isLocalUrl(value(env, 'PUBLIC_URL') ?? 'http://localhost:8080');
  const named = new Set(list(env['MARKETPLACE_PROVIDERS'], /,/));
  // MARKETPLACE_APP_PUSH: unset means `lazada` only, an empty value means none (docker-compose.yml passes ${MARKETPLACE_APP_PUSH-lazada}).
  const pushRaw = env['MARKETPLACE_APP_PUSH'];
  const pushListed = list(pushRaw === undefined ? 'lazada' : pushRaw, /,/);
  const publicBase = baseUrlOf(value(env, 'PUBLIC_URL'));
  const appBase = baseUrlOf(value(env, 'APP_URL')) ?? publicBase;
  let pushActive = false;

  for (const adapter of MARKETPLACE_ADAPTERS) {
    const names: readonly string[] = MARKETPLACE_PARTNER_APP_ENV[adapter];
    const set = names.filter((name) => value(env, name) !== undefined);
    const complete = set.length === names.length;
    const item = `Marketplace partner app (${adapter})`;
    if (set.length > 0 && !complete) {
      results.push({ item, status: 'fail', message: `only ${set.join(', ')} of ${names.join(', ')} is set: set all of them or none (the server refuses to start). Cần làm: đặt đủ cả bộ khóa của ứng dụng ${adapter} hoặc xóa hết các biến đó.` });
      continue;
    }
    if (complete && !named.has(adapter)) {
      results.push({ item, status: 'manual', message: `the app is set (${names.join(', ')}) but ${adapter} is not named in MARKETPLACE_PROVIDERS: it is unused and no seller sees ${adapter} until it is named (name it when the owner's registration and the live check are done)` });
      continue;
    }
    if (!named.has(adapter)) continue;
    if (!complete) {
      results.push({
        item,
        status: 'manual',
        message: `${adapter} is offered with no partner app (${names.join(', ')} unset): each seller registers their own app on the platform and types its keys (the self-hosted model). For Ludy Cloud set the app once the owner's registration is done (docs/guides/owner-integration-steps.vi.md, step 2)`,
      });
      continue;
    }
    const pushOn = pushListed.includes(adapter);
    pushActive ||= pushOn;
    if (appBase === null) {
      results.push({ item, status: 'fail', message: 'PUBLIC_URL is unset or not a URL: the addresses to register on the platform cannot be built. Cần làm: đặt PUBLIC_URL là địa chỉ https công khai của Ludy.' });
      continue;
    }
    const redirect = adapter === 'shopee' ? `the domain ${new URL(appBase).host} as Shopee's "Redirect URL Domain" (the return address is ${appBase}/marketplace/oauth/shopee/callback)` : `${appBase}/marketplace/oauth/${adapter}/callback`;
    const push = !pushOn
      ? `push is off (${adapter} is not listed in MARKETPLACE_APP_PUSH): orders are read every 15 minutes; add it only after the callback is registered and the live check (#2522) has passed`
      : publicBase === null
        ? 'push: PUBLIC_URL is unset or not a URL'
        : `register ${publicBase}/api/marketplace/${adapter}/webhook as the app's push callback (one address per app)`;
    results.push({ item, status: 'manual', message: `the app is set: register ${redirect}${adapter === 'shopee' ? '' : ' as the redirect address on the platform'}; ${push}. A different address blocks the seller at the last step (docs/guides/marketplace-partner-registration.vi.md)` });
  }

  // A push listed for an adapter that is not offered or has no app is silently off; an id this build does not know is refused at start. `lazada` is the unset default, so it
  // is not flagged when it is not named or has no app (a deployment without Lazada is valid); a part of an app is already a failure above.
  if (pushRaw !== undefined) {
    for (const id of pushListed) {
      if (!(MARKETPLACE_ADAPTERS as readonly string[]).includes(id)) {
        results.push({ item: 'Marketplace push', status: 'fail', message: `MARKETPLACE_APP_PUSH lists ${id}, which is not one of ${MARKETPLACE_ADAPTERS.join(', ')} (the server refuses to start). Cần làm: bỏ id ${id} khỏi MARKETPLACE_APP_PUSH.` });
        continue;
      }
      const adapter = id as (typeof MARKETPLACE_ADAPTERS)[number];
      const names: readonly string[] = MARKETPLACE_PARTNER_APP_ENV[adapter];
      const anySet = names.some((name) => value(env, name) !== undefined);
      const complete = names.every((name) => value(env, name) !== undefined);
      if (adapter === 'lazada' || (anySet && !complete)) continue;
      if (!named.has(adapter) || !complete) {
        results.push({
          item: 'Marketplace push',
          status: 'fail',
          message: `MARKETPLACE_APP_PUSH lists ${adapter} but ${!named.has(adapter) ? `${adapter} is not named in MARKETPLACE_PROVIDERS` : `its app (${names.join(', ')}) is not set`}: its push is off and orders are read every 15 minutes. Cần làm: ${!named.has(adapter) ? `thêm ${adapter} vào MARKETPLACE_PROVIDERS và đặt bộ khóa ứng dụng` : `đặt bộ khóa ứng dụng ${adapter}`}, hoặc bỏ ${adapter} khỏi MARKETPLACE_APP_PUSH.`,
        });
      }
    }
  }
  if (pushActive) {
    results.push({
      item: 'Marketplace push',
      status: 'manual',
      message: 'an app-level push is on: confirm TRUSTED_PROXY_HOPS counts the real proxy chain and the API is reachable only through the proxy (otherwise every platform address shares one per-address limit, and one address sending junk silences every seller\'s genuine pushes until it stops; the 15-minute read still brings the orders), and that the platform\'s own callback is registered (issue #5550, docs/runbooks/pilot-readiness.md)',
    });
  }

  // Bank feeds: an adapter seals each org's token, and a test-host flag is for the UAT run only.
  const credentialKey = value(env, 'CREDENTIAL_KEY') !== undefined || value(env, 'CREDENTIAL_KEY_FILE') !== undefined;
  const composeDeploy = value(env, 'COMPOSE_FILE') !== undefined || value(env, 'COMPOSE_PROFILES') !== undefined;
  for (const feed of BANK_FEED_FLAGS) {
    const on = env[feed.on] === 'true';
    const test = env[feed.test] === 'true';
    const item = `Bank feed (${feed.name})`;
    if (test && !on) results.push({ item, status: 'fail', message: `${feed.test}=true is set without ${feed.on}=true (the server refuses to start). Cần làm: bật cả ${feed.on}=true hoặc bỏ ${feed.test}.` });
    // Under docker compose the ludy service always has CREDENTIAL_KEY_FILE (docker-compose.yml), so the server's rule cannot fire there; only a deployment with no compose settings can lack the key.
    if (on && !credentialKey && !composeDeploy) results.push({ item, status: 'fail', message: `${feed.on}=true seals each org's ${feed.name} token: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE). Cần làm: đặt CREDENTIAL_KEY hoặc CREDENTIAL_KEY_FILE.` });
    if (on && test && publicDeployment) {
      results.push({ item, status: 'fail', message: `${feed.test}=true reads ${feed.name}'s test environment, for the UAT run on a test machine only (the server refuses to start on a public address). Cần làm: bỏ ${feed.test}; chạy thử chỉ trên máy thử, không trên bản công khai.` });
    } else if (on && test) {
      results.push({ item, status: 'manual', message: `${feed.test}=true reads ${feed.name}'s test environment: take it off when the UAT run ends; the test token goes in only through the secret procedure, never into chat, an issue or the repository` });
    }
    if (on && !test && feed.name === 'SePay' && publicDeployment) {
      results.push({
        item,
        status: 'manual',
        message: 'SePay is on for a public deployment: confirm the sandbox check passed (docs/runbooks/sepay-uat-check.md) and SePay\'s written answer on a seller handing its token to third-party software is on issue #5492 before offering it to a real company',
      });
    }
  }

  // MISA AMIS and MISA ASP (issue #3854, #4103): each product has its own ClientID (a secret) and its own push switch (`on` or `off`), and the push is on only with both
  // (kernel.ts: `Boolean(config.MISA_AMIS_CLIENT_ID) && config.MISA_AMIS_PUSH === 'on'`, so a switch without its ClientID is silently off). One callback route, POST /api/webhooks/misa-amis, takes
  // the results of both products; MISA is told the deployment's public base URL plus that path. Only names and set or unset are read here: a ClientID is never put into a message.
  const misaCallbackAddress = publicBase === null ? null : `${publicBase}/api/webhooks/misa-amis`;
  let misaConnected = false;
  for (const product of MISA_PRODUCTS) {
    const item = `MISA ${product.name}`;
    const clientId = value(env, product.id);
    const switchRaw = value(env, product.push);
    if (switchRaw !== undefined && switchRaw !== 'on' && switchRaw !== 'off') {
      results.push({ item, status: 'fail', message: `${product.push} has a value other than on or off (the server refuses to start). Cần làm: đặt ${product.push} là on hoặc off, hoặc để trống.` });
      continue;
    }
    if (clientId !== undefined && !MISA_CLIENT_ID_SHAPE.test(clientId)) {
      results.push({ item, status: 'fail', message: `${product.id} is not in the shape of a ClientID: 8 to 128 letters, digits, dots, underscores or hyphens (the server refuses to start). Cần làm: nhập lại ClientID do MISA cấp, qua quy trình bí mật.` });
      continue;
    }
    if (clientId === undefined) {
      if (switchRaw === 'on') {
        results.push({ item, status: 'fail', message: `${product.push}=on but ${product.id} is not set: the push is silently off. Cần làm: đặt ${product.id} qua quy trình bí mật, hoặc bỏ ${product.push}.` });
      }
      continue;
    }
    misaConnected = true;
    results.push({
      item,
      status: 'manual',
      message:
        switchRaw === 'on'
          ? `${product.push}=on: vouchers are pushed to MISA ${product.name} for every org that connects it. Confirm the sandbox check (${product.runbook}) is written on ${product.issue} for this deployment before real vouchers go; only the coordinator sets this switch`
          : `${product.id} is set and ${product.push} is not on: no voucher is pushed to MISA ${product.name}. The coordinator turns it on only after the sandbox check (${product.runbook}) is written on ${product.issue}`,
    });
  }
  if (misaConnected) {
    results.push(
      misaCallbackAddress === null
        ? { item: 'MISA callback', status: 'fail', message: 'PUBLIC_URL is unset or not a URL: the callback address MISA must be told cannot be built. Cần làm: đặt PUBLIC_URL là địa chỉ https công khai của Ludy.' }
        : {
            item: 'MISA callback',
            status: 'manual',
            message: `tell MISA the callback address ${misaCallbackAddress} (one route for AMIS and ASP). The callback body carries the ClientID in clear (app_id, also the signing key): never log or capture the body of POST /api/webhooks/misa-amis in the TLS terminator, reverse proxy, load balancer, WAF or ingress access logs, since anyone who reads one logged body can forge callbacks (docs/runbooks/misa-amis-sandbox-check.md, item 16)`,
          },
    );
  }

  // Meta Ads OAuth callback audit (#13206): outputs the exact effective Meta App Dashboard Valid OAuth Redirect URI
  // for `meta_ads` and `metawrite_ads` in either direct self-hosted mode (ADR-0027) or external OAuth Hub mode,
  // matching config.ts startup rules without ever printing any app secret, query parameter, or hub API key.
  const hubUrlRaw = value(env, 'CHANNEL_OAUTH_HUB_URL');
  const hubApiKey = value(env, 'CHANNEL_OAUTH_HUB_API_KEY');
  const hubAppIdRaw = value(env, 'CHANNEL_OAUTH_HUB_APP_ID');
  const hubProviders = new Set(list(value(env, 'CHANNEL_OAUTH_HUB_PROVIDERS')?.toLowerCase(), /,/));
  const safeAppBase = safeOAuthBaseUrl(value(env, 'APP_URL') ?? value(env, 'PUBLIC_URL'), publicDeployment);
  for (const spec of META_ADS_OAUTH_SPECS) {
    const inHub = hubProviders.has(spec.provider);
    const directId = value(env, spec.appId);
    const directSecret = value(env, spec.appSecret);
    const directConfigured = directId !== undefined || directSecret !== undefined;
    if (!inHub && !directConfigured) continue;

    const item = `Meta Ads OAuth (${spec.provider})`;
    if (safeAppBase === null) {
      results.push({
        item,
        status: 'fail',
        message: `APP_URL/PUBLIC_URL is missing or not a clean http(s) base URL (no credentials, query, or fragment): cannot build /channels/oauth/${spec.provider}/callback. Cần làm: đặt APP_URL (hoặc PUBLIC_URL) là địa chỉ https sạch của Ludy.`,
      });
      continue;
    }
    const appCallback = `${safeAppBase}/channels/oauth/${spec.provider}/callback`;

    // config.ts always validates direct Meta App ID/Secret pairs when either var is set, even in hybrid hub mode.
    if (directConfigured) {
      if ((directId === undefined) !== (directSecret === undefined)) {
        results.push({
          item,
          status: 'fail',
          message: `set both ${spec.appId} and ${spec.appSecret}, or neither (the server refuses to start with half a pair). Cần làm: đặt đủ cả hai biến hoặc bỏ cả hai.`,
        });
        continue;
      }
      if (directId !== undefined && !META_APP_ID_SHAPE.test(directId)) {
        results.push({
          item,
          status: 'fail',
          message: `${spec.appId} must be numeric digits (the server refuses to start). Cần làm: nhập lại App ID dạng chữ số từ Meta App Dashboard.`,
        });
        continue;
      }
    }

    if (inHub) {
      if (hubUrlRaw === undefined) {
        results.push({
          item,
          status: 'fail',
          message: `CHANNEL_OAUTH_HUB_PROVIDERS includes ${spec.provider} without CHANNEL_OAUTH_HUB_URL (the server refuses to start). Cần làm: đặt CHANNEL_OAUTH_HUB_URL hoặc bỏ ${spec.provider} khỏi CHANNEL_OAUTH_HUB_PROVIDERS.`,
        });
        continue;
      }
      const hubBase = safeOAuthBaseUrl(hubUrlRaw, publicDeployment);
      if (hubBase === null) {
        results.push({
          item,
          status: 'fail',
          message:
            'CHANNEL_OAUTH_HUB_URL must be a valid https base URL without credentials, query, fragment, or loopback host on a public deployment (the server refuses to start). Cần làm: sửa CHANNEL_OAUTH_HUB_URL về địa chỉ https hợp lệ của OAuth Hub.',
        });
        continue;
      }
      if (hubApiKey === undefined) {
        results.push({
          item,
          status: 'fail',
          message: `CHANNEL_OAUTH_HUB_API_KEY is unset while CHANNEL_OAUTH_HUB_PROVIDERS includes ${spec.provider} (the server refuses to start). Cần làm: đặt CHANNEL_OAUTH_HUB_API_KEY qua quy trình bí mật.`,
        });
        continue;
      }
      if (publicDeployment && (KNOWN_DEFAULTS.has(hubApiKey) || /change-?me/i.test(hubApiKey))) {
        results.push({
          item,
          status: 'fail',
          message: 'CHANNEL_OAUTH_HUB_API_KEY still has a placeholder/sample value on a public deployment (the server refuses to start). Cần làm: thay CHANNEL_OAUTH_HUB_API_KEY bằng khóa thật qua quy trình bí mật.',
        });
        continue;
      }
      if (hubAppIdRaw !== undefined && !OAUTH_HUB_APP_ID_SHAPE.test(hubAppIdRaw)) {
        results.push({
          item,
          status: 'fail',
          message: 'CHANNEL_OAUTH_HUB_APP_ID has an invalid format (the server refuses to start). Cần làm: sửa CHANNEL_OAUTH_HUB_APP_ID chỉ gồm chữ thường, chữ số, dấu gạch ngang hoặc gạch dưới.',
        });
        continue;
      }
      const hubCallback = `${hubBase}/oauth/${spec.hubSlug}/callback`;
      const hybridNote = directConfigured
        ? ` Direct env vars (${spec.appId}/${spec.appSecret}) are also set; OAuth Hub takes precedence.`
        : '';
      results.push({
        item,
        status: 'manual',
        message: `mode=hub: register ${hubCallback} as the Valid OAuth Redirect URI in Meta App Dashboard, and allow return URI ${appCallback} on the OAuth Hub (verify live /oauth/${spec.hubSlug}/connect redirect_uri alignment with tools/deploy/live-preflight.mjs; docs/runbooks/ads-live-check.md).${hybridNote}`,
      });
      continue;
    }

    // Direct self-hosted mode (ADR-0027): no OAuth Hub required.
    results.push({
      item,
      status: 'manual',
      message: `mode=direct (self-hosted): register ${appCallback} as the Valid OAuth Redirect URI in Meta App Dashboard (docs/runbooks/ads-live-check.md)`,
    });
  }

  return results;
}

/** Checks the deployment's settings (the .env docker compose reads, or the environment of a non-compose deploy). */
export function checkEnv(env: Env, now: number = Date.now()): CheckResult[] {
  const results: CheckResult[] = [];
  const add = (item: string, problems: (string | null)[], ok: string) => {
    const found = problems.filter((p): p is string => p !== null);
    if (found.length === 0) results.push({ item, status: 'pass', message: ok });
    else for (const message of found) results.push({ item, status: 'fail', message });
  };

  // TLS: every URL a browser of the partner opens.
  const tls: (string | null)[] = [];
  const publicUrl = value(env, 'PUBLIC_URL');
  tls.push(publicUrl ? httpsProblem('PUBLIC_URL', publicUrl) : 'PUBLIC_URL is unset (docker compose then uses http://localhost:8080)');
  const rawPublicAliases = value(env, 'PUBLIC_URL_ALIASES');
  if (rawPublicAliases) {
    try {
      for (const alias of parsePublicUrlAliases(rawPublicAliases)) tls.push(httpsProblem('PUBLIC_URL_ALIASES', alias));
    } catch (error) {
      tls.push(error instanceof Error ? error.message : String(error));
    }
  }
  const authUrl = value(env, 'PUBLIC_AUTH_URL');
  if (authUrl) tls.push(httpsProblem('PUBLIC_AUTH_URL', authUrl));
  // A split deployment (#2261, #11158) serves the web app from its own origin(s): people open APP_URL or APP_URL_ALIASES.
  const appUrl = value(env, 'APP_URL');
  if (appUrl) tls.push(httpsProblem('APP_URL', appUrl));
  const rawAliases = value(env, 'APP_URL_ALIASES');
  if (rawAliases) {
    try {
      for (const alias of parseAppUrlAliases(rawAliases)) tls.push(httpsProblem('APP_URL_ALIASES', alias));
    } catch {
      // Malformed APP_URL_ALIASES is reported by splitProblem below.
    }
  }
  // Presigned transfers send files from the browser straight to the bucket (S3_PUBLIC_ENDPOINT, else S3_ENDPOINT;
  // AWS S3 itself when both are empty, which is https).
  if (value(env, 'STORAGE') === 's3' && value(env, 'S3_PRESIGNED_URLS') !== 'false') {
    const browserEndpoint = value(env, 'S3_PUBLIC_ENDPOINT') ?? value(env, 'S3_ENDPOINT');
    if (browserEndpoint) tls.push(httpsProblem(value(env, 'S3_PUBLIC_ENDPOINT') ? 'S3_PUBLIC_ENDPOINT' : 'S3_ENDPOINT', browserEndpoint));
  }
  // The kernel serves plain http, so a pilot always has a TLS reverse proxy in front. With TRUSTED_PROXY_HOPS=0 every
  // client then shares the proxy's address and so one email budget (#190): a few refused sign-ups or mistyped
  // addresses from anyone use up the confirmation and recovery emails of everyone for an hour (#564).
  const hops = value(env, 'TRUSTED_PROXY_HOPS');
  if (hops === undefined || !/^[1-5]$/.test(hops)) {
    tls.push(
      `TRUSTED_PROXY_HOPS is ${hops ?? 'unset (0)'}: behind the TLS reverse proxy every client would share its address, and so one email budget and one sign-in rate limit; set it to the number of proxies that append X-Forwarded-For (1 for the Caddy setup in docs/runbooks/provision-pilot.md)`,
    );
  }
  add('TLS', tls, 'PUBLIC_URL and the other browser-facing URLs are https, and TRUSTED_PROXY_HOPS counts the reverse proxy in front');
  if (appUrl !== undefined || rawAliases !== undefined || value(env, 'CORS_ALLOWED_ORIGINS') !== undefined) add('Split app and API', [splitProblem(env, appUrl, publicUrl)], 'the web app calls the API cross-origin and only its own origin is allowed');

  // The settings below guard a deployment other people reach: a loopback or unset PUBLIC_URL is a local run, and TLS
  // above already fails it.
  const publicDeployment = publicUrl !== undefined && URL.canParse(publicUrl) && !isLocalHost(new URL(publicUrl).hostname);
  if (publicDeployment) {
    const modulesSummary = `LUDY_MODULES=${list(value(env, 'LUDY_MODULES')?.toLowerCase(), /,/).join(',')}: only those modules run (kernel is always on)`;
    add('Roles', [rolesProblem(env)], 'the API and the worker run as separate processes (api and worker), not as the all-in-one role');
    add('Modules', [modulesProblem(env)], modulesSummary);
    add('Transcription price', [transcribePriceProblem(env)], value(env, 'MEETINGS_TRANSCRIBE') === 'on' ? 'AI_PRICE_AUDIO_PER_MIN is set, so the AI budget counts transcription' : 'transcription is off');
    const transcribeBase = value(env, 'TRANSCRIBE_BASE_URL');
    add(
      'Transcription provider',
      transcribeProviderProblems(env),
      value(env, 'MEETINGS_TRANSCRIBE') === 'on'
        ? `TRANSCRIBE_BASE_URL (${transcribeBase !== undefined && URL.canParse(transcribeBase) ? new URL(transcribeBase).origin : 'unset'}) and TRANSCRIBE_MODEL are set, so transcription can start`
        : 'transcription is off',
    );
    add('AI cost cap', [aiCostProblem(env)], value(env, 'AI_API_KEY') === undefined ? 'no AI key is set: no AI call is made' : 'AI_PRICE_* is set, so ORG_LIMIT_AI_COST_PER_DAY counts the AI cost');
    add(
      'AI image price',
      [imagePriceProblem(env)],
      value(env, 'AI_IMAGE_MODEL') === undefined ? 'no AI image model is set: template banners are used' : 'AI_PRICE_IMAGE is set, so the AI budget counts image generation',
    );
  }

  // Secrets: none left at a value this public repository ships.
  const secrets: (string | null)[] = REQUIRED_SECRETS.map((name) => {
    const minLen = name === 'AUTH_JWT_SECRET' ? MIN_TOKEN_SECRET_LENGTH : name === 'EXPORT_ENCRYPTION_KEY' ? 0 : MIN_PASSWORD_LENGTH;
    return secretProblem(name, value(env, name), minLen);
  });
  const exportKey = value(env, 'EXPORT_ENCRYPTION_KEY');
  if (exportKey && !KNOWN_DEFAULTS.has(exportKey)) {
    try {
      parseExportKey(exportKey);
    } catch {
      secrets.push('EXPORT_ENCRYPTION_KEY is not 32 bytes as base64 or hex (openssl rand -base64 32)');
    }
  }
  const tryDecodeKey = (raw: string | undefined): Buffer | null => {
    if (!raw) return null;
    try {
      return parseUnsubscribeKey(raw);
    } catch {
      return null;
    }
  };
  const tryDecodeContextKey = (raw: string | undefined): Buffer | null => {
    if (!raw) return null;
    try {
      return contextTokenKeyBytes(raw);
    } catch {
      return null;
    }
  };
  const checkSeparateUnsubKey = (raw: string, decoded: Buffer, label: string) => {
    for (const [otherName, otherVal] of [
      ['EXPORT_ENCRYPTION_KEY', value(env, 'EXPORT_ENCRYPTION_KEY')],
      ['CREDENTIAL_KEY', value(env, 'CREDENTIAL_KEY')],
      ['LUDY_CONTEXT_TOKEN_KEY', value(env, 'LUDY_CONTEXT_TOKEN_KEY')],
      ['AUTH_JWT_SECRET', value(env, 'AUTH_JWT_SECRET')],
      ['INBOUND_SECRET', value(env, 'INBOUND_SECRET')],
    ] as const) {
      if (!otherVal) continue;
      const otherBytes = otherName === 'LUDY_CONTEXT_TOKEN_KEY' ? tryDecodeContextKey(otherVal) : tryDecodeKey(otherVal);
      if (raw.trim() === otherVal.trim() || (otherBytes !== null && decoded.equals(otherBytes))) {
        secrets.push(`${label} must be separate from ${otherName}`);
      }
    }
  };
  const unsubKey = value(env, 'EMAIL_UNSUBSCRIBE_KEY');
  const unsubKeyFile = value(env, 'EMAIL_UNSUBSCRIBE_KEY_FILE');
  const unsubPrev = value(env, 'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS');
  const enabledModules = new Set(list(value(env, 'LUDY_MODULES')?.toLowerCase(), /,/).filter((m) => m !== ''));
  if (publicDeployment && enabledModules.has('email') && !unsubKey && !unsubKeyFile) {
    secrets.push('EMAIL_UNSUBSCRIBE_KEY (or EMAIL_UNSUBSCRIBE_KEY_FILE) is required on a public deployment when LUDY_MODULES includes email');
  }
  if (unsubKey !== undefined) {
    if (KNOWN_DEFAULTS.has(unsubKey) || /change-?me/i.test(unsubKey)) {
      secrets.push('EMAIL_UNSUBSCRIBE_KEY still has a sample value');
    } else {
      try {
        const parsedCurrent = parseUnsubscribeKey(unsubKey);
        checkSeparateUnsubKey(unsubKey, parsedCurrent, 'EMAIL_UNSUBSCRIBE_KEY');
      } catch {
        secrets.push('EMAIL_UNSUBSCRIBE_KEY is not 32 bytes as base64 or hex (openssl rand -base64 32)');
      }
    }
  }
  if (unsubPrev !== undefined) {
    if (!unsubKey && !unsubKeyFile) secrets.push('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is set without EMAIL_UNSUBSCRIBE_KEY or EMAIL_UNSUBSCRIBE_KEY_FILE');
    const prevParts = unsubPrev.split(',').map((part) => part.trim()).filter((part) => part !== '');
    if (prevParts.length === 0) {
      secrets.push('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is empty');
    } else {
      for (const part of prevParts) {
        if (KNOWN_DEFAULTS.has(part) || /change-?me/i.test(part)) {
          secrets.push('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS still has a sample value');
        } else {
          try {
            const parsedPrev = parseUnsubscribeKey(part);
            checkSeparateUnsubKey(part, parsedPrev, 'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS');
            if (unsubKey) {
              try {
                if (parsedPrev.equals(parseUnsubscribeKey(unsubKey))) {
                  secrets.push('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS contains EMAIL_UNSUBSCRIBE_KEY: remove it once rotation overlap ends');
                }
              } catch {
                // Current key invalid, reported above.
              }
            }
          } catch {
            secrets.push('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is not 32 bytes as base64 or hex (openssl rand -base64 32)');
          }
        }
      }
    }
  }
  if (value(env, 'INBOUND_DOMAIN')) secrets.push(secretProblem('INBOUND_SECRET', value(env, 'INBOUND_SECRET'), MIN_TOKEN_SECRET_LENGTH));
  // The previous inbound secret of a rotation (#1214), under the current one's rules, and never the same value. Its
  // value is never printed.
  const inboundPrevious = value(env, 'INBOUND_SECRET_PREVIOUS');
  if (inboundPrevious !== undefined) {
    secrets.push(secretProblem('INBOUND_SECRET_PREVIOUS', inboundPrevious, MIN_TOKEN_SECRET_LENGTH));
    // The kernel refuses to start on either (config.ts).
    if (value(env, 'INBOUND_SECRET') === undefined) secrets.push('INBOUND_SECRET_PREVIOUS is set without INBOUND_SECRET');
    else if (inboundPrevious === value(env, 'INBOUND_SECRET')) secrets.push('INBOUND_SECRET_PREVIOUS is the same as INBOUND_SECRET');
  }
  // Optional secrets: only a shipped sample value is wrong.
  for (const name of ['INBOUND_SECRET', 'S3_SECRET_ACCESS_KEY', 'SMTP_PASS', 'RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET', 'SES_SECRET_ACCESS_KEY', 'POSTMARK_SERVER_TOKEN', 'POSTMARK_WEBHOOK_SECRET', 'POSTMARK_WEBHOOK_BASIC_PASS', 'AI_API_KEY', 'TRANSCRIBE_API_KEY', 'CREDENTIAL_KEY', 'CREDENTIAL_KEY_PREVIOUS', 'CHANNEL_META_APP_SECRET', 'CHANNEL_META_APP_SECRET_PREVIOUS', 'MISA_AMIS_CLIENT_ID', 'MISA_ASP_CLIENT_ID', 'CHANNEL_INSTAGRAM_APP_SECRET', 'CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS', 'CHANNEL_META_WEBHOOK_VERIFY_TOKEN', 'CHANNEL_META_ADS_APP_SECRET', 'CHANNEL_META_ADS_APP_SECRET_PREVIOUS', 'CHANNEL_META_ADS_WRITE_APP_SECRET', 'CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS', 'CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET', 'CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN', 'CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET', 'CHANNEL_X_ADS_WRITE_CLIENT_SECRET', 'CHANNEL_OAUTH_HUB_API_KEY', 'CHANNEL_ZALO_APP_SECRET', 'CHANNEL_ZALO_OA_SECRET_KEY', 'CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS', 'CHANNEL_WHATSAPP_APP_SECRET', 'CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS', 'CHANNEL_WHATSAPP_VERIFY_TOKEN', 'CHANNEL_THREADS_APP_SECRET', 'CHANNEL_THREADS_APP_SECRET_PREVIOUS', 'CHANNEL_LINKEDIN_CLIENT_SECRET', 'CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET', 'CHANNEL_GOOGLE_CLIENT_SECRET', 'CHANNEL_TIKTOK_CLIENT_SECRET', 'CHANNEL_X_CLIENT_SECRET', 'CHANNEL_PINTEREST_APP_SECRET', 'MARKETPLACE_LAZADA_APP_SECRET', 'MARKETPLACE_TIKTOK_APP_KEY', 'MARKETPLACE_TIKTOK_APP_SECRET', 'MARKETPLACE_SHOPEE_PARTNER_KEY', 'MEDIA_PEXELS_API_KEY', 'VAPID_PRIVATE_KEY']) {
    if (name === 'INBOUND_SECRET' && value(env, 'INBOUND_DOMAIN')) continue;
    const secret = value(env, name);
    if (secret && (KNOWN_DEFAULTS.has(secret) || /change-?me/i.test(secret))) secrets.push(`${name} still has a sample value`);
  }
  // The credential keys (ADR-0025): a key that does not parse stops the API and the worker; the ids of those that do
  // name what the worker opens, for the manual line below (#1888).
  // Without CREDENTIAL_KEY the current key is the key file's, which the preflight does not read.
  const credentialKeys: string[] = value(env, 'CREDENTIAL_KEY') ? [] : ['the key in CREDENTIAL_KEY_FILE (docker compose: /data/keys/credential.key on the keys volume)'];
  for (const name of ['CREDENTIAL_KEY', 'CREDENTIAL_KEY_PREVIOUS']) {
    const key = value(env, name);
    // A sample value is failed above, as for every optional secret.
    if (!key || KNOWN_DEFAULTS.has(key) || /change-?me/i.test(key)) continue;
    try {
      credentialKeys.push(`${name} (${parseVaultKey(key).id})`);
    } catch {
      secrets.push(`${name} is not a 32-byte key as base64 or 64 hex characters (openssl rand -base64 32)`);
    }
  }
  add('Secrets', secrets, 'the database passwords, AUTH_JWT_SECRET and EXPORT_ENCRYPTION_KEY are set, and no secret is a shipped sample value');

  // Email confirmation and MFA step-up. docker-compose.yml falls back to AUTH_AUTOCONFIRM=true, so it must be set.
  // A provider of the deployment's own (no bundled Supabase Auth, #2704): sign-up there is not Ludy's to close; what Ludy can
  // limit is who may use this deployment, AUTH_ALLOWED_EMAILS.
  // The upstream line must be present and empty: an absent line is compose's default, the bundled Supabase Auth.
  const ownProvider = env['AUTH_UPSTREAM_URL'] !== undefined && env['AUTH_UPSTREAM_URL'].trim() === '' && value(env, 'PUBLIC_AUTH_URL') !== undefined;
  const mailProvider = value(env, 'MAIL_PROVIDER') ?? 'smtp';
  const auth: (string | null)[] = [];
  const autoconfirm = value(env, 'AUTH_AUTOCONFIRM');
  if (autoconfirm !== 'false') {
    auth.push(
      autoconfirm === undefined
        ? 'AUTH_AUTOCONFIRM is unset: docker compose then skips email confirmation (true); set AUTH_AUTOCONFIRM=false'
        : `AUTH_AUTOCONFIRM=${autoconfirm}: anyone can claim any email address; set AUTH_AUTOCONFIRM=false`,
    );
  }
  const smtpHost = value(env, 'SMTP_HOST');
  if ((!ownProvider || mailProvider === 'smtp') && (!smtpHost || ['smtp.example.com', 'mailpit', 'mailhog'].includes(smtpHost) || isLocalHost(smtpHost))) {
    auth.push(
      mailProvider === 'ses'
        ? `SMTP_HOST is ${smtpHost ?? 'unset (docker compose then uses the local Mailpit)'}: bundled Supabase Auth still sends confirmation and recovery emails over SMTP even when MAIL_PROVIDER=ses; set SMTP_HOST to Amazon SES SMTP (for example email-smtp.${value(env, 'SES_REGION') ?? 'ap-southeast-1'}.amazonaws.com)`
        : mailProvider === 'postmark'
          ? `SMTP_HOST is ${smtpHost ?? 'unset (docker compose then uses the local Mailpit)'}: bundled Supabase Auth still sends confirmation and recovery emails over SMTP even when MAIL_PROVIDER=postmark; set SMTP_HOST to Postmark SMTP (smtp.postmarkapp.com)`
          : `SMTP_HOST is ${smtpHost ?? 'unset (docker compose then uses the local Mailpit)'}: with confirmations on, set a real SMTP server or nobody can confirm an email`,
    );
  }
  if (!ownProvider && smtpHost && /^email-smtp\.[a-z0-9-]+\.amazonaws\.com$/i.test(smtpHost)) {
    if (!value(env, 'SMTP_USER') || !value(env, 'SMTP_PASS')) {
      auth.push(`SMTP_HOST=${smtpHost} uses Amazon SES SMTP for bundled Supabase Auth, so SMTP_USER and SMTP_PASS (from SES SMTP credentials) must both be set`);
    }
    const smtpPort = value(env, 'SMTP_PORT');
    if (!smtpPort || !SES_SMTP_PORTS.has(smtpPort)) {
      auth.push(
        `SMTP_HOST=${smtpHost} uses Amazon SES SMTP for bundled Supabase Auth, so SMTP_PORT must be explicitly set to a valid SES SMTP port (25, 465, 587, 2465, or 2587; docker compose defaults to 1025)`,
      );
    }
  }
  if (!ownProvider && smtpHost && /^smtp(?:-broadcast)?\.postmarkapp\.com$/i.test(smtpHost)) {
    if (!value(env, 'SMTP_USER') || !value(env, 'SMTP_PASS')) {
      auth.push(`SMTP_HOST=${smtpHost} uses Postmark SMTP for bundled Supabase Auth, so SMTP_USER and SMTP_PASS (Postmark Server API Token) must both be set`);
    }
    const smtpPort = value(env, 'SMTP_PORT');
    if (!smtpPort || !POSTMARK_SMTP_PORTS.has(smtpPort)) {
      auth.push(
        `SMTP_HOST=${smtpHost} uses Postmark SMTP for bundled Supabase Auth, so SMTP_PORT must be explicitly set to a valid Postmark SMTP port (25, 2525, or 587; docker compose defaults to 1025)`,
      );
    }
  }
  const rawSmtpFrom = value(env, 'SMTP_FROM');
  if (!ownProvider && rawSmtpFrom && (rawSmtpFrom.includes('<') || rawSmtpFrom.includes('>'))) {
    auth.push('SMTP_FROM must be a bare email address (for example noreply@example.com): bundled Supabase Auth already adds GOTRUE_SMTP_SENDER_NAME (BRAND_NAME)');
  }
  const stepUp = value(env, 'AUTH_STEP_UP');
  if (stepUp !== undefined && stepUp !== 'required') auth.push(`AUTH_STEP_UP=${stepUp}: approvals and member changes must need MFA; set AUTH_STEP_UP=required`);
  add('Email confirmation and MFA step-up', auth, 'AUTH_AUTOCONFIRM=false with an SMTP server, and AUTH_STEP_UP=required');

  // Outbound mail provider checks for HTTP providers (Resend / Amazon SES v2 / Postmark).
  if (mailProvider === 'ses') {
    const sesProblems: (string | null)[] = [];
    const sesRegion = value(env, 'SES_REGION');
    if (!sesRegion) sesProblems.push('MAIL_PROVIDER=ses needs SES_REGION (for example ap-southeast-1)');
    else if (!SES_REGION_PATTERN.test(sesRegion)) sesProblems.push('SES_REGION is not a valid AWS region (for example ap-southeast-1)');
    if (!value(env, 'SES_ACCESS_KEY_ID')) sesProblems.push('MAIL_PROVIDER=ses needs SES_ACCESS_KEY_ID');
    if (!value(env, 'SES_SECRET_ACCESS_KEY')) sesProblems.push('MAIL_PROVIDER=ses needs SES_SECRET_ACCESS_KEY');
    const bareSmtpFrom = rawSmtpFrom ? (/<([^<>\s]+)>/.exec(rawSmtpFrom)?.[1] ?? rawSmtpFrom).trim().toLowerCase() : '';
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(bareSmtpFrom) || bareSmtpFrom.endsWith('.local')) {
      sesProblems.push('MAIL_PROVIDER=ses needs SMTP_FROM set to a sender address on a domain verified in Amazon SES');
    }
    const configurationSet = value(env, 'SES_CONFIGURATION_SET');
    if (configurationSet && !SES_CONFIGURATION_SET_PATTERN.test(configurationSet)) {
      sesProblems.push('SES_CONFIGURATION_SET is invalid (at most 64 letters, digits, - and _)');
    }
    const snsTopicArn = value(env, 'SES_SNS_TOPIC_ARN');
    if (snsTopicArn) {
      if (!SES_SNS_TOPIC_ARN_PATTERN.test(snsTopicArn)) {
        sesProblems.push('SES_SNS_TOPIC_ARN is not a valid Amazon SNS topic ARN (arn:aws:sns:<region>:<account>:<topic>)');
      } else if (sesRegion && SES_REGION_PATTERN.test(sesRegion)) {
        const snsRegion = snsTopicArn.split(':')[3];
        if (snsRegion && snsRegion !== sesRegion) {
          sesProblems.push(`SES_SNS_TOPIC_ARN region (${snsRegion}) must match SES_REGION (${sesRegion})`);
        }
      }
    }
    add(
      'Outbound mail',
      sesProblems,
      snsTopicArn
        ? configurationSet
          ? `MAIL_PROVIDER=ses (${sesRegion ?? '?'}) with SNS delivery webhooks (configuration set ${configurationSet})`
          : `MAIL_PROVIDER=ses (${sesRegion ?? '?'}) with SES_SNS_TOPIC_ARN configured (set SES_CONFIGURATION_SET unless a default configuration set is assigned on the verified SES identity)`
        : `MAIL_PROVIDER=ses (${sesRegion ?? '?'})`,
    );
  } else if (mailProvider === 'resend') {
    const resendProblems: (string | null)[] = [];
    if (!value(env, 'RESEND_API_KEY')) resendProblems.push('MAIL_PROVIDER=resend needs RESEND_API_KEY');
    if (!value(env, 'SMTP_FROM')) resendProblems.push('MAIL_PROVIDER=resend needs SMTP_FROM on a domain verified at Resend');
    add('Outbound mail', resendProblems, 'MAIL_PROVIDER=resend');
  } else if (mailProvider === 'postmark') {
    const postmarkProblems: (string | null)[] = [];
    const serverToken = value(env, 'POSTMARK_SERVER_TOKEN');
    if (!serverToken) postmarkProblems.push('MAIL_PROVIDER=postmark needs POSTMARK_SERVER_TOKEN');
    else if (!/^[\x21-\x7e]{1,256}$/.test(serverToken)) postmarkProblems.push('POSTMARK_SERVER_TOKEN must be printable ASCII without whitespace');
    const bareSmtpFrom = rawSmtpFrom ? (/<([^<>\s]+)>/.exec(rawSmtpFrom)?.[1] ?? rawSmtpFrom).trim().toLowerCase() : '';
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(bareSmtpFrom) || bareSmtpFrom.endsWith('.local')) {
      postmarkProblems.push('MAIL_PROVIDER=postmark needs SMTP_FROM set to a sender address on a domain verified in Postmark');
    }
    const stream = value(env, 'POSTMARK_MESSAGE_STREAM');
    if (stream && !POSTMARK_MESSAGE_STREAM_PATTERN.test(stream)) {
      postmarkProblems.push('POSTMARK_MESSAGE_STREAM is invalid (letters, digits, ., - and _, at most 64 characters)');
    }
    const broadcastStream = value(env, 'POSTMARK_BROADCAST_MESSAGE_STREAM');
    if (broadcastStream && !POSTMARK_MESSAGE_STREAM_PATTERN.test(broadcastStream)) {
      postmarkProblems.push('POSTMARK_BROADCAST_MESSAGE_STREAM is invalid (letters, digits, ., - and _, at most 64 characters)');
    }
    const webhookSecret = value(env, 'POSTMARK_WEBHOOK_SECRET');
    if (webhookSecret && !/^[\x21-\x7e]{16,256}$/.test(webhookSecret)) {
      postmarkProblems.push('POSTMARK_WEBHOOK_SECRET must be 16 to 256 printable ASCII characters without whitespace');
    }
    const basicUser = value(env, 'POSTMARK_WEBHOOK_BASIC_USER');
    const basicPass = value(env, 'POSTMARK_WEBHOOK_BASIC_PASS');
    if (Boolean(basicUser) !== Boolean(basicPass)) {
      postmarkProblems.push('set both POSTMARK_WEBHOOK_BASIC_USER and POSTMARK_WEBHOOK_BASIC_PASS, or neither');
    }
    if (basicUser && !/^[\x21-\x39\x3b-\x7e]{1,128}$/.test(basicUser)) {
      postmarkProblems.push('POSTMARK_WEBHOOK_BASIC_USER must be 1 to 128 printable ASCII characters without whitespace or colons');
    }
    if (basicPass && !/^[\x21-\x7e]{16,256}$/.test(basicPass)) {
      postmarkProblems.push('POSTMARK_WEBHOOK_BASIC_PASS must be 16 to 256 printable ASCII characters without whitespace');
    }
    const hasPostmarkWebhook = Boolean(webhookSecret) || Boolean(basicUser && basicPass);
    add(
      'Outbound mail',
      postmarkProblems,
      hasPostmarkWebhook
        ? `MAIL_PROVIDER=postmark${stream ? ` (stream ${stream})` : ''} with authenticated webhooks`
        : `MAIL_PROVIDER=postmark${stream ? ` (stream ${stream})` : ''}`,
    );
  } else if (mailProvider !== 'smtp') {
    add('Outbound mail', [`MAIL_PROVIDER=${mailProvider} is unknown (expected smtp, resend, ses or postmark)`], 'MAIL_PROVIDER=smtp');
  }

  // Ads live launch (ADR-0043, #2296 W2-3): with ADS_LIVE_LAUNCH on the worker creates campaign objects at Meta (every one paused). That is for the owner's own live
  // check, not for a deployment others reach, until the activation, the pause on switch-off (W2-4) and the live-check runbook (W2-5) are built. The kernel's own
  // config refuses it on a public PUBLIC_URL too, but this check reads the raw environment, so it says so itself.
  const liveLaunch = value(env, 'ADS_LIVE_LAUNCH');
  add(
    'Ads live launch off',
    liveLaunch === 'true' ? ['ADS_LIVE_LAUNCH=true lets the worker create campaign objects at Meta and switch them on, which spends real money; it is for the owner\'s own live check only, until the live-check runbook is done and the owner has approved the production step list: set ADS_LIVE_LAUNCH=false'] : [],
    'ADS_LIVE_LAUNCH is off (the default)',
  );

  // Sign-up closed (the bundled Supabase Auth refuses new accounts, GOTRUE_DISABLE_SIGNUP), or limited by the kernel's
  // /auth/v1 proxy to invited emails or allowed domains (AUTH_SIGNUP_POLICY, #350).
  const signup = value(env, 'AUTH_DISABLE_SIGNUP');
  const policy = value(env, 'AUTH_SIGNUP_POLICY');
  const domains = value(env, 'AUTH_SIGNUP_ALLOWED_DOMAINS');
  const restricted = policy === 'invite_only' || (policy === 'allowlist' && domains !== undefined);
  // An empty parse (`, ,`) lists nobody: the kernel refuses it at boot, and this check does not count it as a limit.
  const allowed = parseAllowedEmails(value(env, 'AUTH_ALLOWED_EMAILS') ?? '').entries.length > 0;
  add(
    'Sign-up limited',
    [
      signup === 'true' || restricted || (ownProvider && allowed)
        ? null
        : `AUTH_DISABLE_SIGNUP is ${signup ?? 'unset'} and AUTH_SIGNUP_POLICY is ${policy ?? 'unset'}${policy === 'allowlist' ? ' without AUTH_SIGNUP_ALLOWED_DOMAINS' : ''}: anyone who reaches PUBLIC_URL can create an account; set AUTH_SIGNUP_POLICY=invite_only, or AUTH_DISABLE_SIGNUP=true once the partner's accounts exist (docs/runbooks/pilot-readiness.md)`,
    ],
    signup === 'true'
      ? 'AUTH_DISABLE_SIGNUP=true: Supabase Auth creates no new accounts'
      : ownProvider && allowed && !restricted
        ? 'AUTH_ALLOWED_EMAILS: Ludy refuses every address that is not listed'
        : `AUTH_SIGNUP_POLICY=${policy}: Ludy forwards only sign-ups it admits`,
  );

  // Alerts (M1-9, issue #309): the prober posts to a channel the owner reads, and it runs.
  const alerts: (string | null)[] = [];
  const webhook = value(env, 'ALERT_WEBHOOK_URL');
  alerts.push(
    webhook
      ? secretUrlProblem('ALERT_WEBHOOK_URL', webhook)
      : 'ALERT_WEBHOOK_URL is unset: the prober prints alerts to its own log, where nobody reads them; set a Telegram or Slack webhook the owner reads (docs/runbooks/alerts.md)',
  );
  const heartbeat = value(env, 'PROBER_HEARTBEAT_URL');
  if (heartbeat) alerts.push(secretUrlProblem('PROBER_HEARTBEAT_URL', heartbeat));
  // The prober's own rules (a Telegram webhook needs the chat id, limits are whole numbers), once the URLs are sound.
  if (!alerts.some((p) => p !== null)) {
    try {
      let prober = loadProberConfig({ ...env });
      // The shared .env holds the worker's S3 key, which Compose never passes to the prober. A refusal over that key is the
      // .env's, not the prober's: read the prober again as Compose runs it, without the key, so a prober with no key of its
      // own and no opt-in to the default credential chain (#2098) is reported rather than hidden behind the worker's key.
      // A prober key that is the worker's key is still reported (read with the worker's key in sight).
      if (prober.archiveMarker && 'error' in prober.archiveMarker && prober.archiveMarker.workerKey) {
        prober = loadProberConfig({ ...env, S3_ACCESS_KEY_ID: undefined, S3_SECRET_ACCESS_KEY: undefined });
      }
      // A setting the marker check cannot use disables only that check (#2094), so the load no longer throws: say so here.
      if (prober.archiveMarker && 'error' in prober.archiveMarker) {
        alerts.push(`the prober would not check the WORM verification marker: ${prober.archiveMarker.error} (docs/runbooks/worm-archive.md)`);
      }
    } catch (error) {
      alerts.push(error instanceof Error ? error.message : String(error));
    }
  }
  const proberProfile = (value(env, 'COMPOSE_PROFILES') ?? '').split(',').some((p) => p.trim() === 'prober');
  // The message is built before the problems are known: never parse a webhook that may not be a URL.
  const webhookHost = webhook && URL.canParse(webhook) ? new URL(webhook).host : 'the webhook';
  add('Alerts', alerts, `alerts go to ${webhookHost}${proberProfile ? ', from the prober the compose profile starts' : ''}`);

  // Backups (M1-7, issues #307 and #351): copied to a second location, over https, apart from the files bucket.
  const backups: (string | null)[] = [];
  const backupEndpoint = value(env, 'BACKUP_S3_ENDPOINT');
  const backupBucket = value(env, 'BACKUP_S3_BUCKET');
  if (!backupEndpoint) {
    backups.push("BACKUP_S3_ENDPOINT is unset: the nightly backups stay on the server's own disk, which is not a backup; set a bucket at another provider or account (docs/runbooks/backup-and-restore.md)");
  } else if (!URL.canParse(backupEndpoint)) {
    backups.push('BACKUP_S3_ENDPOINT is not a URL');
  } else {
    const url = new URL(backupEndpoint);
    if (url.protocol !== 'https:') backups.push(`BACKUP_S3_ENDPOINT is ${url.origin}: the backups and their keys would travel in the clear; use https`);
    else if (isLocalHost(url.hostname)) backups.push(`BACKUP_S3_ENDPOINT is ${url.origin}: a bucket on this server is not a second location`);
    for (const name of ['BACKUP_S3_BUCKET', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY']) {
      if (!value(env, name)) backups.push(`${name} is unset: backup.sh needs it with BACKUP_S3_ENDPOINT`);
    }
    const filesEndpoint = value(env, 'S3_ENDPOINT') ?? 'https://s3.amazonaws.com';
    if (value(env, 'STORAGE') === 's3' && backupBucket === value(env, 'S3_BUCKET') && URL.canParse(filesEndpoint) && new URL(filesEndpoint).host === url.host) {
      backups.push('BACKUP_S3_BUCKET is the files bucket itself: one incident would take both; use another provider or account');
    }
  }
  const backupKey = value(env, 'BACKUP_ENCRYPTION_KEY');
  if (backupKey) {
    try {
      const parsed = parseExportKey(backupKey);
      let sameAsExport = false;
      try {
        sameAsExport = exportKey !== undefined && parseExportKey(exportKey).equals(parsed);
      } catch {
        // An invalid export key is reported under Secrets.
      }
      if (sameAsExport) backups.push('BACKUP_ENCRYPTION_KEY is EXPORT_ENCRYPTION_KEY: give each its own key (openssl rand -base64 32)');
    } catch {
      backups.push('BACKUP_ENCRYPTION_KEY is not 32 bytes as base64 or hex (openssl rand -base64 32)');
    }
  } else if (publicDeployment) {
    backups.push('BACKUP_ENCRYPTION_KEY is unset: whoever can read the backup bucket can read the books; set a key of its own, kept apart from the bucket (openssl rand -base64 32, docs/runbooks/backup-and-restore.md)');
  }
  const backupHeartbeat = value(env, 'BACKUP_HEARTBEAT_URL');
  if (backupHeartbeat) backups.push(secretUrlProblem('BACKUP_HEARTBEAT_URL', backupHeartbeat));
  const backupHost = backupEndpoint && URL.canParse(backupEndpoint) ? new URL(backupEndpoint).host : 'the bucket';
  add('Backups', backups, `backups go to ${backupHost}, bucket ${backupBucket ?? '?'}, ${backupKey ? 'sealed with BACKUP_ENCRYPTION_KEY' : 'not sealed'}`);

  results.push(
    {
      item: 'Alerts',
      status: 'manual',
      message:
        'an outside monitor requests PUBLIC_URL/healthz every 5 minutes and pages the owner, and the test alert (pnpm alert:test) reached the phone (docs/runbooks/alerts.md)',
    },
    ...(proberProfile
      ? []
      : [{ item: 'Alerts', status: 'manual' as const, message: 'COMPOSE_PROFILES does not include prober: confirm a cron job runs the prober every 5 minutes (README, "Monitoring and alerts")' }]),
    ...(heartbeat
      ? []
      : [
          {
            item: 'Alerts',
            status: 'manual' as const,
            message: 'PROBER_HEARTBEAT_URL is unset: nothing pages the owner when the prober itself stops or cannot deliver; set it (docs/runbooks/alerts.md) or accept that',
          },
        ]),
    // The worker on the SDK's default credential chain (no S3_ACCESS_KEY_ID) and the prober opted in to the same chain
    // (#2109): on one host that almost certainly means the prober runs under the worker's role, which writes the archive.
    // Not beside a failure of those settings, nor when the prober has a pair of its own (both are reported on their own).
    ...(!alerts.some((problem) => problem !== null) &&
    value(env, 'ARCHIVE_STORE') === 's3' &&
    value(env, 'S3_ACCESS_KEY_ID') === undefined &&
    value(env, 'PROBER_ARCHIVE_S3_DEFAULT_CHAIN') === 'true' &&
    value(env, 'PROBER_ARCHIVE_S3_ACCESS_KEY_ID') === undefined &&
    value(env, 'PROBER_ARCHIVE_S3_SECRET_ACCESS_KEY') === undefined
      ? [
          {
            item: 'Alerts',
            status: 'manual' as const,
            message:
              "ARCHIVE_STORE=s3 with no S3_ACCESS_KEY_ID (the worker reads and writes the archive on the SDK's default credential chain) and PROBER_ARCHIVE_S3_DEFAULT_CHAIN=true: " +
              "on one host the prober then runs under the worker's role, which writes. Confirm the prober's role only reads the archive bucket, or give it a read-only PROBER_ARCHIVE_S3_* key pair (docs/runbooks/worm-archive.md)",
          },
        ]
      : []),
    // Without json lines no log line names its request or org, so "the upload failed at 10:42" cannot be traced (#2175).
    ...(publicDeployment && value(env, 'LOG_FORMAT') !== 'json'
      ? [
          {
            item: 'Logs',
            status: 'manual' as const,
            message:
              'LOG_FORMAT is not json: set LOG_FORMAT=json so every log line is one JSON object with its request id (the x-request-id answer header) and org id, then find a request with docker compose logs api | grep <request id> (docs/runbooks/observability.md)',
          },
        ]
      : []),
    // A rotation of the inbound secret left half done keeps the old value working (#1214).
    ...(inboundPrevious === undefined
      ? []
      : [
          {
            item: 'Secrets',
            status: 'manual' as const,
            message:
              'INBOUND_SECRET_PREVIOUS is set: an inbound secret rotation is under way and the old value is still accepted; once the mail worker sends the new INBOUND_SECRET, remove it and restart (docs/runbooks/secret-rotation.md, section 2)',
          },
        ]),
    ...(unsubPrev === undefined
      ? []
      : [
          {
            item: 'Email unsubscribe key rotation',
            status: 'manual' as const,
            message:
              'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is set: an unsubscribe HMAC key rotation is under way; keep the previous key for at least 12 months so already-sent marketing unsubscribe links keep verifying, then remove it',
          },
        ]),
    // A rotation of the Zalo OA secret key left half done: the previous key is still accepted, and a leaked one must never be (#2348).
    ...(value(env, 'CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS')
      ? [
          {
            item: 'Zalo OA key rotation',
            status: 'manual' as const,
            message:
              'CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS is set, so notices signed with the old key are still accepted: remove it and restart once the rotation is done (minutes after Zalo starts signing with the new key); never put a leaked key there (docs/runbooks/zalo-conversations-live-check.md, section 0)',
          },
        ]
      : []),
    // A rotation of one or more Meta app secrets under way: the previous secret is still accepted for webhook/deletion signatures (unless cut over or expired) and pre-rotation data deletion matching (#2307, #2776, #5969, #6020).
    ...(() => {
      const items: Array<{ item: string; status: 'fail' | 'manual'; message: string }> = [];
      const sanitized: Record<string, string | undefined> = {
        CHANNEL_META_APP_ID: value(env, 'CHANNEL_META_APP_ID'),
        CHANNEL_META_APP_SECRET: value(env, 'CHANNEL_META_APP_SECRET'),
        CHANNEL_INSTAGRAM_APP_ID: value(env, 'CHANNEL_INSTAGRAM_APP_ID'),
        CHANNEL_INSTAGRAM_APP_SECRET: value(env, 'CHANNEL_INSTAGRAM_APP_SECRET'),
        CHANNEL_THREADS_APP_ID: value(env, 'CHANNEL_THREADS_APP_ID'),
        CHANNEL_META_ADS_APP_ID: value(env, 'CHANNEL_META_ADS_APP_ID'),
        CHANNEL_META_ADS_WRITE_APP_ID: value(env, 'CHANNEL_META_ADS_WRITE_APP_ID'),
      };
      const validateBooleanSetting = (name: string, item: string) => {
        const raw = value(env, name);
        if (raw === undefined || raw === 'true' || raw === 'false') {
          sanitized[name] = raw;
          return;
        }
        items.push({
          item,
          status: 'fail',
          message: `${name} has an invalid value (expected true, false, or unset): loadConfig refuses to start`,
        });
      };
      const validateUntilSetting = (name: string, item: string) => {
        const raw = value(env, name);
        if (raw === undefined || parseMetaPreviousUntilMs(raw) !== null) {
          sanitized[name] = raw;
          return;
        }
        items.push({
          item,
          status: 'fail',
          message: `${name} has an invalid value (expected ISO 8601 date and time with timezone offset, or unset): loadConfig refuses to start`,
        });
      };

      validateBooleanSetting('CHANNEL_META_PREVIOUS_SIGNATURES', 'Meta app secret rotation');
      validateUntilSetting('CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL', 'Meta app secret rotation');
      for (const spec of META_PREVIOUS_APP_SPECS) {
        const item = spec.key === 'whatsapp' ? 'WhatsApp app secret rotation' : 'Meta app secret rotation';
        validateBooleanSetting(`${spec.envPrefix}_PREVIOUS_SIGNATURES`, item);
        validateUntilSetting(`${spec.envPrefix}_PREVIOUS_SIGNATURES_UNTIL`, item);
      }

      const policies = resolveMetaPreviousPolicies(sanitized as MetaPreviousEnvInput);
      const cutoverDescribe = (policy: (typeof policies)['pages'], envPrefix: string): { allowed: boolean; reason: string; windowNote: string } => {
        const allowed = isMetaPreviousSignatureAllowed({
          verifyPrevious: policy.verifyPrevious,
          verifyPreviousUntil: policy.verifyPreviousUntil,
          fallback: policy.fallback,
          fallbackUntil: policy.fallbackUntil,
          now,
        });
        if (policy.verifyPrevious === false) {
          return { allowed, reason: `${envPrefix}_PREVIOUS_SIGNATURES=false`, windowNote: 'cut over' };
        }
        if (policy.verifyPreviousUntil !== undefined) {
          return {
            allowed,
            reason: allowed ? `${envPrefix}_PREVIOUS_SIGNATURES_UNTIL=${policy.verifyPreviousUntil}` : `${envPrefix}_PREVIOUS_SIGNATURES_UNTIL expired (${policy.verifyPreviousUntil})`,
            windowNote: `until ${policy.verifyPreviousUntil}`,
          };
        }
        if (policy.verifyPrevious === true) {
          return { allowed, reason: `${envPrefix}_PREVIOUS_SIGNATURES=true`, windowNote: 'manual cutover pending' };
        }
        if (!policy.fallback) {
          return { allowed, reason: 'CHANNEL_META_PREVIOUS_SIGNATURES=false', windowNote: 'cut over' };
        }
        if (policy.fallbackUntil !== undefined) {
          return {
            allowed,
            reason: allowed ? `CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL=${policy.fallbackUntil}` : `CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL expired (${policy.fallbackUntil})`,
            windowNote: `until ${policy.fallbackUntil}`,
          };
        }
        return { allowed, reason: 'no cutover set', windowNote: 'manual cutover pending' };
      };

      const igOnlyFallback = !sanitized['CHANNEL_META_APP_SECRET'] && Boolean(sanitized['CHANNEL_INSTAGRAM_APP_SECRET']);
      const metaAppPrev = META_PREVIOUS_APP_SPECS.filter((spec) => spec.key !== 'whatsapp')
        .map((spec) => ({
          ...spec,
          secretVar: `${spec.envPrefix}_SECRET_PREVIOUS`,
        }))
        .filter((spec) => value(env, spec.secretVar) !== undefined)
        .map((spec) => {
          const policyKey = spec.key === 'pages' && igOnlyFallback ? 'instagram' : spec.key;
          return {
            ...spec,
            ...cutoverDescribe(policies[policyKey], spec.envPrefix),
          };
        });

      if (metaAppPrev.length > 0) {
        const cutOverPrev = metaAppPrev.filter((p) => !p.allowed);
        const openPrev = metaAppPrev.filter((p) => p.allowed);
        if (openPrev.length === 0) {
          const names = cutOverPrev.map((p) => p.secretVar);
          const reasons = [...new Set(cutOverPrev.map((p) => p.reason))].join(', ');
          items.push({
            item: 'Meta app secret rotation',
            status: 'manual',
            message: `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} set for pre-rotation data deletion hashes only (${reasons} stopped previous-secret webhook and deletion signature verification): keep until every pre-rotation connection is reconnected or erased, then remove and restart; never put a leaked secret there (docs/runbooks/secret-rotation.md, section 5)`,
          });
        } else if (cutOverPrev.length === 0) {
          const names = openPrev.map((p) => p.secretVar);
          const perAppFlags = openPrev.map((p) => `${p.envPrefix}_PREVIOUS_SIGNATURES=false`).join(', ');
          const activeUntil = openPrev.filter((p) => p.windowNote.startsWith('until '));
          const windowSummary =
            activeUntil.length > 0 ? ` (${activeUntil.map((p) => `${p.label}: ${p.windowNote}`).join('; ')})` : '';
          items.push({
            item: 'Meta app secret rotation',
            status: 'manual',
            message: `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} set, so pre-rotation data deletion hashes (and webhook/deletion signatures for Pages/Instagram/Threads/Ads) are still matched${windowSummary}: set ${perAppFlags} (or CHANNEL_META_PREVIOUS_SIGNATURES=false / *_PREVIOUS_SIGNATURES_UNTIL) once the signature cutover window closes, then remove *_PREVIOUS and restart once every pre-rotation connection is reconnected or erased; never put a leaked secret there (docs/runbooks/secret-rotation.md, section 5)`,
          });
        } else {
          const cutNames = cutOverPrev.map((p) => p.secretVar);
          const openNames = openPrev.map((p) => p.secretVar);
          const cutReasons = [...new Set(cutOverPrev.map((p) => p.reason))].join(', ');
          const perAppFlags = openPrev.map((p) => `${p.envPrefix}_PREVIOUS_SIGNATURES=false`).join(', ');
          const openWindows = openPrev.map((p) => `${p.label}: ${p.windowNote}`).join('; ');
          items.push({
            item: 'Meta app secret rotation',
            status: 'manual',
            message: `${cutNames.join(', ')} ${cutNames.length === 1 ? 'is' : 'are'} set for pre-rotation data deletion hashes only (${cutReasons}); ${openNames.join(', ')} still ${openNames.length === 1 ? 'accepts' : 'accept'} webhook/deletion signatures (${openWindows}): set ${perAppFlags} (or *_PREVIOUS_SIGNATURES_UNTIL) once the signature cutover window closes, then remove *_PREVIOUS and restart once every pre-rotation connection is reconnected or erased; never put a leaked secret there (docs/runbooks/secret-rotation.md, section 5)`,
          });
        }
      }
      // A rotation of the WhatsApp app secret left half done: the previous secret is still accepted for webhook signatures unless cut over or expired (#3131, #5969, #6020).
      if (value(env, 'CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS')) {
        const waStatus = cutoverDescribe(policies.whatsapp, 'CHANNEL_WHATSAPP_APP');
        items.push({
          item: 'WhatsApp app secret rotation',
          status: 'manual',
          message: !waStatus.allowed
            ? `CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is set while ${waStatus.reason} (previous-secret WhatsApp signatures are already rejected): remove CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS and restart; never put a leaked secret there (docs/runbooks/whatsapp-conversations-live-check.md)`
            : waStatus.windowNote.startsWith('until ')
              ? `CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is set, so WhatsApp notices signed with the old secret are still accepted ${waStatus.windowNote}: remove it and restart once the rotation is done; never put a leaked secret there (docs/runbooks/whatsapp-conversations-live-check.md)`
              : 'CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is set, so WhatsApp notices signed with the old secret are still accepted: set CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES=false (or CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL) or remove it and restart once the rotation is done; never put a leaked secret there (docs/runbooks/whatsapp-conversations-live-check.md)',
        });
      }
      return items;
    })(),
    // Envelopes under a key the worker cannot open (#1888): only the worker sees the database's key ids, so it logs them.
    {
      item: 'Credential key',
      status: 'manual',
      message:
        `the worker opens tokens and subject keys sealed under ${credentialKeys.length > 0 ? credentialKeys.join(' and ') : 'no valid key (see Secrets)'}; ` +
        'confirm its log since its last start has no "[credential-reseal] ERROR sealed under a key this worker cannot open" and no "[subject-key-reseal] ERROR" line (docker compose logs worker | grep "cannot open"; ' +
        'the ludy service in the all-in-one layout): the key was lost, or CREDENTIAL_KEY_PREVIOUS removed before every sealed credential or module secret was resealed (docs/runbooks/credential-key.md)',
    },
    ...(publicDeployment
      ? [
          {
            item: 'Roles',
            status: 'manual' as const,
            message: 'confirm docker compose ps lists api and worker and no ludy service, and that the API container has no WORKER_DATABASE_URL (docker compose exec api printenv | cut -d= -f1 | grep -c WORKER_DATABASE_URL prints 0)',
          },
        ]
      : []),
    // WAL archiving (#2120) runs in the database container: the preflight cannot see whether `wal.sh setup` was run, only
    // whether the stack lists the overlay that makes it possible.
    {
      item: 'WAL archiving',
      status: 'manual',
      message: /(?:^|[:;/\\,])compose\.wal\.yml(?:$|[:;,])/.test(value(env, 'COMPOSE_FILE') ?? '')
        ? 'confirm tools/backup/wal.sh info lists a full base backup and a WAL range up to a few minutes ago, and the prober runs (it alerts as wal_archive when segments stop reaching the bucket; docs/runbooks/backup-and-restore.md, "Point in time recovery")'
        : 'COMPOSE_FILE does not list tools/backup/compose.wal.yml: the database archives no WAL, so a restore goes back to last night\'s backup and up to 24 hours of data can be lost; set it up before real data arrives (docs/runbooks/backup-and-restore.md, "Point in time recovery")',
    },
    {
      item: 'Extraction sandbox',
      status: 'manual',
      message: 'no setting turns it off (the worker refuses to start without EXTRACT_URL); confirm ludy-extract is running and healthy: docker compose ps ludy-extract',
    },
    {
      item: 'RLS matrix',
      status: 'manual',
      message: `${RLS_MANUAL} (with --url, pilot-check reads them from GitHub)`,
    },
    ...(backupKey || publicDeployment
      ? []
      : [
          {
            item: 'Backups',
            status: 'manual' as const,
            message: 'BACKUP_ENCRYPTION_KEY is unset: whoever can read the backup bucket can read the books; set it (kept apart from the bucket, docs/runbooks/backup-and-restore.md) or accept that',
          },
        ]),
    ...(backupHeartbeat
      ? []
      : [
          {
            item: 'Backups',
            status: 'manual' as const,
            message: 'BACKUP_HEARTBEAT_URL is unset: nothing pages the owner when the nightly backup stops running; set it (docs/runbooks/backup-and-restore.md) or accept that',
          },
        ]),
    {
      item: 'Backups',
      status: 'manual',
      message: 'confirm a restore onto a scratch stack passed this month (restore.sh ends with "restore of <run> passed") and note the RPO and RTO it shows (docs/runbooks/backup-and-restore.md)',
    },
    // Evidence holds (#1009): the worker can hold posted invoice files only on an S3 bucket with Object Lock; without
    // it, it logs one ALERT a day and posting goes on. runPilotCheck replaces this line with the bucket's answer when
    // holds are on (probeEvidenceHolds, #1996).
    {
      item: 'Evidence holds',
      status: 'manual',
      message:
        value(env, 'STORAGE') === 's3' && Number(value(env, 'EVIDENCE_LOCK_DAYS') ?? '3650') > 0
          ? 'confirm the files bucket has Object Lock enabled and the worker log shows no "[evidence-hold] ALERT" (docs/runbooks/evidence-holds.md)'
          : 'posted invoice files get no retention hold (STORAGE is not s3, or EVIDENCE_LOCK_DAYS=0): confirm the owner accepts that (docs/runbooks/evidence-holds.md)',
    },
    ...(mailProvider === 'ses' && (!value(env, 'SES_SNS_TOPIC_ARN') || !value(env, 'SES_CONFIGURATION_SET'))
      ? [
          {
            item: 'Outbound mail',
            status: 'manual' as const,
            message: !value(env, 'SES_SNS_TOPIC_ARN')
              ? 'SES_SNS_TOPIC_ARN is unset: bounce and complaint webhooks (/webhooks/mail/ses) are off, so hard bounces and complaints will not update mail_suppression automatically; configure an SNS topic and SES Configuration Set (docs/runbooks/email-ses-pilot-cutover.md)'
              : 'SES_SNS_TOPIC_ARN is set without SES_CONFIGURATION_SET: set SES_CONFIGURATION_SET to your event-publishing configuration set or confirm a default configuration set is assigned on the verified Amazon SES identity so bounce and complaint events are published to SNS (docs/runbooks/email-ses-pilot-cutover.md)',
          },
        ]
      : []),
    ...(mailProvider === 'postmark' && !value(env, 'POSTMARK_WEBHOOK_SECRET') && !(value(env, 'POSTMARK_WEBHOOK_BASIC_USER') && value(env, 'POSTMARK_WEBHOOK_BASIC_PASS'))
      ? [
          {
            item: 'Outbound mail',
            status: 'manual' as const,
            message:
              'POSTMARK_WEBHOOK_SECRET and POSTMARK_WEBHOOK_BASIC_USER/PASS are unset: delivery, bounce and complaint webhooks (/webhooks/mail/postmark) are off, so hard bounces and spam complaints will not update mail_suppression automatically',
          },
        ]
      : []),
    ...(mailProvider === 'postmark' && !value(env, 'POSTMARK_BROADCAST_MESSAGE_STREAM')
      ? [
          {
            item: 'Outbound mail',
            status: 'manual' as const,
            message:
              'POSTMARK_BROADCAST_MESSAGE_STREAM is unset: marketing campaigns will share the transactional Postmark stream; set a dedicated Broadcast Message Stream ID before running marketing sends',
          },
        ]
      : []),
    ...checkIntegrations(env),
    { item: 'Owner sign-off', status: 'manual', message: 'the owner records the sign-off in issue #308' },
  );
  return results;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const PROBE_TIMEOUT_MS = 10_000;

// Connection errors that mean nothing listens on the port. A timeout or a DNS failure proves nothing.
const CLOSED_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ECONNRESET']);

function isHttpsOn(location: string | null, hostname: string): boolean {
  if (!location || !URL.canParse(location)) return false;
  const target = new URL(location);
  return target.protocol === 'https:' && target.hostname === hostname;
}

function reason(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
    if (typeof code === 'string') return code;
    if (cause instanceof Error) return cause.message;
    return error.message;
  }
  return String(error);
}

const CORS_STRANGER = 'https://not-the-app.invalid';

/**
 * The CORS answer of a split deployment (#2261), asked as a browser would: a preflight from the web app's origin gets that
 * origin back and no wildcard, one from another origin gets no CORS header. Run with --url on the API.
 */
export async function probeCors(origin: string, appOrigin: string, fetchFn: Fetch = fetch): Promise<CheckResult> {
  const item = 'Split app and API';
  const init = (from: string): RequestInit => ({
    method: 'OPTIONS',
    redirect: 'manual',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    headers: { origin: from, 'access-control-request-method': 'POST', 'access-control-request-headers': `authorization,content-type,${ORG_HEADER}` },
  });
  try {
    const app = await fetchFn(`${origin}/api/rpc`, init(appOrigin));
    const given = app.headers.get('access-control-allow-origin');
    if (given !== appOrigin) return { item, status: 'fail', message: `a preflight from ${appOrigin} to ${origin}/api/rpc got Access-Control-Allow-Origin ${given === null ? 'none' : given} (status ${app.status}): the app cannot call the API; check CORS_ALLOWED_ORIGINS and what sits in front of the API` };
    // A browser also needs a 2xx preflight that allows the headers the app sends.
    const allowed = (app.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map((h) => h.trim());
    const missing = ['authorization', 'content-type', ORG_HEADER].filter((h) => !allowed.includes(h));
    if (!app.ok || missing.length > 0) {
      return { item, status: 'fail', message: `the preflight from ${appOrigin} to ${origin}/api/rpc answered ${app.status}${missing.length > 0 ? ` and does not allow the header(s) ${missing.join(', ')}` : ''}: browsers block the app's calls; check what sits in front of the API` };
    }
    const stranger = await fetchFn(`${origin}/api/rpc`, init(CORS_STRANGER));
    if (stranger.headers.get('access-control-allow-origin') !== null) return { item, status: 'fail', message: `a preflight from ${CORS_STRANGER} got an Access-Control-Allow-Origin header: the API answers CORS for an origin off the list; allow only ${appOrigin}` };
    return { item, status: 'pass', message: `${origin} answers CORS for ${appOrigin} only` };
  } catch (error) {
    return { item, status: 'fail', message: `the CORS probe of ${origin} failed: ${reason(error)}` };
  }
}

/** Probes the running deployment at `origin`: TLS, no plain-http service, a sign-up nobody may make, and email confirmation. */
export async function probeDeployment(origin: string, fetchFn: Fetch = fetch): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const url = new URL(origin);
  const init = (extra: RequestInit = {}): RequestInit => ({ signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), ...extra });

  if (url.protocol !== 'https:') {
    results.push({ item: 'TLS', status: 'fail', message: `${origin} is not https` });
  } else {
    // fetch verifies the certificate chain and the host name; a self-signed or expired certificate fails here. No
    // redirect is followed: a redirect elsewhere would test another host's certificate.
    try {
      const response = await fetchFn(`${origin}/healthz`, init({ redirect: 'manual' }));
      results.push(
        response.ok
          ? { item: 'TLS', status: 'pass', message: `${origin}/healthz answers over https with a valid certificate` }
          : { item: 'TLS', status: 'fail', message: `${origin}/healthz answered ${response.status}` },
      );
    } catch (error) {
      results.push({ item: 'TLS', status: 'fail', message: `${origin}/healthz failed over https: ${reason(error)}` });
    }
    // Plain http on port 80 must refuse the connection or redirect to https on the same host, never serve the app.
    const plain = new URL(origin);
    plain.protocol = 'http:';
    plain.port = '';
    try {
      const response = await fetchFn(`${plain.origin}/healthz`, init({ redirect: 'manual' }));
      const redirected = response.status >= 300 && response.status < 400 && isHttpsOn(response.headers.get('location'), url.hostname);
      results.push(
        redirected
          ? { item: 'TLS', status: 'pass', message: `${plain.origin} redirects to https` }
          : { item: 'TLS', status: 'fail', message: `${plain.origin}/healthz answered ${response.status} over plain http; redirect it to https on the same host or close port 80` },
      );
    } catch (error) {
      const code = reason(error);
      results.push(
        CLOSED_CODES.has(code)
          ? { item: 'TLS', status: 'pass', message: `${plain.origin} refuses connections (plain http is closed)` }
          : { item: 'TLS', status: 'fail', message: `could not tell whether ${plain.origin} serves plain http (${code}); check port 80 by hand` },
      );
    }
  }

  // Supabase Auth's public settings: what the running auth service really does, whatever .env says. The app's
  // /api/config names the Auth URL the SPA signs in with; for the pilot that is the bundled one behind /auth/v1 on the
  // same origin. The probe never follows that URL elsewhere: it is data from the instance, not from the operator.
  const authFailed = (message: string) => {
    for (const item of ['Sign-up limited', 'Email confirmation and MFA step-up']) results.push({ item, status: 'fail', message });
  };
  try {
    const config = await fetchFn(`${origin}/api/config`, init({ redirect: 'error' }));
    if (!config.ok) throw new Error(`${origin}/api/config answered ${config.status}`);
    const { authUrl, signupPolicy } = (await config.json()) as { authUrl?: unknown; signupPolicy?: unknown };
    if (typeof authUrl !== 'string' || !URL.canParse(authUrl)) throw new Error(`${origin}/api/config names no valid authUrl`);
    const auth = new URL(authUrl);
    if (auth.origin !== url.origin) {
      authFailed(`the Auth URL ${auth.origin} is not on ${url.origin}: check Supabase Auth's sign-up and confirmation settings by hand`);
      return results;
    }
    const response = await fetchFn(`${authUrl.replace(/\/$/, '')}/settings`, init({ redirect: 'error' }));
    if (!response.ok) throw new Error(`${authUrl}/settings answered ${response.status}`);
    const settings = (await response.json()) as { disable_signup?: unknown; mailer_autoconfirm?: unknown };
    results.push(
      await probeSignup(authUrl, typeof signupPolicy === 'string' ? signupPolicy : null, fetchFn, init),
      settings.mailer_autoconfirm === false
        ? { item: 'Email confirmation and MFA step-up', status: 'pass', message: 'the running Supabase Auth requires email confirmation' }
        : { item: 'Email confirmation and MFA step-up', status: 'fail', message: 'the running Supabase Auth skips email confirmation (mailer_autoconfirm is not false)' },
    );
  } catch (error) {
    authFailed(`could not read the Supabase Auth settings: ${reason(error)}`);
  }
  return results;
}

// The sign-up probe (#564): what the running instance does with a sign-up nobody may make, rather than what
// /api/config and /settings say about it. It signs up a random address at a reserved domain that never resolves
// (RFC 2606 .invalid), which no allowlist holds and no invite names, and sends no password:
//   - Ludy's proxy enforcing invite_only or allowlist refuses it before Supabase Auth (403 signup_not_allowed). It
//     creates nothing and sends nothing; it uses one slot of this client's email budget for the hour.
//   - Supabase Auth with sign-up closed refuses it (signup_disabled).
//   - Otherwise it reaches Supabase Auth, which refuses a sign-up without a password before it creates or mails
//     anything (validation_failed, checked against the pinned image by e2e/tests/auth-signup-parity.spec.ts): sign-up is
//     open to anyone.
// Any other answer (a rate limit, a server error, a timeout) proves nothing either way, and says so.
async function probeSignup(authUrl: string, reportedPolicy: string | null, fetchFn: Fetch, init: (extra?: RequestInit) => RequestInit): Promise<CheckResult> {
  const item = 'Sign-up limited';
  const address = `pilot-check-${randomBytes(8).toString('hex')}@pilot-check.invalid`;
  const cannotTell = (why: string): CheckResult => ({
    item,
    status: 'fail',
    message: `could not tell whether sign-up is limited: ${why}; run pilot-check again later, or check by hand that a sign-up for an address outside the policy is refused with 403 signup_not_allowed`,
  });
  let response: Response;
  try {
    response = await fetchFn(
      `${authUrl.replace(/\/$/, '')}/signup`,
      init({ method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: address }) }),
    );
  } catch (error) {
    return cannotTell(`the sign-up probe failed (${reason(error)})`);
  }
  const answer = (await response.json().catch(() => null)) as { error_code?: unknown } | null;
  const code = typeof answer?.error_code === 'string' ? answer.error_code : null;
  const got = `${response.status}${code ? ` ${code}` : ''}`;
  if (response.status === 403 && code === 'signup_not_allowed') {
    return { item, status: 'pass', message: `the running Ludy refused a sign-up for a random address no policy admits (403 signup_not_allowed${reportedPolicy ? `, policy ${reportedPolicy}` : ''})` };
  }
  if (code === 'signup_disabled') return { item, status: 'pass', message: `the running Supabase Auth refuses new sign-ups (${got})` };
  if (response.ok) {
    return {
      item,
      status: 'fail',
      message: `the running instance accepted a sign-up for ${address} (${got}): anyone who reaches it can create an account; delete that account and set AUTH_SIGNUP_POLICY (docs/runbooks/pilot-readiness.md)`,
    };
  }
  // Supabase Auth's own refusal of the body (its error shape, 400 or 422): the request got past every sign-up gate.
  if ((response.status === 400 || response.status === 422) && code !== null) {
    return {
      item,
      status: 'fail',
      message: `a sign-up for a random address reached Supabase Auth (${got}${reportedPolicy === 'invite_only' || reportedPolicy === 'allowlist' ? `, although /api/config reports the policy ${reportedPolicy}` : ''}): anyone who reaches the instance can create an account; set AUTH_SIGNUP_POLICY=invite_only or AUTH_DISABLE_SIGNUP=true and recreate the services (docs/runbooks/pilot-readiness.md)`,
    };
  }
  if (response.status === 429) return cannotTell(`the sign-up probe was rate limited (${got})`);
  // A 400 or 422 without Supabase Auth's error code may come from a reverse proxy or firewall in front, so it proves
  // nothing about the sign-up gates. Still a failure: an inconclusive probe never passes.
  if (response.status === 400 || response.status === 422) {
    return cannotTell(`the sign-up probe got ${got} without Supabase Auth's error code, so something in front of it (a reverse proxy or firewall) may have answered`);
  }
  return cannotTell(`the sign-up probe got ${got}`);
}

const LABEL: Record<CheckStatus, string> = { pass: 'PASS  ', fail: 'FAIL  ', manual: 'MANUAL' };

export function formatResults(unordered: readonly CheckResult[]): string {
  // What the tool decided first, then what a person must confirm.
  const results = [...unordered.filter((r) => r.status !== 'manual'), ...unordered.filter((r) => r.status === 'manual')];
  const width = Math.max(...results.map((r) => r.item.length));
  const lines = results.map((r) => `${LABEL[r.status]}  ${r.item.padEnd(width)}  ${r.message}`);
  const failed = results.filter((r) => r.status === 'fail').length;
  const manual = results.filter((r) => r.status === 'manual').length;
  lines.push(
    '',
    failed > 0
      ? `NOT READY: ${failed} check(s) failed. Fix them before the design partner uses this deployment.`
      : `Automatic checks passed. Confirm the ${manual} manual item(s) before the owner signs off (docs/runbooks/pilot-readiness.md).`,
  );
  return lines.join('\n');
}

// The source repository whose CI ran the commit a deployment reports (#1995): DOS/Ludy unless LUDY_SOURCE_REPO names a
// fork, as owner/name.
export const DEFAULT_SOURCE_REPO = 'DOS/Ludy';
// The checks of the ci workflow that hold the RLS matrix and the rest of the database tests (T8), and the gate that
// gathers them with lint, typecheck and the unit tests; on main they run on every push.
const DATABASE_CHECKS = /^Database tests\b/;
const GATE_CHECK = 'Lint, typecheck, test';
const RLS_MANUAL = 'confirm the CI db job and the invariant suite (rls-matrix.db.test.ts, T8) are green on the commit you deploy';

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

/**
 * Whether CI passed on the build the deployment runs (#1995): the commit /version reports, the ci workflow's database
 * tests (the RLS matrix among them) and its gate, read from GitHub's API for the source repository. PASS when all
 * finished green, FAIL naming the ones that did not, MANUAL when it cannot tell (no build id, a commit GitHub does not
 * know, checks still running, the API out of reach): the person checks by hand, as before. GITHUB_TOKEN, when set,
 * raises the API's rate limit; a public repository needs none.
 */
export async function probeBuildChecks(origin: string, env: Env, fetchFn: Fetch = fetch): Promise<CheckResult> {
  const manual = (why: string): CheckResult => ({ item: 'RLS matrix', status: 'manual', message: `${why}: ${RLS_MANUAL}` });
  const init = (extra: RequestInit = {}): RequestInit => ({ signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), ...extra });
  const repo = value(env, 'LUDY_SOURCE_REPO') ?? DEFAULT_SOURCE_REPO;
  if (!/^(?!\.{1,2}\/)[A-Za-z0-9_.-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(repo)) return { item: 'RLS matrix', status: 'fail', message: `LUDY_SOURCE_REPO is owner/name of a GitHub repository, not ${repo}` };
  let build: string;
  try {
    // A 503 (the database is down) still names the build. What the instance answers is never printed: only a commit id
    // that matches is used.
    const response = await fetchFn(`${origin}/version`, init({ redirect: 'error' }));
    const answer = (await response.json().catch(() => ({}))) as { build?: unknown };
    if (typeof answer.build !== 'string' || !/^[0-9a-f]{40}$/.test(answer.build)) {
      return manual(response.ok ? 'the instance reports no commit id as its build (a local build)' : `${origin}/version answered ${response.status} without a commit id`);
    }
    build = answer.build;
  } catch (error) {
    return manual(`${origin}/version failed: ${reason(error)}`);
  }
  const short = build.slice(0, 12);
  const token = value(env, 'GITHUB_TOKEN');
  let runs: CheckRun[];
  try {
    const response = await fetchFn(
      `https://api.github.com/repos/${repo}/commits/${build}/check-runs?per_page=100`,
      init({ redirect: 'error', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) } }),
    );
    if (!response.ok) {
      const limited = response.status === 429 || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0');
      return manual(`GitHub answered ${response.status} for the checks of ${repo}@${short}${limited ? ' (rate limited: export GITHUB_TOKEN and run again)' : ''}`);
    }
    const page = (await response.json()) as { total_count?: number; check_runs?: CheckRun[] };
    runs = page.check_runs ?? [];
    if (typeof page.total_count === 'number' && page.total_count > runs.length) {
      return manual(`${repo}@${short} has ${page.total_count} checks, more than one page of GitHub's answer`);
    }
  } catch (error) {
    return manual(`could not read the checks of ${repo}@${short} from GitHub: ${reason(error)}`);
  }
  const wanted = runs.filter((r) => DATABASE_CHECKS.test(r.name) || r.name === GATE_CHECK);
  if (!wanted.some((r) => r.name === GATE_CHECK) || !wanted.some((r) => DATABASE_CHECKS.test(r.name))) {
    return manual(`${repo}@${short} has no ${GATE_CHECK} or database-test check (a commit CI never ran)`);
  }
  const failed = wanted.filter((r) => r.status === 'completed' && r.conclusion !== 'success').map((r) => `${r.name} (${r.conclusion ?? 'no conclusion'})`);
  if (failed.length > 0) return { item: 'RLS matrix', status: 'fail', message: `CI did not pass on the deployed build ${repo}@${short}: ${[...new Set(failed)].sort().join(', ')}` };
  if (wanted.some((r) => r.status !== 'completed')) return manual(`CI is still running on the deployed build ${repo}@${short}`);
  return { item: 'RLS matrix', status: 'pass', message: `CI passed on the deployed build ${repo}@${short}: ${[...new Set(wanted.map((r) => r.name))].sort().join(', ')}` };
}

// Whether the files bucket can hold objects (#1996): its Object Lock, read the way the worker reads it before it sets a
// retention hold (S3BlobStore's holds.available). True or false; throws when the bucket does not answer.
export type ObjectLockProbe = (env: Env) => Promise<boolean>;

// With a client, that client is asked instead of one built from the settings (tests); connect also tells GCS, which has
// no Object Lock API, from S3.
export function objectLockProbe(client?: S3Sender): ObjectLockProbe {
  return async (env) => {
    const options = {
      bucket: value(env, 'S3_BUCKET') ?? '',
      region: value(env, 'S3_REGION') ?? 'us-east-1',
      endpoint: value(env, 'S3_ENDPOINT'),
      accessKeyId: value(env, 'S3_ACCESS_KEY_ID'),
      secretAccessKey: value(env, 'S3_SECRET_ACCESS_KEY'),
      forcePathStyle: value(env, 'S3_FORCE_PATH_STYLE') === 'true',
      presign: false,
    };
    const store = client ? new S3BlobStore(client, options.bucket) : S3BlobStore.connect(options);
    return store.holds.available();
  };
}

export const filesBucketObjectLock: ObjectLockProbe = objectLockProbe();

type S3Failure = { name?: unknown; code?: unknown; cause?: { code?: unknown }; $metadata?: { httpStatusCode?: unknown } };

// The name of an S3 error with its HTTP status, or the system code of a network one (ENOTFOUND), never its message
// (which may quote the request).
function s3Reason(error: unknown): string {
  const failure = (error ?? {}) as S3Failure;
  const status = failure.$metadata?.httpStatusCode;
  const code = typeof failure.code === 'string' ? failure.code : failure.cause?.code;
  const detail = typeof status === 'number' ? ` (${status})` : typeof code === 'string' ? ` (${code})` : '';
  return `${typeof failure.name === 'string' ? failure.name : 'error'}${detail}`;
}

// A refused call: the keys lack the permission, rather than the bucket being out of reach.
function s3Refused(error: unknown): boolean {
  const failure = (error ?? {}) as S3Failure;
  return failure.$metadata?.httpStatusCode === 403 || failure.name === 'AccessDenied';
}

/**
 * The evidence holds item (#1996) when posted invoice files should get a retention hold (STORAGE=s3, EVIDENCE_LOCK_DAYS
 * above 0): PASS when the files bucket has Object Lock enabled, FAIL when it has not (the worker would hold nothing),
 * MANUAL when the bucket does not answer (keys without s3:GetBucketObjectLockConfiguration, the bucket out of reach).
 * Null otherwise: the manual line of checkEnv stands. Nothing is written to the bucket.
 */
export async function probeEvidenceHolds(env: Env, probe: ObjectLockProbe = filesBucketObjectLock): Promise<CheckResult | null> {
  if (value(env, 'STORAGE') !== 's3' || !(Number(value(env, 'EVIDENCE_LOCK_DAYS') ?? '3650') > 0)) return null;
  const bucket = value(env, 'S3_BUCKET');
  if (!bucket) return null;
  let enabled: boolean;
  try {
    enabled = await Promise.race([
      probe(env),
      new Promise<never>((_, reject) => setTimeout(() => reject(Object.assign(new Error('no answer'), { name: 'Timeout' })), PROBE_TIMEOUT_MS).unref()),
    ]);
  } catch (error) {
    return {
      item: 'Evidence holds',
      status: 'manual',
      message:
        `could not read the Object Lock of the files bucket ${bucket} (${s3Reason(error)}` +
        `${s3Refused(error) ? '; the keys need s3:GetBucketObjectLockConfiguration on it' : ''}): ` +
        'confirm the files bucket has Object Lock enabled and the worker log shows no "[evidence-hold] ALERT" (docs/runbooks/evidence-holds.md)',
    };
  }
  return enabled
    ? {
        item: 'Evidence holds',
        status: 'pass',
        message:
          `the files bucket ${bucket} has Object Lock enabled, so the worker can hold posted invoice files; ` +
          'a hold that fails (keys without s3:PutObjectRetention) logs "[evidence-hold] ALERT", posted to ALERT_WEBHOOK_URL when set',
      }
    : {
        item: 'Evidence holds',
        status: 'fail',
        message:
          `the files bucket ${bucket} has no Object Lock: posted invoice files would get no retention hold; ` +
          'enable Object Lock on it, or keep evidence another way (a GCS retention policy, an R2 bucket lock) and set EVIDENCE_LOCK_DAYS=0 (docs/runbooks/evidence-holds.md)',
      };
}

export async function runPilotCheck(
  argv: readonly string[],
  env: Env = process.env,
  fetchFn: Fetch = fetch,
  print: (line: string) => void = console.log,
  objectLock: ObjectLockProbe = filesBucketObjectLock,
): Promise<number> {
  let args: PilotArgs;
  try {
    args = parsePilotArgs(argv);
  } catch (error) {
    print(`[pilot-check] ${error instanceof Error ? error.message : String(error)}`);
    return PILOT_EXIT.error;
  }
  let results = checkEnv(env);
  // The files bucket's Object Lock (#1996) replaces the manual evidence holds line when holds are on.
  const holds = await probeEvidenceHolds(env, objectLock);
  if (holds) results = [...results.filter((r) => !(r.item === 'Evidence holds' && r.status === 'manual')), holds];
  if (args.url) {
    results.push(...(await probeDeployment(args.url, fetchFn)));
    const apiOrigin = new URL(args.url).origin;
    const probeOrigins: string[] = [];
    const appUrl = value(env, 'APP_URL');
    if (appUrl !== undefined && URL.canParse(appUrl) && new URL(appUrl).origin !== apiOrigin) probeOrigins.push(new URL(appUrl).origin);
    try {
      for (const alias of parseAppUrlAliases(value(env, 'APP_URL_ALIASES'))) {
        if (alias !== apiOrigin && !probeOrigins.includes(alias)) probeOrigins.push(alias);
      }
    } catch {
      // Malformed APP_URL_ALIASES is already reported by checkEnv.
    }
    for (const appOrigin of probeOrigins) results.push(await probeCors(args.url, appOrigin, fetchFn));
    // The CI of the deployed build (#1995) replaces the manual RLS matrix line.
    const ci = await probeBuildChecks(args.url, env, fetchFn);
    results = [...results.filter((r) => !(r.item === 'RLS matrix' && r.status === 'manual')), ci];
  }
  print(formatResults(results));
  return results.some((r) => r.status === 'fail') ? PILOT_EXIT.failed : PILOT_EXIT.ok;
}
