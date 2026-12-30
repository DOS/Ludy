import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { contextTokenKeyBytes } from '@ludy/kernel-runtime';
import { parseExternalAgentEnv, type ExternalAgentHttpConfig } from '@ludy/agent';
import {
  DEFAULT_OAUTH_HUB_APP_HEADER,
  DEFAULT_OAUTH_HUB_APP_ID,
  OAUTH_HUB_APP_ID_PATTERN,
  OAUTH_HUB_PROVIDERS,
  isOAuthHubProvider,
  isValidOAuthHubAppHeader,
  normalizeOAuthHubBaseUrl,
  type OAuthHubProviderId,
} from '@ludy/channel';
import { EXTRACT_TIMING } from '@ludy/extract-contract';
import { misaBlockers } from '@ludy/einvoice';
import { POSTMARK_MESSAGE_STREAM_PATTERN, SES_CONFIGURATION_SET_PATTERN, SES_REGION_PATTERN, SES_SNS_TOPIC_ARN_PATTERN, normalizeHostedDomain, normalizeSpfIncludeDomain } from '@ludy/mail';
import {
  MAX_SOCIAL_VIDEO_BYTES,
  MODULE_IDS,
  TRANSLATION_FLAGGED_TARGETS,
  YOUTUBE_ORG_DAILY_BUDGET_MAX,
  YOUTUBE_ORG_DAILY_BUDGET_UNITS,
  parseAccountingPartnerDirectory,
  normalizePublicSubdomainBase,
  zAiPriceCurrency,
  zExtensionId,
  type AccountingPartnerDirectory,
  type AiPriceCurrency,
  type ModuleId,
  type TranslationFlaggedTarget,
} from '@ludy/kernel-contract';
import { MAX_ORG_LIMIT_UPLOAD_MB_PER_DAY, type UsageLimits } from '@ludy/kernel';
import { parseAllowedEmails } from './auth-access.ts';
import { checkHostedLoginUrl, hostedLoginName } from './auth-hosted-login.ts';
import { oauthSignInProblems, parseOauthClientId } from './auth-oauth.ts';
import { MAX_OAUTH_PROVIDERS, parseOauthProviders } from './auth-oauth-providers.ts';
import { SIGNUP_POLICIES, parseAllowedDomains } from './auth-signup-policy.ts';
import { WEBHOOK_ENV } from './alert.ts';
import { CORS_MAX_ORIGINS, parseAllowedOrigins } from './cors.ts';
import { parseUnsubscribeKey } from './email-unsubscribe-tokens.ts';
import { exportSealer } from './export-seal.ts';
import { parseMetaPreviousUntilMs } from './meta-previous-signatures.ts';
import { STAGING_MAX_AGE_MS } from './retention.ts';

// The product name when BRAND_NAME is unset (#1040).
export const MEDIA_UPLOAD_REQUEST_TIMEOUT_MAX_S = STAGING_MAX_AGE_MS / 1000 - 300;
export const DEFAULT_BRAND_NAME = 'Ludy';
const BRAND_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,&'+_!()-]*$/u;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const OPENAI_APPS_CHALLENGE_TOKEN_MAX = 4096;

function hasControlOrNonAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return true;
  }
  return false;
}

const optionalMetaPreviousUntil = (name: string) =>
  optional.pipe(
    z
      .string()
      .refine(
        (v) => parseMetaPreviousUntilMs(v) !== null,
        `${name} must be an ISO 8601 date and time with timezone offset (for example 2026-12-06T00:00:00Z)`,
      )
      .optional(),
  );

// Modules this build ships (plan Decision 12, ADR-0031). kernel is always on; the others are on unless LUDY_MODULES
// leaves them out.
export const AVAILABLE_MODULES = MODULE_IDS;
export type { ModuleId };

// LUDY_MODULES: a comma-separated list such as `finance`. Unset or empty enables every available module; kernel is
// added when missing. An unknown name stops the boot, so a typo never silently turns a module off. The prober reads it
// too, as the modules the deployment runs (#1894).
export const modulesSetting = optional.transform((value, ctx): readonly ModuleId[] => {
  if (value === undefined) return AVAILABLE_MODULES;
  const names = value
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  // Only separators (",", " , ") names no module: the same as empty, so every module.
  if (names.length === 0) return AVAILABLE_MODULES;
  const unknown = names.filter((name) => !(AVAILABLE_MODULES as readonly string[]).includes(name));
  if (unknown.length > 0) {
    ctx.addIssue({ code: 'custom', message: `unknown module(s) ${unknown.join(', ')}; available: ${AVAILABLE_MODULES.join(', ')}` });
    return z.NEVER;
  }
  return AVAILABLE_MODULES.filter((module) => module === 'kernel' || names.includes(module));
});

// The extract jobs a worker runs at once when EXTRACT_WORKER_CONCURRENCY is unset (#2119): the AI call, 10 to 20 s for a PDF
// that needs it, is what the parallelism hides.
export const DEFAULT_EXTRACT_WORKER_CONCURRENCY = 4;

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  // Loopback by default; the Docker image sets 0.0.0.0 and compose publishes the port on loopback.
  HOST: z.string().default('127.0.0.1'),
  // Number of reverse proxies in front of Ludy whose X-Forwarded-For entries are trusted (0 = none).
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // Where the API answers: the auth proxy (`/auth/v1`), webhooks, short links (`/l/<code>`), link-in-bio pages and
  // feeds. With the web app served from the same origin (self-host) it is also where people open the app.
  // At most 340 characters: Shopee's push address (`<PUBLIC_URL>/api/marketplace/shopee/webhook/<22-character key>`, 54 characters after it) is stored with each Shopee push, and the definer refuses an address of over 400
  // characters (#4346), so a longer value would turn every Shopee push into an error. Checked here, at boot, rather than on a request.
  PUBLIC_URL: z.string().max(340, 'PUBLIC_URL is at most 340 characters (the push address built from it must stay under 400)').default('http://localhost:8080'),
  // Where people open the web app, when it is served from another origin than the API (a split deployment, #2261: the app
  // at app.<domain>, the API at api.<domain>). Every link that opens a screen of the app (invite, notification and report
  // mail, calendar feed events, chat alerts) and the OAuth return addresses (`/channels/oauth/<provider>/callback`,
  // `/calendar/oauth/<provider>/callback`, pages of the app) are built from it. Unset: PUBLIC_URL, as before. A different
  // origin must also be listed in CORS_ALLOWED_ORIGINS.
  // An origin only (scheme, host, optional port): a path, query or user information is refused, as in CORS_ALLOWED_ORIGINS.
  APP_URL: optional.pipe(
    z
      .url({ protocol: /^https?$/ })
      .refine((v) => URL.canParse(v) && new URL(v).origin === v, 'APP_URL is an origin only (scheme, host, optional port; no path, query, user information or trailing slash)')
      .optional(),
  ),
  // Additional frontend origins serving the same web app (dual-domain deployment, #11158: for example
  // https://app.ludy.so alongside APP_URL=https://app.ludy.vn). Comma-separated strict origin-only http(s) URLs;
  // https is required on public deployments, and every origin other than PUBLIC_URL must also be listed in
  // CORS_ALLOWED_ORIGINS. PUBLIC_URL remains the single canonical OAuth/MCP issuer and webhook origin.
  APP_URL_ALIASES: optional.transform((v, ctx) => {
    try {
      return parseAppUrlAliases(v);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  // Additional API origins serving this same kernel deployment (dual-domain deployment, #11196: for example
  // https://api.ludy.so alongside PUBLIC_URL=https://api.ludy.vn). Comma-separated strict origin-only http(s) URLs;
  // https is required on public deployments. Used only for host-aware developer metadata such as OpenAPI servers;
  // PUBLIC_URL remains the single canonical OAuth/MCP issuer and webhook origin.
  PUBLIC_URL_ALIASES: optional.transform((v, ctx) => {
    try {
      return parsePublicUrlAliases(v);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  // Optional canonical DNS suffix for unified public org subdomains (#13922: for example ludy.vn, producing
  // <orgSlug>.ludy.vn). Strict DNS suffix only (no scheme, leading/trailing dot, path, port, or wildcard).
  // Unset by default so self-hosted docker compose up keeps /-/... paths with zero wildcard DNS dependency.
  PUBLIC_SUBDOMAIN_BASE: optional.transform((v, ctx) => {
    try {
      return parsePublicSubdomainBase(v);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  // Optional comma-separated additional DNS suffixes serving the same public org portals (for example ludy.so).
  PUBLIC_SUBDOMAIN_ALIASES: optional.transform((v, ctx) => {
    try {
      return parsePublicSubdomainAliases(v);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  // Dedicated user-content origin for untrusted sandboxed HTML previews (e.g. email template previews, #541). Unset: PUBLIC_URL.
  USER_CONTENT_URL: optional.pipe(
    z
      .url({ protocol: /^https?$/ })
      .refine((v) => URL.canParse(v) && new URL(v).origin === v, 'USER_CONTENT_URL is an origin only (scheme, host, optional port; no path, query, user information or trailing slash)')
      .optional(),
  ),
  // The exact origins whose pages may call this API from a browser (#2261), comma separated: the web app's origin in a
  // split deployment. Never `*`; https only (http for localhost). Unset: no CORS headers at all, which is right when the
  // app is served from this API's own origin.
  CORS_ALLOWED_ORIGINS: optional.transform((v, ctx) => {
    try {
      return parseAllowedOrigins(v);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }),
  // Which modules' commands, queries, jobs, routes and menus this deployment registers. Migrations still apply to
  // every schema (one linear ledger); per-org access is entitlements (Decision 10), not this setting.
  LUDY_MODULES: modulesSetting,
  // Legal gate for live external Vietnam public CA providers (VNPT SmartCA, Viettel MySign, MISA WeSign; issue #62 and
  // #3554). false (the default) allows only the offline sandbox PAdES adapter until lawyer sign-off completes.
  SIGN_LIVE_CA_ENABLED: optional.pipe(z.enum(['true', 'false']).default('false')),
  // Post-seal independent hash anchoring provider (ADR-0069, #9230): 'none' (default) makes zero network calls and
  // zero DB writes so docker compose up stays 100% standalone.
  SIGN_HASH_ANCHOR_PROVIDER: optional.pipe(z.enum(['none', 'sandbox', 'http']).default('none')),
  SIGN_HASH_ANCHOR_PROVIDER_ID: optional,
  SIGN_HASH_ANCHOR_ENDPOINT_URL: optional,
  SIGN_HASH_ANCHOR_EXPLORER_URL_TEMPLATE: optional,
  SIGN_HASH_ANCHOR_AUTH_HEADER: optional,
  DATABASE_URL: z.string().min(1),
  WORKER_DATABASE_URL: optional,
  // Reset each pooled connection's session before it goes back to the pool (#117, plan §3.3). Keep true for direct
  // connections (self-host); set false only behind a transaction-mode pooler (PgBouncer, Supavisor), where the reset
  // would reach another server connection and the pooler's own reset governs.
  DB_RESET_ON_RELEASE: z.enum(['true', 'false']).default('true'),
  // Connections of the API's pool (DATABASE_URL, the app login) and of the worker's (WORKER_DATABASE_URL), per process
  // (#2175). Both default to the 10 they were fixed at; raise one when the pool's wait shows in the slow queries or the
  // logs, keeping the sum over every process under the database's max_connections (docs/runbooks/observability.md).
  // The worker's floor is 2: the calendar sweep and write-back hold one connection for their lock while their queries need
  // another, so a pool of 1 would hang them (and every other job behind them).
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
  WORKER_DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(200).default(10),
  // json: every log line of the API, the worker and the prober is one JSON object with the request or job ids (#2175,
  // apps/kernel/src/log.ts); text: the plain lines, the default for a laptop. `pnpm pilot:check` recommends json on a public URL.
  LOG_FORMAT: z.enum(['json', 'text']).default('text'),
  ADMIN_DATABASE_URL: optional,
  // The database holds other systems' schemas, roles and event triggers beside Ludy's (Ludy Cloud inside DOS's Supabase
  // project, #2284): `migrate` then limits every effect to the `ludy_*` roles and schemas (docs/runbooks/shared-database.md).
  // false (the default, and every self-host) keeps every database-wide guard.
  LUDY_SHARED_DATABASE: optional.pipe(z.enum(['true', 'false']).default('false')),
  // The mode is locked to the database once `migrate` has recorded it: a run that asks for the other one is refused unless
  // this is true, for the one run a person decides to switch it in.
  LUDY_SHARED_DATABASE_SWITCH: optional.pipe(z.enum(['true', 'false']).default('false')),
  MIGRATIONS_DIR: z.string().default(here('../../../supabase/migrations')),
  // How long `migrate` waits for another run's migration lock before it fails; unset waits as long as it takes (#1803).
  // Empty (a compose `${VAR:-}`) counts as unset; coerced, it would be 0 and fail every role's config.
  MIGRATE_LOCK_WAIT_SECONDS: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().positive().optional()),
  WEB_DIST: z.string().default(here('../../app/dist')),
  // Blob storage (External-tenant gate T7): local disk under STORAGE_DIR, or any S3-compatible store. The API
  // and the worker must point at the same store; with s3 they need no shared volume.
  STORAGE: z.enum(['local', 's3']).default('local'),
  STORAGE_DIR: z.string().default(here('../../../.data/files')),
  // Unset for AWS S3; the server's URL for MinIO, Cloudflare R2 or GCS interoperability.
  S3_ENDPOINT: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  // R2 uses auto.
  S3_REGION: optional.transform((v) => v ?? 'us-east-1'),
  S3_BUCKET: optional.pipe(
    z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/)
      .optional(),
  ),
  // Both or neither: without them the SDK's default chain applies (environment, instance or workload identity).
  S3_ACCESS_KEY_ID: optional,
  S3_SECRET_ACCESS_KEY: optional,
  // Path-style URLs (endpoint/bucket/key), needed by MinIO and most self-hosted servers.
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false'),
  // Evidence integrity (ADR-0013): required (the default) refuses a write the bucket returns without an object
  // version, so the bucket must have versioning enabled; off accepts an unversioned bucket (for example Cloudflare
  // R2) and then relies on the sha256 check alone.
  S3_VERSIONING: z.enum(['required', 'off']).default('required'),
  // Browsers upload to a staging key and download through presigned URLs (plan §7.6). The bucket needs a CORS rule
  // for PUBLIC_URL (POST and GET). false keeps every transfer streaming through the kernel; Cloudflare R2 needs false
  // (it has no POST policy uploads, so Ludy refuses to start with true on an R2 endpoint). It does not switch off the
  // signed reads Zalo OA, Instagram and Threads fetch media by (#2192): those need an https endpoint, not this setting.
  S3_PRESIGNED_URLS: z.enum(['true', 'false']).default('true'),
  // The signed read URLs platforms fetch media by (Zalo OA, Instagram, Threads; #2192): auto offers them on any https endpoint that is not GCS, off never signs one
  // (#2208), whatever S3_PRESIGNED_URLS says. With off, a post whose channel needs a media URL is refused by the adapter with nothing posted.
  S3_PLATFORM_FETCH_URLS: z.enum(['auto', 'off']).default('auto'),
  // The S3 endpoint browsers reach, when it differs from S3_ENDPOINT (presigned URLs are signed for this host). On a
  // public PUBLIC_URL it must be https: it is where browsers send files, and it lands in the CSP connect-src.
  S3_PUBLIC_ENDPOINT: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  // The WORM fact stream (plan §4.10, issue #891, worm.ts): where the worker anchors audit events and journal entries.
  // s3: ARCHIVE_S3_BUCKET, a bucket with Object Lock, reached with the S3_ENDPOINT, S3_REGION, credentials and path
  // style above; objects are locked in ARCHIVE_LOCK_MODE for ARCHIVE_RETENTION_DAYS. local: read-only files under
  // ARCHIVE_DIR, which whoever controls the host can still rewrite (docs/runbooks/worm-archive.md).
  ARCHIVE_STORE: z.enum(['local', 's3']).default('local'),
  ARCHIVE_DIR: z.string().default(here('../../../.data/archive')),
  ARCHIVE_S3_BUCKET: optional,
  ARCHIVE_LOCK_MODE: z.enum(['GOVERNANCE', 'COMPLIANCE']).default('GOVERNANCE'),
  ARCHIVE_RETENTION_DAYS: z.coerce.number().int().min(1).max(36_500).default(3650),
  // How long after a row is written it is archived at the earliest, so a transaction still open is not cut off.
  ARCHIVE_LAG_SECONDS: z.coerce.number().int().min(60).max(86_400).default(600),
  // Days the nightly verifier alerts, on every run, about the restore acknowledgement in force after the store wrote it
  // (#2020, docs/runbooks/worm-archive.md).
  ARCHIVE_RESTORE_ALERT_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  // Fiscal year archive packages (issue #922) in the STORAGE=s3 bucket: lock each part in ARCHIVE_LOCK_MODE for this
  // many days (the bucket needs Object Lock). 0: the bucket's default retention, if any. Local disk has no lock.
  S3_ARCHIVE_LOCK_DAYS: z.coerce.number().int().min(0).max(36_500).default(0),
  // Retention holds on evidence files (issue #1009): the original file of every posted invoice is held in the STORAGE=s3
  // bucket for this many days from its posting, in GOVERNANCE mode (the bucket needs Object Lock). 3650 (10 years,
  // Accounting Law 88/2015 Art. 41) until the accountant says otherwise; raising it lengthens existing holds, lowering
  // it never shortens one. 0: no holds. Local disk has no holds.
  EVIDENCE_LOCK_DAYS: z.coerce.number().int().min(0).max(36_500).default(3650),
  // Staged upload completions one API process runs at once (issue #223): each buffers the staged file (up to 25 MB)
  // while it hashes and writes it. Past it, and past half of it for one user, completions answer 503 UPLOAD_BUSY with
  // Retry-After and their grant stays unused. Uploads through POST /api/files (#432) get twice as many slots, on the
  // same terms (bulk intake sends its documents three at a time).
  UPLOAD_COMPLETE_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(4),
  // How long a request may take to arrive whole, in seconds (Node's requestTimeout, #2780). Node's own 300 s cannot carry a 2 GB
  // meeting recording that is uploaded through the kernel (STORAGE=local, or a raw body) over a slow uplink: 2 GB in 300 s needs
  // 6.7 MB/s. The default is 45 minutes (about 1 MB/s). With STORAGE=s3 the app and the extension send media straight to the bucket by a
  // presigned grant, so the kernel receives only a small request and the default matters less; set 300 to keep Node's own limit.
  // A request that stops sending for a minute is cut whatever this is (upload-timeouts.ts). The most is the staging sweep's age
  // (STAGING_MAX_AGE_MS, one hour) less a 5 minute margin (#2843 N5): a raw upload is staged under staging/ while it arrives, and a
  // request that may outlive the sweep could have its staged object deleted under it.
  MEDIA_UPLOAD_REQUEST_TIMEOUT_S: z.coerce.number().int().min(300).max(MEDIA_UPLOAD_REQUEST_TIMEOUT_MAX_S).default(2700),
  // Presigned upload grants (kernel.file.upload.begin) one user may open per org in any rolling minute, counted in the
  // database across API instances (issue #223). Bounds the staging objects an abandoned upload loop leaves behind.
  UPLOAD_BEGIN_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(20),
  // Excel and XML exports of the books (/api/export/*) one API process runs at once (#2121): each holds its rows and
  // the finished file in memory and compresses it. Past it, and past two for one user, an export answers 503
  // EXPORT_BUSY with Retry-After. Per process, like UPLOAD_COMPLETE_CONCURRENCY.
  EXPORT_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  // Org exports (issue #212, plan §7.9): kept EXPORT_RETENTION_DAYS (35 to 90) after they are made, then deleted by the
  // worker's daily retention job.
  EXPORT_RETENTION_DAYS: z.coerce.number().int().min(35).max(90).default(35),
  // The operator's org-purge role (issue #1024) runs only this many days after the org's newest export. The database
  // refuses fewer than 30 whatever this says.
  ORG_PURGE_MIN_DAYS: z.coerce.number().int().min(30).max(3650).default(30),
  // The AES-256-GCM key that seals org exports at rest: 32 random bytes as base64 or hex (openssl rand -base64 32). The
  // API (downloads) and the worker (exports) need the same key. Required on a public PUBLIC_URL; without it (local URLs
  // only) exports are stored unencrypted.
  EXPORT_ENCRYPTION_KEY: optional,
  // Earlier keys, comma separated, kept only to read exports sealed before a rotation, until those expired.
  EXPORT_ENCRYPTION_KEY_PREVIOUS: optional,
  // Supabase Auth (GoTrue). Self-host: the kernel proxies /auth/v1 to AUTH_UPSTREAM_URL.
  AUTH_UPSTREAM_URL: optional,
  PUBLIC_AUTH_URL: optional,
  PUBLIC_AUTH_ANON_KEY: optional,
  AUTH_JWT_SECRET: optional,
  // The context token key (#1822, ADR-0028 section 9): base64 of 32 to 64 random bytes (`node dist/main.js
  // context-token-key` prints one). The same value goes to the migrate step, which installs it in the database, and to
  // the kernel, which signs a token with it for every user context it enters. Required by the API: the database lets
  // ludy_app enter a user's context only with such a token. LUDY_CONTEXT_TOKEN_KEY wins; else
  // LUDY_CONTEXT_TOKEN_KEY_FILE names a file holding it, which the migrate step creates with a fresh key when it is
  // missing (the compose stack's `context-token` volume) and every other role only reads.
  LUDY_CONTEXT_TOKEN_KEY: optional,
  LUDY_CONTEXT_TOKEN_KEY_FILE: optional.pipe(z.string().startsWith('/', 'LUDY_CONTEXT_TOKEN_KEY_FILE is an absolute path').optional()),
  AUTH_JWKS_URL: optional,
  // Required (ADR-0028): the `iss` every access token must carry. Bundled Supabase Auth: GOTRUE_JWT_ISSUER.
  AUTH_ISSUER: optional,
  AUTH_AUDIENCE: z.string().default('authenticated'),
  // Session status source (ADR-0028): db reads Supabase Auth's tables in the shared database (self-host); jwt
  // (Ludy Cloud, or any remote Supabase Auth) trusts the verified token until its exp, plus Ludy's own session
  // records, and confirms every R3 command live with Supabase Auth; off checks only Ludy's own records and never
  // calls Auth (local URLs only). Unset: db when AUTH_UPSTREAM_URL is set (bundled Supabase Auth), jwt otherwise.
  // Empty counts as unset (compose passes the line through empty), so the derived default below applies.
  AUTH_SESSION_CHECK: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(['db', 'jwt', 'off']).optional()),
  // Vendor-neutral external OIDC/JWT organization sync mode (ADR-0068, #8037): off (default, zero behavioral change
  // for standalone self-host) or jwt (parse verified JWT organizations/active_org_id claims and JIT sync on me.get).
  EXTERNAL_ORG_SYNC_MODE: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(['off', 'jwt']).default('off')),
  // Who may use this deployment (issue #2704, auth-access.ts): exact addresses and `@domain` entries, comma or space
  // separated. Unset: every holder of a valid token. Set it when AUTH_ISSUER and AUTH_JWKS_URL name an identity provider
  // that serves other people too; a token for any other address is refused with 403 ACCOUNT_NOT_ALLOWED.
  AUTH_ALLOWED_EMAILS: optional.transform((value, ctx): readonly string[] => {
    if (value === undefined) return [];
    const { entries, invalid } = parseAllowedEmails(value);
    if (invalid.length > 0) {
      ctx.addIssue({ code: 'custom', message: `not an email address or @domain: ${invalid.join(', ')}` });
      return z.NEVER;
    }
    // Set but listing nobody (`,` or an empty variable in a template) would read as no limit: fail closed instead.
    if (entries.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'lists no address or @domain; unset it to allow every account' });
      return z.NEVER;
    }
    return entries;
  }),
  // The sign-in buttons the app shows besides email and password (issue #2704, auth-oauth-providers.ts): provider ids the
  // identity provider has enabled, at most 12. They reach the app through /api/config; Ludy holds no credential for them.
  AUTH_OAUTH_PROVIDERS: optional.transform((value, ctx): readonly string[] => {
    if (value === undefined) return [];
    const { providers, invalid } = parseOauthProviders(value);
    if (invalid.length > 0) {
      ctx.addIssue({ code: 'custom', message: `not a provider id (lower-case letters, digits and _, at most ${MAX_OAUTH_PROVIDERS} of them): ${invalid.join(', ')}` });
      return z.NEVER;
    }
    return providers;
  }),
  // The identity provider's hosted login page (issue #2704, auth-hosted-login.ts, docs/contracts/hosted-login.md): the page the
  // app sends the browser to, the endpoint it redeems the returned one-time code at (PKCE) for a Supabase Auth session, and the
  // words on the button. Both addresses or neither; public addresses, no secret.
  AUTH_HOSTED_LOGIN_URL: optional,
  AUTH_HOSTED_LOGIN_TOKEN_URL: optional,
  AUTH_HOSTED_LOGIN_NAME: optional,
  // The one OAuth client whose Supabase Auth access tokens this deployment accepts (issue #4704, ADR-0028 amendment
  // 2026-11-24, auth-oauth.ts): the client id of the OAuth App the identity provider registered for this deployment, a UUID.
  // Unset: every token issued to an OAuth client stays refused, as before. Set: a token whose `client_id` equals it is
  // accepted, every other client's is still refused, in every session check mode and at the /auth/v1 proxy.
  AUTH_OAUTH_CLIENT_ID: optional.transform((value, ctx): string | undefined => {
    if (value === undefined) return undefined;
    const id = parseOauthClientId(value);
    if (id === null) {
      ctx.addIssue({ code: 'custom', message: 'is the UUID the identity provider gave the OAuth App' });
      return z.NEVER;
    }
    return id;
  }),
  // How people sign in (issue #4704): `form` (default) is the sign-in screen with email and password; `oauth` shows only
  // "Continue with <AUTH_OAUTH_NAME>" and sends people to the identity provider's OAuth App. Boot refuses `oauth` unless its
  // settings are complete (auth-oauth.ts).
  AUTH_SIGN_IN: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(['form', 'oauth']).default('form')),
  // The words on the OAuth button ("Continue with ..."): a plain label, at most 40 characters.
  AUTH_OAUTH_NAME: optional,
  // Public landing URL the browser navigates to after local sign-out in AUTH_SIGN_IN=oauth mode (#12672).
  // Unset: stay on /login with the manual sign-in button (self-hosted default).
  AUTH_POST_LOGOUT_URL: optional,
  // Policy P11: R3 needs MFA in the last 5 minutes. off is accepted on local URLs only.
  AUTH_STEP_UP: z.enum(['required', 'off']).default('required'),
  // Mirrors GOTRUE_MAILER_AUTOCONFIRM so the kernel can refuse unsafe public deployments.
  AUTH_AUTOCONFIRM: z.enum(['true', 'false']).default('false'),
  // Per-client budget for the emails the bundled Supabase Auth sends (sign-up confirmation, recovery, magic link and
  // OTP codes, resend, email change, reauthentication), enforced by the /auth/v1 proxy in the database across API
  // instances (#190): at most AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR per client address (IPv6: per /64) in any rolling
  // hour, and one per recipient every AUTH_EMAIL_ADDRESS_INTERVAL_SECONDS. AUTH_RATE_LIMIT_EMAIL_SENT is Supabase
  // Auth's deployment-wide budget (GOTRUE_RATE_LIMIT_EMAIL_SENT, per hour); when set, a public deployment refuses to
  // start unless it takes at least EMAIL_BUDGET_MIN_CLIENTS client addresses to use it up.
  // Who may create an account (#350), enforced by the /auth/v1 proxy in front of the bundled Supabase Auth: open (the
  // default; AUTH_DISABLE_SIGNUP still closes sign-up), invite_only (an email with a valid member invite) or allowlist
  // (an email at one of AUTH_SIGNUP_ALLOWED_DOMAINS, comma separated, or with a valid invite). See auth-signup-policy.ts.
  AUTH_SIGNUP_POLICY: optional.pipe(z.enum(SIGNUP_POLICIES).optional()).transform((v) => v ?? 'open'),
  AUTH_SIGNUP_ALLOWED_DOMAINS: optional.transform((value, ctx): readonly string[] => {
    if (value === undefined) return [];
    const { domains, invalid } = parseAllowedDomains(value);
    if (invalid.length > 0) {
      ctx.addIssue({ code: 'custom', message: `not a domain: ${invalid.join(', ')}` });
      return z.NEVER;
    }
    return domains;
  }),
  // Under allowlist, a sign-up at an allowed domain is refused when the address holds an invite and the request lacks
  // its token, so a refusal tells that the address is invited (#564). At most AUTH_SIGNUP_REFUSAL_LIMIT_PER_HOUR such
  // refusals per client (an IPv4 address or an IPv6 /48) and AUTH_SIGNUP_REFUSAL_GLOBAL_LIMIT_PER_HOUR for the whole
  // deployment (0, the default: no deployment limit, since a member who may invite could fill it) in any rolling hour;
  // past either, those sign-ups get 429. Unset or blank takes the default.
  AUTH_SIGNUP_REFUSAL_LIMIT_PER_HOUR: optional
    .transform((v) => (v === undefined ? 5 : Number(v)))
    .pipe(z.number().int().min(1).max(100_000)),
  AUTH_SIGNUP_REFUSAL_GLOBAL_LIMIT_PER_HOUR: optional
    .transform((v) => (v === undefined ? 0 : Number(v)))
    .pipe(z.number().int().min(0).max(100_000)),
  AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(5),
  AUTH_EMAIL_ADDRESS_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  AUTH_RATE_LIMIT_EMAIL_SENT: optional
    .transform((v) => (v === undefined ? undefined : Number(v)))
    .pipe(z.number().int().min(1).max(1_000_000).optional()),
  // Per-user limits on creating orgs (External-tenant gate T4), enforced in the database across API instances:
  // at most ORG_CREATE_LIMIT_PER_DAY in any rolling 24 hours and ORG_CREATE_LIMIT_TOTAL ever (closed orgs count).
  ORG_CREATE_LIMIT_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(5),
  ORG_CREATE_LIMIT_TOTAL: z.coerce.number().int().min(1).max(999_999).default(20),
  // Per-org limits on rotating the inbound email address (#113), enforced in the database across API instances:
  // at most INBOUND_ROTATE_LIMIT_PER_DAY in any rolling 24 hours and INBOUND_ROTATE_LIMIT_TOTAL ever. Every rotation
  // leaves a permanent tombstone, so the total bounds the ledger.
  INBOUND_ROTATE_LIMIT_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(3),
  INBOUND_ROTATE_LIMIT_TOTAL: z.coerce.number().int().min(1).max(999_999).default(50),
  // Member invite mails one address may get in any 24 hours from all orgs together (#185), enforced in the database
  // across API instances, on top of the per-org limits (50 invites per org and 3 per email in any 24 hours). An
  // org's first invite of an address in the window always passes; only repeats are refused.
  INVITE_LIMIT_PER_RECIPIENT_PER_DAY: z.coerce.number().int().min(1).max(1000).default(5),
  // Per-org abuse limits (#675), counted in the database over any 24 hours and enforced by the worker: an inbound
  // message or a document over a limit is kept and handled once the org is back under it, and its owners get a mail.
  // ORG_LIMIT_AI_COST_PER_DAY is in the unit of AI_PRICE_INPUT_PER_MTOK and AI_PRICE_OUTPUT_PER_MTOK (the price of one
  // million input and output tokens, for example USD); with no prices AI cost counts as zero and only pages bound it.
  ORG_LIMIT_INBOUND_EMAILS_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(300),
  ORG_LIMIT_ATTACHMENT_MB_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(1000),
  ORG_LIMIT_EXTRACTION_PAGES_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(1500),
  // The bytes an org's members may upload in any 24 hours, in megabytes (#7253, #7263, #7256, #7274): shared per-org
  // pool (no per-member share, so one member or extension/desktop token can consume the org's daily cap for everyone
  // until the sliding 24-hour window rolls over). Checked before a file is written on every member upload path and at
  // presigned staging grant begin; server-fetched platform recording imports are exempt. A file the org already stores
  // adds nothing. Past it an upload is refused with UPLOAD_LIMIT_REACHED, and so is one whose count cannot be read.
  // Capped at MAX_ORG_LIMIT_UPLOAD_MB_PER_DAY (95,367,431 MB) so byte counts never overflow numeric(20, 6).
  ORG_LIMIT_UPLOAD_MB_PER_DAY: z.coerce.number().int().min(1).max(MAX_ORG_LIMIT_UPLOAD_MB_PER_DAY).default(10_240),
  // Customer mail to the org's conversation address (#2439) has a budget of its own, so spam on a published address never defers an invoice.
  ORG_LIMIT_CONVERSATION_EMAILS_PER_DAY: z.coerce.number().int().min(1).max(999_999).default(300),
  ORG_LIMIT_AI_COST_PER_DAY: z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).default('20'),
  AI_PRICE_INPUT_PER_MTOK: z.string().regex(/^\d{1,6}(\.\d{1,6})?$/).default('0'),
  AI_PRICE_OUTPUT_PER_MTOK: z.string().regex(/^\d{1,6}(\.\d{1,6})?$/).default('0'),
  // Currency unit of AI_PRICE_INPUT_PER_MTOK, AI_PRICE_OUTPUT_PER_MTOK, AI_PRICE_AUDIO_PER_MIN, and org AI budget
  // limits (#7351): 'VND' or 'USD'. Unset by default so self-hosted deployments run with zero extra config; falls back
  // to BILLING_AI_CURRENCY when set, and fails fast if both are explicitly set to different values.
  AI_PRICE_CURRENCY: optional.pipe(zAiPriceCurrency.optional()),
  // The monthly AI budget (#2382) an org with none of its own gets, in the unit of the AI_PRICE_* prices: at 100% new model
  // calls are refused while the books keep working, and an owner can raise it for their org (an R3 command with a fresh
  // second factor). Unset: no default budget, so an org has none until an owner sets one. It counts only with prices set.
  AI_DEFAULT_MONTHLY_BUDGET: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().regex(/^\d{1,12}(\.\d{1,6})?$/).optional()),
  // Detective security alerts (#996): the worker alerts when one user acts in more than SECURITY_ALERT_ORG_THRESHOLD
  // orgs, or the deployment sees more than SECURITY_ALERT_REFUSAL_THRESHOLD refusals, within
  // SECURITY_ALERT_WINDOW_SECONDS, and on every owner or admin grant; a lasting signal repeats after
  // SECURITY_ALERT_REPEAT_MINUTES. Alerts go to the log, and to ALERT_WEBHOOK_URL when it is set (the prober's chat).
  // The same window holds the operational ALERT lines of each process (a failed export, a stopped sweep: #1993) to one
  // post per kind.
  SECURITY_ALERT_WINDOW_SECONDS: z.coerce.number().int().min(60).max(86_400).default(300),
  SECURITY_ALERT_ORG_THRESHOLD: z.coerce.number().int().min(1).max(1_000_000).default(20),
  SECURITY_ALERT_REFUSAL_THRESHOLD: z.coerce.number().int().min(1).max(1_000_000).default(500),
  SECURITY_ALERT_REPEAT_MINUTES: z.coerce.number().int().min(5).max(10_080).default(60),
  // Back-pressure (#894, plan §4.9): while the oldest unpublished outbox event is older than this, the worker stops
  // fetching agent, bulk mail, archive and retention jobs; interactive work keeps running.
  OUTBOX_LAG_PAUSE_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
  ALERT_WEBHOOK_URL: WEBHOOK_ENV.ALERT_WEBHOOK_URL,
  ALERT_WEBHOOK_FORMAT: WEBHOOK_ENV.ALERT_WEBHOOK_FORMAT,
  ALERT_TELEGRAM_CHAT_ID: WEBHOOK_ENV.ALERT_TELEGRAM_CHAT_ID,
  ALERT_INSTANCE: WEBHOOK_ENV.ALERT_INSTANCE,
  // Bound on denied/failed audit rows (issue #162), counted in the database across API instances: in each fixed
  // window of REFUSAL_AUDIT_WINDOW_SECONDS, an actor's refusals get an audit row until the actor has
  // REFUSAL_AUDIT_LIMIT_PER_ACTOR or the org REFUSAL_AUDIT_LIMIT_PER_ORG refusals in it; later ones are only counted
  // (ludy_kernel.refusal_tally). The first refusal of each command and code of an actor in a window is always audited,
  // so are an actor's first REFUSAL_AUDIT_RESERVE_PER_ACTOR refusals whatever the org's count, and security-relevant
  // refusals (FORBIDDEN, STEP_UP_REQUIRED, 404s and the like) up to the actor's own limit. The worker deletes tally
  // windows older than REFUSAL_TALLY_RETENTION_DAYS.
  REFUSAL_AUDIT_LIMIT_PER_ACTOR: z.coerce.number().int().min(1).max(999_999).default(50),
  REFUSAL_AUDIT_LIMIT_PER_ORG: z.coerce.number().int().min(1).max(999_999).default(500),
  REFUSAL_AUDIT_RESERVE_PER_ACTOR: z.coerce.number().int().min(0).max(999_999).default(10),
  REFUSAL_AUDIT_WINDOW_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  REFUSAL_TALLY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  // The credential key seals channel tokens (ADR-0025): 32 bytes as base64 or 64 hex characters. It never goes in the
  // database. CREDENTIAL_KEY wins; else CREDENTIAL_KEY_FILE names a file holding it, created with a fresh key when
  // missing (the all-in-one container). CREDENTIAL_KEY_PREVIOUS still opens tokens sealed before a rotation
  // (docs/runbooks/credential-key.md). Without a key no channel can be connected.
  CREDENTIAL_KEY: optional,
  CREDENTIAL_KEY_FILE: optional,
  CREDENTIAL_KEY_PREVIOUS: optional,
  // Dedicated HMAC-SHA256 key ring for signed Email E6 unsubscribe and preference links (/-/u/<token> and
  // mailto:unsubscribe+<token>@INBOUND_DOMAIN; #543, Email plan 3.8 & 3.11): 32 random bytes as base64 or 64 hex
  // characters, kept separate from every other deployment key. EMAIL_UNSUBSCRIBE_KEY_PREVIOUS holds comma-separated
  // previous keys accepted during rotation (at least 12 months of overlap).
  EMAIL_UNSUBSCRIBE_KEY: optional,
  EMAIL_UNSUBSCRIBE_KEY_FILE: optional.pipe(z.string().startsWith('/', 'EMAIL_UNSUBSCRIBE_KEY_FILE is an absolute path').optional()),
  EMAIL_UNSUBSCRIBE_KEY_PREVIOUS: optional,
  // Configurable deployment-wide default monthly marketing send cap per organization (overridable per org in marketing_setting.monthly_send_cap).
  EMAIL_DEFAULT_MONTHLY_SEND_CAP: z.coerce.number().int().min(1).max(10_000_000).default(10_000),
  // The MCP endpoint and its embedded OAuth 2.1 authorization server (ADR-0051 decision 2, ADR-0032, #2975, #9026). Off by default. On: OAUTH_JWKS is the
  // private key set (a JSON Web Key Set with at least one ES256 key that has a `kid`) the access tokens are signed with, OAUTH_COOKIE_KEYS signs the
  // authorization server's short-lived cookies (one or more secrets of 32 characters or more, comma separated, the first signs), and when APP_URL is
  // another origin than PUBLIC_URL (for example https://app.ludy.vn with https://api.ludy.vn), both origins must be https while the OAuth issuer,
  // metadata, consent page and interaction cookies stay strictly first-party on PUBLIC_URL. Nothing is generated at boot.
  OAUTH_SERVER: z.enum(['on', 'off']).default('off'),
  OAUTH_JWKS: optional,
  OAUTH_COOKIE_KEYS: optional,
  // Origins a browser-based MCP client may call from (comma separated, each an origin). Unset: none; a client that sends no Origin header (every
  // desktop and server client) is not affected. A request with an Origin outside the list is refused with 403 (the MCP transport rule against DNS rebinding).
  MCP_ALLOWED_ORIGINS: optional,
  // OpenAI Apps / Connectors Directory domain verification token (#9027, docs/plan/mcp-directory-submission.md):
  // served verbatim at GET /.well-known/openai-apps-challenge when set; unset or empty returns 404.
  OPENAI_APPS_CHALLENGE_TOKEN: z
    .string()
    .optional()
    .transform((raw, ctx): string | undefined => {
      if (raw === undefined) return undefined;
      if (hasControlOrNonAscii(raw)) {
        ctx.addIssue({
          code: 'custom',
          message: 'OPENAI_APPS_CHALLENGE_TOKEN must be a single-line printable ASCII token with no control characters or newlines',
        });
        return z.NEVER;
      }
      const trimmed = raw.trim();
      if (trimmed === '') return undefined;
      if (trimmed.length > OPENAI_APPS_CHALLENGE_TOKEN_MAX) {
        ctx.addIssue({
          code: 'custom',
          message: `OPENAI_APPS_CHALLENGE_TOKEN must be at most ${OPENAI_APPS_CHALLENGE_TOKEN_MAX} characters`,
        });
        return z.NEVER;
      }
      return trimmed;
    }),
  // Calls per minute one grant may make before the endpoint answers 429, and the cap of concurrent calls of one grant.
  MCP_GRANT_PER_MINUTE: z.coerce.number().int().min(1).max(6000).default(60),
  MCP_GRANT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  // The writes one grant may make in a minute through the Engage write tools (E2, #3861); a client that loops is answered 429 before anything runs.
  MCP_GRANT_WRITES_PER_MINUTE: z.coerce.number().int().min(1).max(600).default(20),
  // Rows of business data one grant may read per UTC day (the sum of the rows its tool calls return). A call that starts under the budget may end over it by one answer.
  MCP_GRANT_DAILY_ROWS: z.coerce.number().int().min(1).max(1_000_000).default(2000),
  // Drafts one grant, and all the grants of one organization together, may make per UTC day through ludy_social_draft_create and ludy_social_draft_revise (#3253, #6510): a database-backed cap on top of the per-minute budget, so a client that
  // loops cannot flood the Review tab. Each draft is one row a person must review or archive; an attempt that fails after the charge counts too. A refusal says it starts again at midnight Vietnam time (00:00 UTC+7).
  MCP_GRANT_DAILY_DRAFTS: z.coerce.number().int().min(1).max(100_000).default(40),
  MCP_ORG_DAILY_DRAFTS: z.coerce.number().int().min(1).max(1_000_000).default(120),
  // Dynamic client registrations one address may make per minute, and all addresses together (RFC 7591 is public by protocol).
  OAUTH_REGISTER_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(10),
  OAUTH_REGISTER_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(120),
  // The offline sandbox channel (Social plan §3.5): connect and publish without any platform account.
  CHANNEL_SANDBOX: z.enum(['true', 'false']).default('true'),
  // The offline sandbox e-invoice provider (ADR-0044, #2500, #2502): series and drafts are made, and invoices issued, without any provider account. Left out, it is on for a
  // local PUBLIC_URL and off for a public one; set to true on a public deployment that runs the finance module it is refused, since what it issues is read into a sale of the books.
  EINVOICE_SANDBOX: optional.pipe(z.enum(['true', 'false']).optional()),
  // The real e-invoice adapters this deployment offers (#2503), a comma-separated list of adapter ids; `misa` is MISA meInvoice. Off by default, and naming `misa` is refused
  // until the issues its gates name (MISA_GATES in @ludy/einvoice) are done and written in issue #2503. The offline sandbox has its own switch, EINVOICE_SANDBOX.
  EINVOICE_PROVIDERS: z
    .string()
    .default('')
    .refine((value) => value.split(',').every((id) => id.trim() === '' || /^[a-z][a-z0-9_]{0,21}$/.test(id.trim())), 'a comma-separated list of adapter ids'),
  // The marketplace adapters this deployment offers (#2519), a comma-separated list of adapter ids; `sandbox` is the offline provider, which serves a few recorded orders for each platform
  // without any seller account. Off unless asked for here (`docker compose up` asks for it), so a deployment shows no marketplace connection until it has an adapter. What an adapter
  // reads is only staged, in the Inbox, for a member to confirm; nothing is written until they do.
  MARKETPLACE_PROVIDERS: z
    .string()
    .default('')
    .refine((value) => value.split(',').every((id) => id.trim() === '' || /^[a-z][a-z0-9_]{0,21}$/.test(id.trim())), 'a comma-separated list of adapter ids'),
  // Comma-separated adapter ids whose income leg is active (#4306); defaults empty so an unverified income reader (such as Lazada before #2522) stays off until explicitly enabled.
  MARKETPLACE_INCOME_PROVIDERS: z
    .string()
    .default('')
    .refine((value) => value.split(',').every((id) => id.trim() === '' || /^[a-z][a-z0-9_]{0,21}$/.test(id.trim())), 'a comma-separated list of adapter ids'),
  // Comma-separated adapter ids whose outbound stock write-back writer is active (#7360, Build 14e-1, Refs #2525); defaults empty so no real platform receives stock writes until explicitly opted in.
  MARKETPLACE_STOCK_WRITEBACK_PROVIDERS: z
    .string()
    .default('')
    .refine((value) => value.split(',').every((id) => id.trim() === '' || /^[a-z][a-z0-9_]{0,21}$/.test(id.trim())), 'a comma-separated list of adapter ids'),
  // The marketplaces whose app-level PUSH (#5491 slices 4 and 5: POST /api/marketplace/<adapter>/webhook, the one callback address of Ludy's own partner app) this deployment takes, a comma-separated list of
  // `lazada`, `tiktok_shop` and `shopee`. An adapter's app route, its worker relay entry and the card that says Ludy receives the marketplace's notifications are on only when the adapter is listed HERE and its
  // partner app (below) is set; every other connection is read every 15 minutes. Unset: `lazada` only (it is live since slice 4, so unset changes nothing). Empty: none. Add `tiktok_shop` and `shopee` only after
  // their callbacks are registered on the platform and the live check (#2522) has passed. A compose file passes it with `${MARKETPLACE_APP_PUSH-lazada}`: an unset variable passes `lazada`, an empty one passes empty (none).
  MARKETPLACE_APP_PUSH: z
    .string()
    .default('lazada')
    .refine((value) => value.split(',').every((id) => id.trim() === '' || ['lazada', 'tiktok_shop', 'shopee'].includes(id.trim())), 'a comma-separated list of lazada, tiktok_shop and shopee'),
  // Ludy's OWN Lazada partner app (#5491, owner decision 2026-11-21 on #2523), the app of Ludy Cloud: with both set AND `lazada` named in MARKETPLACE_PROVIDERS, a seller only presses Authorize and signs in to
  // Lazada, with no App Key or Secret of their own to register or type; the connection seals no app secret, the worker adds this one when it calls Lazada. Both or neither; unset, the own-app form stays (self-hosted).
  // The key is the app's public id; the SECRET is a secret of the deployment: never logged, never in an error, an answer, an audit row or a tenant row, never in the repository or a browser.
  MARKETPLACE_LAZADA_APP_KEY: optional,
  MARKETPLACE_LAZADA_APP_SECRET: optional,
  // Ludy's OWN TikTok Shop partner app (#5491, slice 2): the same, for TikTok Shop. Three values, all or none: the app's key and secret (Partner Center, the app) and its Service ID (the id of the consent page, public).
  // The Service ID is the connection's public id; the key and the SECRET are secrets of the deployment, never logged, never in an error, an answer, an audit row or a tenant row.
  MARKETPLACE_TIKTOK_APP_KEY: optional,
  MARKETPLACE_TIKTOK_APP_SECRET: optional,
  MARKETPLACE_TIKTOK_SERVICE_ID: optional,
  // Ludy's OWN Shopee partner app (#5491, slice 3): the same, for Shopee. The partner id is the app's public id (kept in the clear beside the connection, named on the consent page); the partner KEY is a secret of the
  // deployment: never logged, never in an error, an answer, an audit row or a tenant row, and never in a browser (the seller's own key is typed in the browser for the own-app model; this one is not). Both or neither.
  MARKETPLACE_SHOPEE_PARTNER_ID: optional,
  MARKETPLACE_SHOPEE_PARTNER_KEY: optional,
  // The integrator's ClientID that MISA issued for the MISA AMIS Kế toán API (#3854): a SECRET of the deployment (it is also the key that signs the callbacks of AMIS), never logged, never in an
  // error or an audit row. Unset, the connector is off: the card says so and no route that uses it is reachable. Ludy Cloud sets DOS's own; a self-hoster sets the one MISA issued to their app.
  MISA_AMIS_CLIENT_ID: optional.pipe(z.string().regex(/^[0-9A-Za-z._-]{8,128}$/, 'MISA_AMIS_CLIENT_ID is not in the shape of a ClientID').optional()),
  // The push of vouchers to MISA AMIS (S3b, #3902) is OFF unless this is `on`, and it needs MISA_AMIS_CLIENT_ID. It stays off until the sandbox check (docs/runbooks/misa-amis-sandbox-check.md) has confirmed what the push assumes; only the coordinator runs that check and sets this.
  MISA_AMIS_PUSH: optional.pipe(z.enum(['on', 'off']).optional()),
  // The integrator's ClientID for the MISA ASP API (#4111, S2 of #4103): one per product (the plan counts approved apps per product; where MISA issued one value for both it is set twice). A SECRET of the
  // deployment like MISA_AMIS_CLIENT_ID, never logged, never in an error or an audit row. Unset, the ASP product is off: the connect dialog does not offer it and no route that uses it is reachable.
  MISA_ASP_CLIENT_ID: optional.pipe(z.string().regex(/^[0-9A-Za-z._-]{8,128}$/, 'MISA_ASP_CLIENT_ID is not in the shape of a ClientID').optional()),
  // The push of vouchers to MISA ASP (S4, #4113) is OFF unless this is `on`, and it needs MISA_ASP_CLIENT_ID: a switch of its own, apart from MISA_AMIS_PUSH, so one product can be pushed while the other is not.
  // It stays off until the sandbox check of ASP (docs/runbooks/misa-amis-sandbox-check.md) has confirmed what the push assumes; only the coordinator runs that check and sets this.
  MISA_ASP_PUSH: optional.pipe(z.enum(['on', 'off']).optional()),
  // The offline sandbox bank feed (ADR-0039, #2044): off unless asked for, so a deployment shows no bank feed until it
  // has one.
  BANK_FEED_SANDBOX: z.enum(['true', 'false']).default('false'),
  // The secret the sandbox bank feed's signed notices are checked with (POST /api/bank-feed/bank_sandbox/webhook); unset:
  // the sandbox takes no notices. At least 32 characters.
  BANK_FEED_SANDBOX_WEBHOOK_SECRET: optional,
  // The Tingee bank feed (ADR-0039, #2045): off unless asked for, so a deployment reaches no bank service and shows no Tingee connect until it has one. Each org registers its own Tingee account and
  // gives its Client ID and Secret Token (sealed per org, never in this configuration); this switch only turns the adapter on. It needs the credential key (CREDENTIAL_KEY).
  BANK_FEED_TINGEE: z.enum(['true', 'false']).default('false'),
  // Points the Tingee adapter at Tingee's UAT host instead of production, for the UAT run (S5): only with BANK_FEED_TINGEE=true, never on a public deployment.
  BANK_FEED_TINGEE_UAT: z.enum(['true', 'false']).default('false'),
  // The SePay bank feed (ADR-0039, S2 of #5492): off unless asked for, so a deployment reaches no bank service and shows no SePay connect until it has one. Each org makes its own API token in its own SePay
  // dashboard and gives it (sealed per org, never in this configuration); this switch only turns the adapter on. It needs the credential key (CREDENTIAL_KEY).
  BANK_FEED_SEPAY: z.enum(['true', 'false']).default('false'),
  // Points the SePay adapter at SePay's sandbox host instead of production, for the UAT run (S5): only with BANK_FEED_SEPAY=true, never on a public deployment.
  BANK_FEED_SEPAY_SANDBOX: z.enum(['true', 'false']).default('false'),
  // Global read-only bank feeds (ADR-0039, Wave 26-2 #12947): all off by default so `docker compose up` reaches no external host.
  BANK_FEED_WISE: z.enum(['true', 'false']).default('false'),
  BANK_FEED_WISE_SANDBOX: z.enum(['true', 'false']).default('false'),
  BANK_FEED_STRIPE: z.enum(['true', 'false']).default('false'),
  BANK_FEED_PLAID: z.enum(['true', 'false']).default('false'),
  BANK_FEED_PLAID_SANDBOX: z.enum(['true', 'false']).default('false'),
  BANK_FEED_PLAID_CLIENT_ID: optional,
  BANK_FEED_PLAID_SECRET: optional,
  BANK_FEED_GOCARDLESS: z.enum(['true', 'false']).default('false'),
  BANK_FEED_GOCARDLESS_SECRET_ID: optional,
  BANK_FEED_GOCARDLESS_SECRET_KEY: optional,
  // The offline sandbox ad platform (ADR-0040, #2217): connect a test ad account and read made-up daily figures without any
  // platform account. Left out, it is on for a local PUBLIC_URL and off for a public one (compose passes it through empty). Its figures
  // reach no books: the ads screen only shows them beside the ledger's total.
  ADS_SANDBOX: optional.pipe(z.enum(['true', 'false']).optional()),
  // Whether the worker may create the objects of an approved campaign at Meta (#2296, W2-3: a campaign, an ad set, a creative and an ad, every one PAUSED; nothing
  // un-pauses). Off by default: with it off a launch on a Meta account stays queued, untouched. It is for the owner's own live check on a stack the owner runs;
  // a public deployment refuses it until the activation, the pause on switch-off (W2-4) and the live-check runbook (W2-5) are on main.
  ADS_LIVE_LAUNCH: z.enum(['true', 'false']).default('false'),
  // Bluesky (S9): accounts connect with an app password, no app of the deployment's own is needed. On unless false.
  CHANNEL_BLUESKY: z.enum(['true', 'false']).default('true'),
  // Telegram channels (#747): a bot the shop makes with @BotFather posts to its channel; no app of the deployment's own is
  // needed. On unless false.
  CHANNEL_TELEGRAM: z.enum(['true', 'false']).default('true'),
  // Mastodon (#748): an account on any instance connects with an access token made in its settings; every call to an
  // instance goes through the egress guard. On unless false.
  CHANNEL_MASTODON: z.enum(['true', 'false']).default('true'),
  // Discord channels (#832): a server admin makes a webhook in the channel's settings and pastes its URL; no app of the
  // deployment's own is needed. On by default, like Telegram.
  CHANNEL_DISCORD: z.enum(['true', 'false']).default('true'),
  // WordPress sites (#833): a user of a self-hosted or WordPress.com Business site connects with an application password;
  // every call to a site goes through the egress guard. On unless false.
  CHANNEL_WORDPRESS: z.enum(['true', 'false']).default('true'),
  // The deployment's Meta app (Facebook Pages, Social plan S6). Set both to offer Facebook Pages; neither hides them.
  // The app's valid OAuth redirect URI is APP_URL/channels/oauth/facebook_page/callback.
  CHANNEL_META_APP_ID: optional,
  CHANNEL_META_APP_SECRET: optional,
  // The secret CHANNEL_META_APP_SECRET replaces while Meta may still sign webhook notices with it during a rotation (conversation core CV2, #2307).
  CHANNEL_META_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for the Pages app (#6020; overrides global CHANNEL_META_PREVIOUS_SIGNATURES).
  CHANNEL_META_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // A separate Meta app for Instagram (#2212), for an operator whose Pages app cannot carry the Instagram use case. Both or neither;
  // unset, Instagram keeps using the Meta app above. Its valid OAuth redirect URI is APP_URL/channels/oauth/instagram/callback.
  CHANNEL_INSTAGRAM_APP_ID: optional,
  CHANNEL_INSTAGRAM_APP_SECRET: optional,
  // The secret CHANNEL_INSTAGRAM_APP_SECRET replaces while Meta may still sign webhook notices or deletion requests match pre-rotation grants (#2776).
  CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for the separate Instagram app (#6020).
  CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // The verify token Meta sends on GET /api/channels/facebook/webhook when subscribing the app's Page webhook (conversation core CV2, #2307).
  // Set alongside CHANNEL_META_APP_ID and CHANNEL_META_APP_SECRET, the route /api/channels/facebook/webhook exists and Page comment notices are taken in.
  CHANNEL_META_WEBHOOK_VERIFY_TOKEN: optional,
  // Global fallback for whether Meta *_PREVIOUS secrets are accepted when verifying webhook HMACs (Pages, Instagram, Threads, WhatsApp) and data
  // deletion signed_request signatures during a rotation overlap window (#5969, #6020). Per-app CHANNEL_*_APP_PREVIOUS_SIGNATURES[_UNTIL] settings
  // override this global fallback; unset or true keeps accepting *_PREVIOUS signatures unless an *_UNTIL window has expired (or is malformed), while
  // false restricts signature checks to current secrets and keeps *_PREVIOUS active for platformUserHash data deletion matching.
  CHANNEL_META_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).default('true')),
  CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL'),
  // Reconcile recent comments on connected Facebook Pages that granted pages_read_user_content (conversation core CV2, #2307).
  CHANNEL_FACEBOOK_HISTORY: z.enum(['true', 'false']).default('true'),
  // Reconcile the replies under recent posts of connected Threads profiles that opted in to reading replies (#3133). Nothing is read for a
  // profile without the opt-in, so the default is on, as Facebook's.
  CHANNEL_THREADS_HISTORY: z.enum(['true', 'false']).default('true'),
  // Poll the comments of connected YouTube channels whose owner opted in (#3134). Each connection has its own daily unit budget; the default is on,
  // since nothing is read for a channel without the opt-in.
  CHANNEL_YOUTUBE_HISTORY: z.enum(['true', 'false']).default('true'),
  CHANNEL_GOOGLE_BUSINESS_HISTORY: z.enum(['true', 'false']).default('true'),
  // Poll TikTok Shop buyer chat threads for active `tiktok_shop` connections (#8186). Off by default until partner app CS scope is live.
  CHANNEL_TIKTOK_SHOP_HISTORY: z.enum(['true', 'false']).default('false'),
  // Fair-share daily Google/YouTube Data API quota cap per org across all its YouTube channels (polls, replies, and hides, #3149).
  // Default 1,000 units/day works out of the box for OPC/SMEs while preventing any single org from exhausting a shared 10,000-unit Google project.
  CHANNEL_YOUTUBE_ORG_DAILY_BUDGET: z.coerce.number().int().min(1).max(YOUTUBE_ORG_DAILY_BUDGET_MAX).default(YOUTUBE_ORG_DAILY_BUDGET_UNITS),
  CHANNEL_META_GRAPH_VERSION: z.string().regex(/^v\d{1,3}\.\d{1,2}$/).default('v24.0'),
  // WhatsApp Business, Cloud API (conversation core, #3131): the secret of the Meta app the WhatsApp product belongs to, which may be the Pages app's (set the same
  // value) or another app. Set, a business may connect its number by hand on the Channels screen (a system user token, the phone number id and the WABA id,
  // sealed) and the worker sends its replies with it; the secret also proves the Graph calls (appsecret_proof) and checks the webhook's X-Hub-Signature-256.
  // A credential: read from the environment only, never logged, stored or put in an answer.
  CHANNEL_WHATSAPP_APP_SECRET: optional,
  // The secret CHANNEL_WHATSAPP_APP_SECRET replaces while Meta may still sign notices with it during a rotation.
  CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for WhatsApp (#6020).
  CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // The verify token Meta sends on GET /api/channels/whatsapp/webhook when the callback URL is saved in the app dashboard. With the app secret above, the route
  // /api/channels/whatsapp/webhook exists and customers' messages to the connected numbers are taken in. A credential, as the secret is.
  CHANNEL_WHATSAPP_VERIFY_TOKEN: optional,
  // The hosts a customer's image on WhatsApp may be fetched from (conversation core CV5c, #3131): domain suffixes separated by commas, each matching the host itself
  // and its subdomains. Unset: the built-in list (WHATSAPP_MEDIA_HOSTS in @ludy/channel), which is [M] until the live check settles it. An image from any other
  // host is never fetched, and the connection's token is never sent to one.
  CHANNEL_WHATSAPP_MEDIA_HOSTS: optional,
  // The Meta app for ad accounts, read only (ADR-0040, #2218): set both to offer "Connect a Meta ad account" on the Ads
  // screen; neither hides it. It may be the same app as the Pages one above (a classic app holds Facebook Login and the
  // Marketing API together), so the same id and secret can be given twice; but a Meta user token carries every permission
  // the person ever granted that app, so with a shared app the ads token can also hold the Pages ones (the connection
  // records the full set), and a separate app keeps it to ads_read.
  // Valid OAuth redirect URI in Meta App Dashboard:
  // - Direct self-hosted mode (default): <APP_URL>/channels/oauth/meta_ads/callback (or <PUBLIC_URL>/channels/oauth/meta_ads/callback).
  // - External OAuth Hub mode (when `meta_ads` is listed in CHANNEL_OAUTH_HUB_PROVIDERS): <CHANNEL_OAUTH_HUB_URL>/oauth/meta-ads/callback,
  //   with the hub returning the browser to <APP_URL>/channels/oauth/meta_ads/callback.
  // The Graph version is CHANNEL_META_GRAPH_VERSION.
  CHANNEL_META_ADS_APP_ID: optional,
  CHANNEL_META_ADS_APP_SECRET: optional,
  // The secret CHANNEL_META_ADS_APP_SECRET replaces while deletion requests match pre-rotation ad-account grants (#2776).
  CHANNEL_META_ADS_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for Meta Ads read (#6020).
  CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // The Meta app for the write connection of an ad account, which can run ads (ADR-0043, #2294, W0b): set both to offer "Connect to run
  // ads" on the Ads screen (it also needs the org's switch on); neither hides it. It may be the read ads app above (the owner's own account:
  // a classic app holds Facebook Login and the Marketing API together) or an app of its own. A Meta permission belongs to the pair of the
  // app and the person, and a token of a shared app holds every permission the person ever granted it, the reading tokens of the same
  // person included: with the one app, switching running ads off closes the Meta reading connections too, and a deployment others reach
  // needs an app of its own (neither the read ads app nor the Pages app), so no reading token can hold the permission (#2366). Either
  // way Meta's data deletion callback verifies a request against this app's secret too, and finds the person's write grant by the hash
  // keyed with it; set the callback address in both apps.
  // Valid OAuth redirect URI in Meta App Dashboard:
  // - Direct self-hosted mode (default): <APP_URL>/channels/oauth/metawrite_ads/callback (or <PUBLIC_URL>/channels/oauth/metawrite_ads/callback).
  // - External OAuth Hub mode (when `metawrite_ads` is listed in CHANNEL_OAUTH_HUB_PROVIDERS): <CHANNEL_OAUTH_HUB_URL>/oauth/metawrite-ads/callback,
  //   with the hub returning the browser to <APP_URL>/channels/oauth/metawrite_ads/callback.
  // The Graph version is CHANNEL_META_GRAPH_VERSION.
  CHANNEL_META_ADS_WRITE_APP_ID: optional,
  CHANNEL_META_ADS_WRITE_APP_SECRET: optional,
  // The secret CHANNEL_META_ADS_WRITE_APP_SECRET replaces while deletion requests match pre-rotation ad-write grants (#2776).
  CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for Meta Ads write (#6020).
  CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // The Google Cloud OAuth web client for Google Ads, read only (ADR-0040, #2220): set both to offer "Connect a Google Ads
  // account" on the Ads screen; neither hides it. Each deployment brings its own Google Cloud project and OAuth client (no
  // developer token: Google sunset them in 2026-09), and the callback URI is APP_URL/channels/oauth/google_ads/callback.
  CHANNEL_GOOGLE_ADS_CLIENT_ID: optional,
  CHANNEL_GOOGLE_ADS_CLIENT_SECRET: optional,
  // The Google Cloud OAuth web client and developer token for Google Ads write connections (ADR-0043, #8082):
  // set all three together to offer connecting Google Ads accounts to run ads; leave all three empty to hide it.
  // Callback URI is APP_URL/channels/oauth/googlewrite_ads/callback.
  CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID: optional,
  CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET: optional,
  CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN: optional,
  // The LinkedIn Marketing API OAuth client for LinkedIn Ads, read only (ADR-0040, #7926): set both to offer "Connect a
  // LinkedIn Ads account" on the Ads screen; neither hides it. Callback URI is APP_URL/channels/oauth/linkedin_ads/callback.
  CHANNEL_LINKEDIN_ADS_CLIENT_ID: optional,
  CHANNEL_LINKEDIN_ADS_CLIENT_SECRET: optional,
  // The TikTok for Business Marketing API app for TikTok Ads, read only (ADR-0040, #7924): set both to offer "Connect a
  // TikTok Ads account" on the Ads screen; neither hides it. The callback URI is APP_URL/channels/oauth/tiktok_ads/callback.
  CHANNEL_TIKTOK_ADS_APP_ID: optional,
  CHANNEL_TIKTOK_ADS_APP_SECRET: optional,
  // The TikTok for Business Marketing API write app for TikTok Ads (ADR-0043 amendment #8074, #8084, slice W6b): set both
  // to offer "Connect to run ads" for TikTok Ads accounts (also needs the org's switch on); neither hides it. Separate from
  // CHANNEL_TIKTOK_ADS_APP_* so read-only reporting tokens stay isolated. Callback URI: APP_URL/channels/oauth/tiktokwrite_ads/callback.
  CHANNEL_TIKTOK_ADS_WRITE_APP_ID: optional,
  CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET: optional,
  // The X developer app OAuth 2.0 client for X Ads v12, read only (ADR-0040, #7925): set both to offer "Connect an X Ads
  // account" on the Ads screen; neither hides it. Separate from CHANNEL_X_* (Social posting) so ad-read scopes stay isolated,
  // and the callback URI is APP_URL/channels/oauth/x_ads/callback.
  CHANNEL_X_ADS_CLIENT_ID: optional,
  CHANNEL_X_ADS_CLIENT_SECRET: optional,
  // The X developer app OAuth 2.0 client for X Ads v12 write connections (ADR-0043, #8085): set both to offer
  // "Connect to run ads" on X Ads accounts (requires org switch on); neither hides it. Kept separate from
  // CHANNEL_X_ADS_* (read-only) and CHANNEL_X_* (Social posting), with callback URI APP_URL/channels/oauth/xwrite_ads/callback.
  CHANNEL_X_ADS_WRITE_CLIENT_ID: optional,
  CHANNEL_X_ADS_WRITE_CLIENT_SECRET: optional,
  // Optional external OAuth hub adapter for hosted Ads and Social connections (ADR-0025, #8077, #9255, #13206): unset by default
  // so self-hosted deployments keep direct OAuth with zero behavior change. When set, listed providers delegate OAuth
  // and token lifecycle to the pinned hub origin while Ludy stores only sealed hub pointers in its credential vault.
  // In hub mode, the platform app dashboard registers <CHANNEL_OAUTH_HUB_URL>/oauth/<slug>/callback (for Meta Ads:
  // `meta-ads` and `metawrite-ads`), and the hub redirects the browser back to <APP_URL>/channels/oauth/<provider>/callback.
  CHANNEL_OAUTH_HUB_URL: optional.transform((value, ctx): string | undefined => {
    if (value === undefined) return undefined;
    try {
      return normalizeOAuthHubBaseUrl(value);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'CHANNEL_OAUTH_HUB_URL must be a valid http(s) URL' });
      return z.NEVER;
    }
  }),
  CHANNEL_OAUTH_HUB_API_KEY: optional,
  CHANNEL_OAUTH_HUB_PROVIDERS: optional.transform((value, ctx): readonly OAuthHubProviderId[] => {
    if (value === undefined) return [];
    const items = value
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
    if (items.length === 0) return [];
    const unknown = items.filter((entry) => !isOAuthHubProvider(entry));
    if (unknown.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `CHANNEL_OAUTH_HUB_PROVIDERS contains unknown provider(s) ${unknown.join(', ')}; allowed: ${OAUTH_HUB_PROVIDERS.join(', ')}`,
      });
      return z.NEVER;
    }
    return [...new Set(items)] as OAuthHubProviderId[];
  }),
  CHANNEL_OAUTH_HUB_APP_ID: optional
    .transform((value) => value ?? DEFAULT_OAUTH_HUB_APP_ID)
    .pipe(z.string().regex(OAUTH_HUB_APP_ID_PATTERN, 'CHANNEL_OAUTH_HUB_APP_ID must match /^[a-z0-9][a-z0-9_-]{0,63}$/')),
  CHANNEL_OAUTH_HUB_APP_HEADER: optional
    .transform((value) => value ?? DEFAULT_OAUTH_HUB_APP_HEADER)
    .pipe(
      z
        .string()
        .refine(
          isValidOAuthHubAppHeader,
          'CHANNEL_OAUTH_HUB_APP_HEADER must be a valid non-reserved HTTP header name matching /^[A-Za-z0-9-]{1,64}$/',
        ),
    ),
  // The deployment's Zalo app, linked to the OAs it posts for (Social plan S6.4). Set both to offer Zalo OA. The app's
  // callback URL is APP_URL/channels/oauth/zalo_oa/callback.
  CHANNEL_ZALO_APP_ID: optional,
  CHANNEL_ZALO_APP_SECRET: optional,
  // The Zalo app's OA secret key (not the app secret): the key Zalo signs its webhook notices with (conversation core, #2304). Set, the
  // route POST /api/channels/zalo/webhook exists and customers' messages to the connected OAs are taken in. A credential: it is read from
  // the environment only, never logged, stored or put in an answer; rotate it by changing it in the Zalo app and here together.
  CHANNEL_ZALO_OA_SECRET_KEY: optional,
  // The key CHANNEL_ZALO_OA_SECRET_KEY replaces, kept while Zalo may still sign with it (a rotation in the console, then here).
  CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS: optional,
  // Read the OA's recent chats to fill what the webhook missed (conversation core CV5b, #2329): off until the live check has settled the
  // answers' shapes, the message ids above all (the history must name a message as the webhook does, or it would store it twice).
  CHANNEL_ZALO_HISTORY: z.enum(['true', 'false']).default('false'),
  // The hosts a customer's image on Zalo may be fetched from (conversation core CV5c, #2357): domain suffixes separated by commas, each
  // matching the host itself and its subdomains. Unset: the built-in list (ZALO_MEDIA_HOSTS in @ludy/channel), which is [S, U] until the
  // live check settles it (docs/runbooks/zalo-conversations-live-check.md row 18). An image from any other host is never fetched.
  CHANNEL_ZALO_MEDIA_HOSTS: optional,
  // The deployment's Threads app (the Threads use case of a Meta app has its own id), S9. Callback URL:
  // APP_URL/channels/oauth/threads/callback.
  CHANNEL_THREADS_APP_ID: optional,
  CHANNEL_THREADS_APP_SECRET: optional,
  // The secret CHANNEL_THREADS_APP_SECRET replaces while Threads webhooks or deletion requests match pre-rotation grants (#2776).
  CHANNEL_THREADS_APP_SECRET_PREVIOUS: optional,
  // Per-app signature cutover and optional timed expiry window for Threads (#6020).
  CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES: optional.pipe(z.enum(['true', 'false']).optional()),
  CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL: optionalMetaPreviousUntil('CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL'),
  // The deployment's LinkedIn app (Share on LinkedIn, Sign In with OpenID Connect), S9. Callback URL:
  // APP_URL/channels/oauth/linkedin/callback.
  CHANNEL_LINKEDIN_CLIENT_ID: optional,
  CHANNEL_LINKEDIN_CLIENT_SECRET: optional,
  // LinkedIn post counts (#797): true once the LinkedIn app has member post analytics (r_member_postAnalytics).
  CHANNEL_LINKEDIN_ANALYTICS: z.enum(['true', 'false']).default('false'),
  // LinkedIn Company Pages (#1077): true once the LinkedIn app has the Community Management API (w_organization_social,
  // r_organization_admin). Callback URL: APP_URL/channels/oauth/linkedin_page/callback.
  CHANNEL_LINKEDIN_ORGANIZATIONS: z.enum(['true', 'false']).default('false'),
  // A separate LinkedIn app for Company Pages: LinkedIn grants the Community Management API only to an app with no other
  // product, so a deployment that also posts as members sets these; without them pages use the member app above.
  CHANNEL_LINKEDIN_PAGE_CLIENT_ID: optional,
  CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET: optional,
  // The deployment's Google Cloud project for YouTube uploads (YouTube Data API v3, an OAuth web client), S9. Callback
  // URL: APP_URL/channels/oauth/youtube/callback.
  CHANNEL_GOOGLE_CLIENT_ID: optional,
  CHANNEL_GOOGLE_CLIENT_SECRET: optional,
  // Google Business Profile posts (#709), with the same Google project once Google has approved it for the Business
  // Profile APIs (Basic API Access). Off by default: an unapproved project gets no answer from them. Callback URL:
  // APP_URL/channels/oauth/google_business/callback.
  CHANNEL_GOOGLE_BUSINESS: z.enum(['true', 'false']).default('false'),
  // Outside calendars members connect (#2123, #1374): the operator's own Google OAuth web client with the Calendar API
  // enabled (scope calendar.freebusy). Not the project above: it is a different app and consent screen. Callback URL:
  // APP_URL/calendar/oauth/google_calendar/callback. With neither set, the connect button is not offered.
  CALENDAR_GOOGLE_CLIENT_ID: optional,
  CALENDAR_GOOGLE_CLIENT_SECRET: optional,
  // Outlook calendars (Meetings B3, #3167): the operator's own Microsoft Entra app registration (delegated Graph calendar read, redirect URI
  // APP_URL/calendar/oauth/microsoft_calendar/callback). The tenant is `common` (work, school and personal accounts) unless one is given. With neither id nor secret set, the connect button is not offered.
  CALENDAR_MICROSOFT_CLIENT_ID: optional,
  CALENDAR_MICROSOFT_CLIENT_SECRET: optional,
  CALENDAR_MICROSOFT_TENANT: optional,
  // Standalone Ludy Mail OAuth web clients (#13976). When unset, Ludy Mail falls back to CRM_GMAIL_* / CRM_OUTLOOK_* for backward compatibility.
  MAIL_GMAIL_CLIENT_ID: optional,
  MAIL_GMAIL_CLIENT_SECRET: optional,
  MAIL_OUTLOOK_CLIENT_ID: optional,
  MAIL_OUTLOOK_CLIENT_SECRET: optional,
  MAIL_OUTLOOK_TENANT: optional,
  // 2-Way Sales Rep Mailbox Sync for Gmail and Microsoft 365 (#13111, Wave J4): optional operator OAuth web clients
  // with redirect URIs APP_URL/crm/mailbox/oauth/{gmail,outlook}/callback. When absent locally, sandbox mode stays usable in docker compose up.
  CRM_GMAIL_CLIENT_ID: optional,
  CRM_GMAIL_CLIENT_SECRET: optional,
  CRM_OUTLOOK_CLIENT_ID: optional,
  CRM_OUTLOOK_CLIENT_SECRET: optional,
  CRM_OUTLOOK_TENANT: optional,
  CRM_MAILBOX_SANDBOX: optional.pipe(z.enum(['true', 'false']).optional()),
  // Zoom recordings (Meetings C3, #3175): the operator's own Zoom OAuth app, a user-managed app (authorization code with PKCE; a self-hoster's own private app needs no Zoom review) with the granular
  // cloud recording read scopes and the redirect URL APP_URL/meetings/oauth/zoom/callback (docs/runbooks/meetings-zoom.md). Off by default: with neither set there is no Zoom adapter and no Zoom connection. Both or neither.
  ZOOM_OAUTH_CLIENT_ID: optional,
  ZOOM_OAUTH_CLIENT_SECRET: optional,
  // The Zoom app's secret token (Feature, Event Subscriptions): signs the webhook that rings the recording import when a recording finishes, at APP_URL's API host /api/meeting-platform/zoom/webhook
  // (docs/runbooks/meetings-zoom.md). Needs the OAuth app above. Unset: no route; the sweep alone lists. The token it replaces is kept while Zoom may still sign with it (a rotation in the app, then here).
  ZOOM_WEBHOOK_SECRET_TOKEN: optional,
  ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS: optional,
  // The Zoom meeting bot's doorbell (L4b, #6079, ADR-0052): 'on' lets the signed Zoom webhook above take Realtime Media Streams notices; its one meaning is the Zoom RTMS path of the meeting bot. Off by default and off in every deployment until the bot's other slices exist.
  // It needs the secret token above; with it off the notices are answered and ignored.
  MEETINGS_BOT_ZOOM_RTMS: z.enum(['on', 'off']).default('off'),
  // Google Meet transcripts (Meetings C2, #3174): a Google OAuth web client of its own for the Meet connection (not the calendar's, so the calendar consent stays narrow), with the sensitive scope
  // meetings.space.readonly on its consent screen, the Google Meet REST API on in its project and the redirect URL APP_URL/meetings/oauth/google_meet/callback (docs/runbooks/meetings-google.md). Off by default:
  // with neither set there is no Google Meet adapter and no Google Meet connection. Both or neither. The value of the calendar's client may be used here if the owner decides so.
  MEETINGS_GOOGLE_CLIENT_ID: optional,
  MEETINGS_GOOGLE_CLIENT_SECRET: optional,
  // Google Meet audio through Google Picker (Meetings C2, #3174, ADR-0025 amendment of 2026-11-25): the member picks a recording in Google Picker in their own browser (`drive.file`, a short-lived token minted in
  // the browser by Google Identity Services, never sent to the API) and Ludy reads only that file. The Google project's browser API key (restricted to the app's origin and https://docs.google.com/*) and its project number
  // (the Picker's app id), with the Google OAuth client above (its client id is the one the browser asks Google Identity Services for the token with). Both or neither; they need MEETINGS_GOOGLE_CLIENT_ID. Set, the Google
  // adapter offers recordings of conferences with no transcript and the app's CSP lets Google's scripts and frames in (docs/runbooks/meetings-google.md); unset, none of that. Public values, never secrets.
  MEETINGS_GOOGLE_PICKER_API_KEY: optional.pipe(z.string().regex(/^[A-Za-z0-9_-]{20,100}$/, 'MEETINGS_GOOGLE_PICKER_API_KEY is a Google API key').optional()),
  MEETINGS_GOOGLE_PICKER_APP_ID: optional.pipe(z.string().regex(/^[0-9]{6,20}$/, 'MEETINGS_GOOGLE_PICKER_APP_ID is the number of the Google project').optional()),
  // Microsoft Teams recordings and transcripts (Meetings C4, #3176): the operator's own multi-tenant Microsoft Entra app (work and school accounts; authorization code with PKCE) with the delegated
  // permissions of docs/runbooks/meetings-teams.md and the redirect URL APP_URL/meetings/oauth/microsoft_teams/callback. Two of the permissions need a customer's tenant administrator to consent. Off by default: with
  // neither set there is no Teams adapter and no Teams connection. Both or neither. Its own pair, apart from CALENDAR_MICROSOFT_*: a calendar app asks for calendar scopes only.
  TEAMS_OAUTH_CLIENT_ID: optional,
  TEAMS_OAUTH_CLIENT_SECRET: optional,
  // The deployment's TikTok app (Login Kit and Content Posting API, Direct Post), S9. Callback URL:
  // APP_URL/channels/oauth/tiktok/callback.
  CHANNEL_TIKTOK_CLIENT_KEY: optional,
  CHANNEL_TIKTOK_CLIENT_SECRET: optional,
  // The TikTok app also has the Display API: connections ask for video.list, and posts' counts are read (#744).
  CHANNEL_TIKTOK_VIDEO_LIST: z.enum(['true', 'false']).default('false'),
  // The TikTok app is approved for video.upload (#903): connections ask for it, and the editor offers sending a video
  // to the creator's TikTok inbox as a draft. Off by default: TikTok refuses a sign-in that asks for a scope the app lacks.
  CHANNEL_TIKTOK_INBOX: z.enum(['true', 'false']).default('false'),
  // The deployment's X app (OAuth 2.0, a confidential client with PKCE), S9; X bills each post to its account.
  // Callback URL: APP_URL/channels/oauth/x/callback.
  CHANNEL_X_CLIENT_ID: optional,
  CHANNEL_X_CLIENT_SECRET: optional,
  // X post counts (#797): every read is billed by X, so the metrics sweep reads X posts only when this is true.
  CHANNEL_X_METRICS: z.enum(['true', 'false']).default('false'),
  // Pinterest (#798): the deployment's Pinterest app.
  CHANNEL_PINTEREST_APP_ID: optional,
  CHANNEL_PINTEREST_APP_SECRET: optional,
  // Requests per minute per signed-in user on /api (429 RATE_LIMITED with Retry-After past it), per API process; see
  // rate-limit.ts. 0 turns it off, for a deployment whose edge (proxy, CDN or WAF) limits per user instead.
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(999_999).default(600),
  // Number of API replicas sharing traffic behind a load balancer (#6044). Scales each in-process DraftBudget
  // per-minute AI draft cap by 1 / LUDY_API_REPLICAS (floored at 1) so per-minute limits do not multiply across
  // replicas; the 1-in-flight lock remains per replica, and hard spend limits remain cross-replica in Postgres AiMeter.
  LUDY_API_REPLICAS: optional.transform((value, ctx): number => {
    if (value === undefined) return 1;
    if (!/^\d+$/.test(value)) {
      ctx.addIssue({ code: 'custom', message: 'must be an integer between 1 and 100' });
      return z.NEVER;
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      ctx.addIssue({ code: 'custom', message: 'must be an integer between 1 and 100' });
      return z.NEVER;
    }
    return parsed;
  }),
  // Realtime invalidation (issue #69, plan §9): GET /api/stream sends ids of changed records over SSE. Each API process
  // LISTENs on one dedicated connection to DATABASE_LISTEN_URL, which must be a direct or session-mode connection
  // (LISTEN does not work through a transaction-mode pooler such as PgBouncer in transaction mode or Supavisor :6543);
  // unset, DATABASE_URL. STREAM_MAX_CONNECTIONS open streams per process (0 turns streams off and the app polls),
  // STREAM_MAX_PER_USER per user and process. Every STREAM_RECHECK_SECONDS, and after every 50 hints, each stream
  // re-runs the session check and membership of its org and closes when either fails. At most
  // STREAM_RECHECK_CONCURRENCY of those re-checks run at once per process (each takes a connection of the API pool of
  // 10); the others wait their turn, holding their hints.
  DATABASE_LISTEN_URL: optional,
  STREAM_MAX_CONNECTIONS: z.coerce.number().int().min(0).max(100_000).default(500),
  STREAM_MAX_PER_USER: z.coerce.number().int().min(1).max(100).default(5),
  STREAM_RECHECK_SECONDS: z.coerce.number().int().min(5).max(60).default(30),
  STREAM_RECHECK_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(3),
  // Any OpenAI-compatible endpoint. Without it, e-invoice XML still works; PDF/images do not.
  AI_BASE_URL: optional,
  AI_API_KEY: optional,
  AI_MODEL: optional,
  // Optional OpenAI-compatible image generation model for Ads Creative Asset Studio (Wave K2, #13207); unset uses deterministic template visuals.
  AI_IMAGE_MODEL: optional,
  // Optional per-image price in the unit of AI_PRICE_* (default 0: counted, not priced).
  AI_PRICE_IMAGE: z.string().regex(/^\d{1,6}(\.\d{1,6})?$/).default('0'),
  // The model takes images (#817): the composer may ask it for an image's alt text.
  AI_VISION: z.enum(['true', 'false']).default('false'),
  AI_STRUCTURED_OUTPUTS: z.enum(['true', 'false']).default('true'),
  // crove-extract, the parsing sandbox (plan §7.6, External-tenant gate T12), e.g. http://crove-extract:8090.
  // Required for the worker role: the worker never parses PDF, XML or MIME itself. The API role does not use it.
  EXTRACT_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  // crove-media, the media sandbox (Meetings M3, #2985), e.g. http://crove-media:8095. The API measures the length of every meeting
  // recording in it at upload and the worker re-measures an old one before it is transcribed. Unset: meeting uploads are refused
  // (MEDIA_PROBE_UNAVAILABLE), because a recording whose length cannot be known would bypass the AI meter.
  MEDIA_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  // The most bytes crove-media accepts for one recording (its own MEDIA_MAX_INPUT_BYTES, which compose gives both with one value; #2989): a meeting upload over it is
  // refused (413 FILE_TOO_LARGE) before it is read, and a staged grant is clamped to it, instead of after a full upload. Unset: the plan's limits only (300 MB audio, 2 GB video).
  MEDIA_MAX_INPUT_BYTES: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(1024).max(2 * 1024 * 1024 * 1024).optional()),
  // Deployment cap on Social video uploads in bytes (#414; 1 MiB to MAX_SOCIAL_VIDEO_BYTES = 500 MiB). Unset: MAX_SOCIAL_VIDEO_BYTES.
  SOCIAL_VIDEO_MAX_BYTES: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.coerce.number().int().min(1024 * 1024).max(MAX_SOCIAL_VIDEO_BYTES).default(MAX_SOCIAL_VIDEO_BYTES),
  ),
  // How long one call to crove-media may take, in ms: its own MEDIA_TIMEOUT_MS (default 300000) plus a margin. Unset: 315000. Raise both for a 2 GB video.
  MEDIA_CALL_TIMEOUT_MS: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(1000).max(2_000_000).optional()),
  // Extract jobs the worker runs at once (#2119), each one reading a file and, for a PDF or a photo, calling the AI. Unset:
  // 4, or the sandbox's slots when it has fewer. EXTRACT_CONCURRENCY is the sandbox's own setting of that name (its
  // parser slots, 1 to 8, the sandbox's own default being 1); give the worker the same value, since it cannot ask: docker
  // compose passes 4 to both. The worker never runs more extract jobs than the sandbox has slots, and keeps within the AI
  // provider's rate limit by this setting going down, not up.
  EXTRACT_WORKER_CONCURRENCY: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(1).max(8).optional()),
  EXTRACT_CONCURRENCY: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(1).max(8).default(EXTRACT_TIMING.concurrency)),
  // Times the AI SDK sends an invoice-reading call again after a 429, a 5xx or a network error, before the document's
  // job fails and pg-boss retries it (#2119). The whole call, retries included, stops at the 120 s timeout; this bounds
  // the provider calls one document costs to 1 + AI_MAX_RETRIES (2 by default, the SDK's own default being 3), and so
  // the cost and the rate-limit load of a document that keeps failing. 0 sends each call once.
  AI_MAX_RETRIES: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(0).max(5).default(1)),
  // Speech to text for the meetings module (#2578, M4b). Off unless MEETINGS_TRANSCRIBE=on and an OpenAI-compatible transcription endpoint is set
  // (TRANSCRIBE_BASE_URL and TRANSCRIBE_MODEL; the key is optional for a local model). The module works with it off: no run starts and the screen shows
  // no button. AI_PRICE_AUDIO_PER_MIN is the price of one minute of audio in the unit of the other AI_PRICE_* settings (default 0: counted, not priced).
  MEETINGS_TRANSCRIBE: z.enum(['on', 'off']).default('off'),
  // The recorder's Vy summarizing a meeting (#2580, M6): off unless MEETINGS_SUMMARY=on (it also needs the deployment's AI provider and Vy turned on for members). The same switch lets a member's Vy translate the summary they read (#3184).
  // The module works with it off: the recorder types a summary and items by hand, and no button asks Vy.
  MEETINGS_SUMMARY: z.enum(['on', 'off']).default('off'),
  // Ludy Desktop recording (ADR-0055 slice 3, #4516): on by default when the meetings module is enabled (owner decision 2026-12-06); operators may set MEETINGS_DESKTOP_CAPTURE=off to keep desktop tokens without capture scopes.
  MEETINGS_DESKTOP_CAPTURE: z.enum(['on', 'off']).default('on'),
  // The meeting bot (ADR-0052 L4b, #6080): off until its slices exist and the owner's open questions are answered. With this off meetings.bot.start refuses with BOT_OFF and nothing else of Meetings changes.
  MEETINGS_BOT: z.enum(['on', 'off']).default('off'),
  // The languages besides vi and en a member's Vy may translate a meeting INTO (E3, #3186): a comma-separated list from zh, ja, ko, empty (none) by default. Each is a separate switch because each needs a
  // native reader's check of its quality before a deployment offers it; it works only where MEETINGS_SUMMARY is on. An unknown name stops the boot, so a typo never silently leaves a language off.
  MEETINGS_TRANSLATION_LANGUAGES: optional.transform((value, ctx): readonly TranslationFlaggedTarget[] => {
    const names = (value ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean);
    const unknown = names.filter((name) => !(TRANSLATION_FLAGGED_TARGETS as readonly string[]).includes(name));
    if (unknown.length > 0) {
      ctx.addIssue({ code: 'custom', message: `unknown translation language(s) ${unknown.join(', ')}; available: ${TRANSLATION_FLAGGED_TARGETS.join(', ')}` });
      return z.NEVER;
    }
    return TRANSLATION_FLAGGED_TARGETS.filter((language) => names.includes(language));
  }),
  // How many meeting videos this process streams at once, over all members (#2965; each member may have 3, or this many if it is lower). A stream holds a slot until its body ends,
  // so size it from the members who may watch together and the process's memory (a window is 4 MiB); a request over the limit is told to retry (429).
  MEETINGS_VIDEO_STREAMS_MAX: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.coerce.number().int().min(1).max(4096).default(64)),
  // https by default: the audio and the key travel to it. Plain http is accepted for localhost and 127.0.0.1, and for any host with TRANSCRIBE_ALLOW_INSECURE_HTTP=1
  // (a speech-to-text container on the compose network is http://<service>:<port>); the check is in loadConfig below (#2863).
  TRANSCRIBE_BASE_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  TRANSCRIBE_ALLOW_INSECURE_HTTP: optional.pipe(z.enum(['0', '1']).default('0')),
  TRANSCRIBE_API_KEY: optional,
  TRANSCRIBE_MODEL: optional,
  // How a chunk is sent (#2972): `audio_transcriptions` posts the file to /audio/transcriptions (Whisper-class, the default); `chat_input_audio` posts it to
  // /chat/completions as an input_audio part, for a provider that offers no transcription endpoint (Gemini's OpenAI-compatible one).
  TRANSCRIBE_API_MODE: optional.pipe(z.enum(['audio_transcriptions', 'chat_input_audio']).default('audio_transcriptions')),
  AI_PRICE_AUDIO_PER_MIN: z.string().regex(/^\d{1,6}(\.\d{1,6})?$/).default('0'),
  // Outbound mail (invites, issue #129), the same SMTP settings the bundled Supabase Auth uses. Unset SMTP_HOST: mail
  // is off, and the inviter passes the link on. Port 465 is implicit TLS; with SMTP_USER and SMTP_PASS on any other
  // port the server must offer STARTTLS.
  SMTP_HOST: optional,
  // An empty value (SMTP_PORT= in a .env) means the default.
  SMTP_PORT: optional.transform((v) => (v === undefined ? 587 : Number(v))).pipe(z.number().int().min(1).max(65_535)),
  SMTP_USER: optional,
  SMTP_PASS: optional,
  SMTP_FROM: optional,
  // The sending provider's SPF include (for example spf.resend.com): the sender domain check wants it in the org's SPF record, and the Email screen shows it (email plan 3.4, #540). Unset: the check wants an SPF record that does not allow everyone.
  MAIL_SPF_INCLUDE: optional,
  // Ludy Mail Phase 2 hosted custom-domain mailbox provisioning (ADR-0071, #13551):
  // sandbox (offline zero-dependency default on local URLs), external_imap (operator-managed guidance),
  // or stalwart (open-source Stalwart Admin API with MAIL_PROVISION_ADMIN_URL + MAIL_PROVISION_ADMIN_TOKEN).
  MAIL_PROVISION_PROVIDER: optional.pipe(z.enum(['sandbox', 'stalwart', 'external_imap']).optional()),
  MAIL_PROVISION_ADMIN_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  MAIL_PROVISION_ADMIN_TOKEN: optional,
  MAIL_PROVISION_MX_TARGET: optional,
  MAIL_PROVISION_SPF_INCLUDE: optional,
  // The provider of Ludy's own mails (#539, #4960, #11939, Email plan §3.9): smtp (the settings above; off without SMTP_HOST),
  // resend (RESEND_API_KEY; SMTP_FROM, on a domain verified at Resend, stays the sender; RESEND_WEBHOOK_SECRET whsec_...),
  // ses (Amazon SES v2 HTTP API with SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, optional SES_CONFIGURATION_SET
  // and optional SES_SNS_TOPIC_ARN for SNS delivery event webhooks), or postmark (POSTMARK_SERVER_TOKEN, optional
  // POSTMARK_MESSAGE_STREAM, and optional POSTMARK_WEBHOOK_SECRET or POSTMARK_WEBHOOK_BASIC_USER/PASS for webhooks).
  MAIL_PROVIDER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['smtp', 'resend', 'ses', 'postmark']).default('smtp')),
  RESEND_API_KEY: optional,
  RESEND_WEBHOOK_SECRET: optional.pipe(z.string().regex(/^whsec_[A-Za-z0-9+/=]{24,}$/, 'RESEND_WEBHOOK_SECRET is the whsec_... signing secret of the webhook').optional()),
  SES_REGION: optional.pipe(z.string().regex(SES_REGION_PATTERN, 'SES_REGION is an AWS region such as ap-southeast-1').optional()),
  SES_ACCESS_KEY_ID: optional,
  SES_SECRET_ACCESS_KEY: optional,
  SES_CONFIGURATION_SET: optional.pipe(z.string().regex(SES_CONFIGURATION_SET_PATTERN, 'SES_CONFIGURATION_SET is the configuration set name (letters, digits, - and _)').optional()),
  SES_SNS_TOPIC_ARN: optional.pipe(
    z.string().regex(SES_SNS_TOPIC_ARN_PATTERN, 'SES_SNS_TOPIC_ARN is the ARN of the Amazon SNS topic (arn:aws:sns:<region>:<account>:<topic>)').optional(),
  ),
  POSTMARK_SERVER_TOKEN: optional.pipe(
    z.string().regex(/^[\x21-\x7e]{1,256}$/, 'POSTMARK_SERVER_TOKEN must be 1 to 256 printable ASCII characters without whitespace').optional(),
  ),
  POSTMARK_MESSAGE_STREAM: optional.pipe(
    z.string().regex(POSTMARK_MESSAGE_STREAM_PATTERN, 'POSTMARK_MESSAGE_STREAM is the Postmark message stream ID (letters, digits, ., - and _)').optional(),
  ),
  POSTMARK_BROADCAST_MESSAGE_STREAM: optional.pipe(
    z.string().regex(POSTMARK_MESSAGE_STREAM_PATTERN, 'POSTMARK_BROADCAST_MESSAGE_STREAM is the Postmark broadcast stream ID (letters, digits, ., - and _)').optional(),
  ),
  POSTMARK_WEBHOOK_SECRET: optional.pipe(
    z.string().regex(/^[\x21-\x7e]{16,256}$/, 'POSTMARK_WEBHOOK_SECRET must be 16 to 256 printable ASCII characters without whitespace').optional(),
  ),
  POSTMARK_WEBHOOK_BASIC_USER: optional.pipe(
    z.string().regex(/^[\x21-\x39\x3b-\x7e]{1,128}$/, 'POSTMARK_WEBHOOK_BASIC_USER must be 1 to 128 printable ASCII characters without whitespace or colons').optional(),
  ),
  POSTMARK_WEBHOOK_BASIC_PASS: optional.pipe(
    z.string().regex(/^[\x21-\x7e]{16,256}$/, 'POSTMARK_WEBHOOK_BASIC_PASS must be 16 to 256 printable ASCII characters without whitespace').optional(),
  ),
  // The build this image was made from (#892): the git SHA the release workflow passes as the image's LUDY_BUILD build
  // argument. GET /version reports it, so the deploy's smoke test can tell the new image from the old one. Unset (a
  // local build): "dev".
  LUDY_BUILD: optional.pipe(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'LUDY_BUILD is a build id: letters, digits, dot, dash, underscore').optional()),
  // When that commit was made (#1952): its committer date, ISO 8601, the image's LUDY_BUILD_TIME build argument. A
  // SHA has no order, so builds are compared by this date: the API's /readyz waits while a live worker runs an older
  // build (plan §3.5, worker build >= API build), and each worker records its own in its heartbeat. Unset (a local
  // build): no comparison.
  LUDY_BUILD_TIME: optional.pipe(z.iso.datetime({ offset: true, error: 'LUDY_BUILD_TIME is an ISO 8601 date and time with its offset' }).optional()),
  // Where the app's "Góp ý / Hỗ trợ" (feedback and support) link goes: an https: page (a chat group, a help desk) or
  // a mailto: address. Unset hides the link. Browsers see it through /api/config, so it must hold nothing secret.
  SUPPORT_URL: optional.pipe(
    z
      .url({ protocol: /^(https|mailto)$/ })
      .refine((value) => !value.toLowerCase().startsWith('mailto:') || new URL(value).pathname.trim() !== '', {
        message: 'a mailto: link needs an address',
      })
      .optional(),
  ),
  // The Ludy browser extension ids that may receive a sign-in code (#2740): the host of the extension's redirect address
  // (https://<id>.chromiumapp.org/), 32 letters a to p, separated by commas or spaces. Unset: the store's id
  // (DEFAULT_EXTENSION_IDS, the Chrome Web Store listing's id, #3010). A server that sets this uses only its own list, so a self-hosted or development install lists its own unpacked extension's id here. The app and
  // /api/extension/authorize both refuse any other. Browsers read the list from /api/config; it holds nothing secret.
  EXTENSION_IDS: optional.pipe(
    z
      .string()
      .transform((value) => value.split(/[\s,]+/).filter(Boolean))
      .pipe(z.array(zExtensionId, { error: 'EXTENSION_IDS lists extension ids: 32 letters a to p each, separated by commas or spaces' }).min(1).max(20))
      .optional(),
  ),
  // Ludy Desktop sign-in (#4586): on by default; off refuses desktop authorization codes and token exchanges regardless of EXTENSION_IDS.
  DESKTOP_SIGN_IN: optional.pipe(z.enum(['on', 'off']).default('on')),
  // The product name users see (#1040): in the app, the page title and the product's own mails (sender name and texts). Code,
  // schemas, logs and the AGPL source notice keep "Ludy". Plain text of 1 to 40 characters (letters, digits, spaces
  // and . , & ' + _ ! ( ) -), so it needs no escaping in HTML, ICU messages or a mail's From header. Browsers read it
  // from /api/config.
  BRAND_NAME: optional.pipe(
    z
      .string()
      .transform((value) => value.normalize('NFC'))
      .pipe(z.string().max(40, 'BRAND_NAME is at most 40 characters').regex(BRAND_NAME_PATTERN, "BRAND_NAME is plain text: letters, digits, spaces and . , & ' + _ ! ( ) -"))
      .default(DEFAULT_BRAND_NAME),
  ),
  // The terms of service and the privacy notice that sign-up and invite acceptance link to (#688, plan M3-6): https:
  // pages the deployment publishes. Unset hides the line. Browsers read them from /api/config.
  TERMS_URL: optional.pipe(z.url({ protocol: /^https$/ }).optional()),
  PRIVACY_URL: optional.pipe(z.url({ protocol: /^https$/ }).optional()),
  // The prober's last result for the public status page PUBLIC_URL/status (#678, status-page.ts): the file the
  // prober writes as PROBER_STATUS_FILE, on a volume both share. Unset: no /status page and no link to it in the app.
  STATUS_FILE: optional.pipe(z.string().refine((p) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p), 'STATUS_FILE is an absolute path').optional()),
  // Stock photos from Pexels in the Social media library and the composer (#1106): the API key of a Pexels account
  // (https://www.pexels.com/api/). Unset: nothing is offered and Ludy never calls Pexels. The key stays on the server;
  // searches and image downloads go through the API, so browsers never reach Pexels.
  MEDIA_PEXELS_API_KEY: optional.pipe(z.string().regex(/^[A-Za-z0-9]{20,100}$/, 'MEDIA_PEXELS_API_KEY is the key Pexels shows under Your API key: letters and digits').optional()),
  // Browser push for the Social notifications someone must act on (#1238): the deployment's VAPID key pair (RFC 8292),
  // base64url (the `vapid-keys` role prints a new pair), and the contact push services may write to about it (a mailto:
  // address or an https: URL). All three or none: unset, the app offers no push and nothing is sent. Changing the pair
  // ends every subscription; members turn push on again.
  // The all-in-one role puts the HTTP edge on the worker's all-org database login and every secret, so on a public
  // PUBLIC_URL the kernel starts it only with this opt-in (assertSplitRoles); the pilot runs api and worker apart.
  LUDY_ALLOW_ALL_IN_ONE: optional.pipe(z.enum(['true', 'false']).optional()),
  VAPID_PUBLIC_KEY: optional.pipe(z.string().regex(/^[A-Za-z0-9_-]{87}$/, 'VAPID_PUBLIC_KEY is the base64url public key the vapid-keys role prints').optional()),
  VAPID_PRIVATE_KEY: optional.pipe(z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'VAPID_PRIVATE_KEY is the base64url private key the vapid-keys role prints').optional()),
  VAPID_SUBJECT: optional.pipe(z.string().max(200).optional()),
  // The public tax registry lookup that prefills a new org from its tax code (issue #324): an https URL template with
  // {taxCode}, answering in the VietQR business shape (https://api.vietqr.io/v2/business/{taxCode}). Unset turns the
  // lookup off: it sends the tax codes your users type to that provider.
  TAX_CODE_LOOKUP_URL: optional.pipe(
    z
      .string()
      .refine((value) => value.includes('{taxCode}') && URL.canParse(value.replace('{taxCode}', '0100109106')) && new URL(value.replace('{taxCode}', '0100109106')).protocol === 'https:', {
        message: 'an https URL with {taxCode} in it',
      })
      .optional(),
  ),
  // Pluggable enterprise tax-code lookup provider for parties (#4988, TC1): off (default; no network) or casso.
  TAX_LOOKUP_PROVIDER: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim() : v),
    z.enum(['off', 'casso']).default('off'),
  ),
  CASSO_CLIENT_ID: optional,
  CASSO_CLIENT_SECRET: optional,
  // The assisted purchase-invoice sync from the tax portal (issue #325, ADR-0036): the accountant types the client's
  // portal password and solves the portal's CAPTCHA in Ludy, and the API fetches the period's purchase list and invoice
  // XML from hoadondientu.gdt.gov.vn. Off unless true: it logs in to a government portal on a client's behalf, which
  // the deployment opts into (docs/integrations/tax-portal-sync.md). Needs the credential key (CREDENTIAL_KEY).
  TAX_PORTAL_SYNC: z.enum(['true', 'false']).default('false'),
  // Where the portal's API is; unset: https://hoadondientu.gdt.gov.vn/api. Only for pointing a test deployment at a
  // fake portal (the end-to-end tests do); the API refuses it unless PUBLIC_URL is local (localhost or a .test name),
  // since any other address would receive the client's portal password.
  // One deadline, in seconds, for each list or XML step of a sync, all its portal requests together; past it the step
  // stops and the screen offers to go on.
  TAX_PORTAL_STEP_SECONDS: z.coerce.number().int().min(30).max(300).default(90),
  TAX_PORTAL_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  // Inbound email: <token>@INBOUND_DOMAIN, delivered by a mail worker to POST /api/inbound/email.
  INBOUND_DOMAIN: optional,
  INBOUND_SECRET: optional,
  // The name your receiving mail server writes in the Authentication-Results header it adds to each mail (its authserv-id, RFC 8601, usually its host
  // name). With it, a customer mail whose sender passes DMARC, or DKIM for the From domain, is shown as verified, may join a thread by its References and
  // brings the contact link with it; unset, no sender is verified (#2439). Never a name an earlier hop can write: your server must replace such a header.
  INBOUND_AUTHSERV_ID: optional.pipe(z.string().regex(/^[A-Za-z0-9.-]{1,253}$/, 'INBOUND_AUTHSERV_ID is a host name').optional()),
  // During a rotation of INBOUND_SECRET (#1214): the value the mail worker may still send, accepted as well until the
  // worker sends the new one; then remove it (docs/runbooks/secret-rotation.md, section 2).
  INBOUND_SECRET_PREVIOUS: optional,
  // Cloudflare Turnstile on the public booking form (#1353, CAL-2, plan docs/plan/calendar.md §3.4): both or neither.
  // With them, the page shows the widget and the kernel checks its token with Cloudflare before recording a request.
  TURNSTILE_SITE_KEY: optional.pipe(z.string().regex(/^[0-9A-Za-z_-]{1,100}$/, 'TURNSTILE_SITE_KEY is a Turnstile site key').optional()),
  TURNSTILE_SECRET: optional,
  // Projects GitHub Integration (#5158, ADR-0060): optional GitHub App credentials, OAuth client credentials, and webhook secrets.
  // Callback / Setup URL in GitHub App settings: <APP_URL|PUBLIC_URL>/channels/oauth/github_app/callback.
  // When unset, App OAuth/webhook routes stay inactive while PAT connections remain usable with a credential key.
  GITHUB_APP_ID: optional.pipe(z.string().regex(/^[1-9][0-9]{0,19}$/, 'GITHUB_APP_ID is a numeric GitHub App ID').optional()),
  GITHUB_APP_PRIVATE_KEY: optional.transform((v) => (v ? v.replace(/\\n/g, '\n') : undefined)).pipe(z.string().min(64).max(16_384).optional()),
  GITHUB_APP_CLIENT_ID: optional.pipe(z.string().regex(/^[A-Za-z0-9._-]{4,128}$/, 'GITHUB_APP_CLIENT_ID is a GitHub App OAuth client ID').optional()),
  GITHUB_APP_CLIENT_SECRET: optional.pipe(z.string().min(16, 'GITHUB_APP_CLIENT_SECRET must be at least 16 characters').max(500).optional()),
  GITHUB_APP_SLUG: optional.pipe(z.string().regex(/^[a-z0-9-]{1,100}$/, 'GITHUB_APP_SLUG is a GitHub App URL slug').optional()),
  GITHUB_APP_WEBHOOK_SECRET: optional.pipe(z.string().min(16).max(500).optional()),
  GITHUB_APP_WEBHOOK_SECRET_PREVIOUS: optional.pipe(z.string().min(16).max(500).optional()),
  // Vendor-neutral signed HTTP billing entitlements and usage reporting (docs/plan/ludy-cloud-billing-entitlements.md, #12738).
  // Unset by default so self-hosted deployments run with selfHostBilling and zero external billing dependencies.
  BILLING_ENTITLEMENTS_URL: optional,
  BILLING_ENTITLEMENTS_KEY_ID: optional,
  BILLING_ENTITLEMENTS_SECRET: optional,
  BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID: optional,
  BILLING_ENTITLEMENTS_PREVIOUS_SECRET: optional,
  BILLING_AI_CURRENCY: optional.pipe(zAiPriceCurrency.optional()),
  BILLING_USAGE_REPORT_URL: optional,
  // Role passwords applied by `migrate` (self-host).
  LUDY_APP_DB_PASSWORD: optional,
  LUDY_WORKER_DB_PASSWORD: optional,
  // The prober's login (ludy_prober); it may only execute ludy_kernel.health().
  LUDY_PROBER_DB_PASSWORD: optional,
  // The usage report's login (ludy_reporter); it may only execute ludy_kernel.usage_weekly().
  LUDY_REPORTER_DB_PASSWORD: optional,
  AUTH_DB_PASSWORD: optional,
});

export type SessionCheckMode = 'db' | 'jwt' | 'off';

export type Config = Omit<z.infer<typeof schema>, 'AUTH_ISSUER' | 'AUTH_SESSION_CHECK' | 'EINVOICE_SANDBOX' | 'ADS_SANDBOX'> & {
  AUTH_ISSUER: string;
  AUTH_SESSION_CHECK: SessionCheckMode;
  EINVOICE_SANDBOX: 'true' | 'false';
  ADS_SANDBOX: 'true' | 'false';
  externalAgentGateway: ExternalAgentHttpConfig | null;
  accountingPartnerDirectory: AccountingPartnerDirectory;
  // Resolved currency unit of the AI_PRICE_* table and org AI budgets (AI_PRICE_CURRENCY ?? BILLING_AI_CURRENCY ?? null, #7351).
  aiPriceCurrency: AiPriceCurrency | null;
};

export function resolveAiPriceCurrency(values: {
  AI_PRICE_CURRENCY?: AiPriceCurrency | undefined;
  BILLING_AI_CURRENCY?: AiPriceCurrency | undefined;
}): AiPriceCurrency | null {
  if (
    values.AI_PRICE_CURRENCY !== undefined &&
    values.BILLING_AI_CURRENCY !== undefined &&
    values.AI_PRICE_CURRENCY !== values.BILLING_AI_CURRENCY
  ) {
    throw new Error(
      `AI_PRICE_CURRENCY (${values.AI_PRICE_CURRENCY}) and BILLING_AI_CURRENCY (${values.BILLING_AI_CURRENCY}) must match when both are set`,
    );
  }
  return values.AI_PRICE_CURRENCY ?? values.BILLING_AI_CURRENCY ?? null;
}

const RETIRED_MIGRATE_CREDENTIAL_PAIRS: ReadonlyArray<readonly [oldKey: string, newKey: string, localDefault: string | null]> = [
  ['CROVE_APP_DB_PASSWORD', 'LUDY_APP_DB_PASSWORD', 'local-app-password'],
  ['CROVE_WORKER_DB_PASSWORD', 'LUDY_WORKER_DB_PASSWORD', 'local-worker-password'],
  ['CROVE_PROBER_DB_PASSWORD', 'LUDY_PROBER_DB_PASSWORD', 'local-prober-password'],
  ['CROVE_REPORTER_DB_PASSWORD', 'LUDY_REPORTER_DB_PASSWORD', 'local-reporter-password'],
  ['CROVE_CONTEXT_TOKEN_KEY', 'LUDY_CONTEXT_TOKEN_KEY', null],
];

// Fails closed before migrate overwrites role passwords or context keys if retired CROVE_* credentials sit in .env (#3972).
export function assertNoRetiredMigrateCredentials(env: NodeJS.ProcessEnv = process.env): void {
  const flagged = new Set((env.LUDY_RETIRED_CREDENTIALS ?? '').split(/\s+/).filter(Boolean));
  const missing: string[] = [];
  for (const [oldKey, newKey, localDefault] of RETIRED_MIGRATE_CREDENTIAL_PAIRS) {
    const oldPresent = flagged.has(oldKey) || Boolean(env[oldKey]?.trim());
    if (!oldPresent) continue;
    const newVal = env[newKey]?.trim();
    const newEffective = Boolean(newVal && newVal !== localDefault);
    if (!newEffective) missing.push(`${oldKey}->${newKey}`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Invalid configuration: retired CROVE_* credential variable(s) set without matching LUDY_* replacement (${missing.join(', ')}); rename them before running migrate (#3972)`,
    );
  }
}

function hasExplicitModulesList(raw: string | undefined): boolean {
  return Boolean(raw?.split(',').some((m) => m.trim().length > 0));
}

// Fails closed if retired CROVE_MODULES was configured without an explicit non-empty LUDY_MODULES list,
// including Compose's encoded `CROVE_MODULES:<raw LUDY_MODULES>` sentinel (#3972).
export function hasRetiredModulesWithoutReplacement(env: NodeJS.ProcessEnv): boolean {
  const retired = env.LUDY_RETIRED_MODULES?.trim();
  if (retired) {
    if (retired === 'CROVE_MODULES') return true;
    if (retired.startsWith('CROVE_MODULES:')) {
      return !hasExplicitModulesList(retired.slice('CROVE_MODULES:'.length));
    }
  }
  return Boolean(env.CROVE_MODULES?.trim()) && !hasExplicitModulesList(env.LUDY_MODULES);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env.CROVE_SHARED_DATABASE?.trim()) {
    throw new Error('Invalid configuration: CROVE_SHARED_DATABASE has been retired; rename it to LUDY_SHARED_DATABASE');
  }
  if (env.CROVE_SHARED_DATABASE_SWITCH?.trim()) {
    throw new Error('Invalid configuration: CROVE_SHARED_DATABASE_SWITCH has been retired; rename it to LUDY_SHARED_DATABASE_SWITCH');
  }
  if (hasRetiredModulesWithoutReplacement(env)) {
    throw new Error('Invalid configuration: CROVE_MODULES has been retired; rename it to LUDY_MODULES');
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => (i.code === 'custom' ? `${i.path.join('.')} (${i.message})` : i.path.join('.'))).join(', ');
    throw new Error(`invalid configuration: ${fields}`);
  }
  const raw = parsed.data;
  if (raw.MEETINGS_BOT === 'on' && raw.MEETINGS_BOT_ZOOM_RTMS !== 'on') {
    throw new Error('invalid configuration: MEETINGS_BOT=on needs MEETINGS_BOT_ZOOM_RTMS=on (the bot is not switched on before the stream addresses of its grant are checked, #6081)');
  }
  if (!raw.AUTH_ISSUER) {
    throw new Error('set AUTH_ISSUER to the issuer of your Supabase Auth access tokens (bundled: GOTRUE_JWT_ISSUER)');
  }
  let externalAgentGateway: ExternalAgentHttpConfig | null;
  try {
    externalAgentGateway = parseExternalAgentEnv(env);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const accountingPartnerDirectory = parseAccountingPartnerDirectory(
    env.ACCOUNTING_PARTNER_DIRECTORY_JSON,
    (reason) => {
      console.warn(`[config] ${reason}`);
    },
  );
  const config: Config = {
    ...raw,
    AUTH_ISSUER: raw.AUTH_ISSUER,
    AUTH_SESSION_CHECK: raw.AUTH_SESSION_CHECK ?? (raw.AUTH_UPSTREAM_URL ? 'db' : 'jwt'),
    EINVOICE_SANDBOX: raw.EINVOICE_SANDBOX ?? (isLocalUrl(raw.PUBLIC_URL) ? 'true' : 'false'),
    // Same rule as EINVOICE_SANDBOX: compose passes it through empty, so a public URL never inherits a sandbox default.
    ADS_SANDBOX: raw.ADS_SANDBOX ?? (isLocalUrl(raw.PUBLIC_URL) ? 'true' : 'false'),
    externalAgentGateway,
    accountingPartnerDirectory,
    aiPriceCurrency: resolveAiPriceCurrency(raw),
  };
  // #2503: the MISA adapter is built and off. This is the same refusal as einvoiceProvidersOf's, said at start so a deployment never boots with it half on.
  if (config.EINVOICE_PROVIDERS.split(',').some((id) => id.trim() === 'misa') && misaBlockers().length > 0) {
    throw new Error(`EINVOICE_PROVIDERS=misa is refused until ${misaBlockers().map((b) => `#${b.issue}`).join(' and ')} are done and written in issue #2503: leave misa out of EINVOICE_PROVIDERS`);
  }
  // #62 / #3554: live Vietnam public CA remote signing (VNPT SmartCA, Viettel MySign, MISA WeSign) stays off at boot until legal sign-off (#62) and worker egress wiring land.
  if (config.SIGN_LIVE_CA_ENABLED === 'true') {
    throw new Error('SIGN_LIVE_CA_ENABLED=true is refused until #62 legal review and live CA egress gate are completed: keep SIGN_LIVE_CA_ENABLED=false');
  }
  if (!config.AUTH_JWT_SECRET && !config.AUTH_JWKS_URL) {
    throw new Error('set AUTH_JWT_SECRET (self-hosted Supabase Auth) or AUTH_JWKS_URL (hosted Supabase Auth)');
  }
  if (Boolean(config.AUTH_HOSTED_LOGIN_URL) !== Boolean(config.AUTH_HOSTED_LOGIN_TOKEN_URL)) {
    throw new Error('set both AUTH_HOSTED_LOGIN_URL and AUTH_HOSTED_LOGIN_TOKEN_URL, or neither');
  }
  for (const [name, value] of [['AUTH_HOSTED_LOGIN_URL', config.AUTH_HOSTED_LOGIN_URL], ['AUTH_HOSTED_LOGIN_TOKEN_URL', config.AUTH_HOSTED_LOGIN_TOKEN_URL]] as const) {
    const problem = value === undefined ? null : checkHostedLoginUrl(name, value);
    if (problem) throw new Error(problem);
  }
  if (config.AUTH_HOSTED_LOGIN_NAME !== undefined && hostedLoginName(config.AUTH_HOSTED_LOGIN_NAME) === null) {
    throw new Error('AUTH_HOSTED_LOGIN_NAME is at most 40 characters, with no control characters, < or >');
  }
  // Hosted-only sign-in fails closed: a deployment that asks for it and cannot offer it does not start (issue #4704).
  const oauthProblem = oauthSignInProblems(config);
  if (oauthProblem) throw new Error(oauthProblem);
  if (config.AUTH_JWT_SECRET && config.AUTH_JWT_SECRET.length < 32) {
    throw new Error('AUTH_JWT_SECRET must be at least 32 characters');
  }
  if (config.INBOUND_SECRET && config.INBOUND_SECRET.length < 32) {
    throw new Error('INBOUND_SECRET must be at least 32 characters');
  }
  // The previous value follows the current one's rules, and is never the current one or a sample value (#1214). The
  // messages never carry either value.
  if (config.INBOUND_SECRET_PREVIOUS) {
    if (!config.INBOUND_SECRET) throw new Error('INBOUND_SECRET_PREVIOUS is set without INBOUND_SECRET');
    if (config.INBOUND_SECRET_PREVIOUS.length < 32) throw new Error('INBOUND_SECRET_PREVIOUS must be at least 32 characters');
    if (config.INBOUND_SECRET_PREVIOUS === config.INBOUND_SECRET) throw new Error('INBOUND_SECRET_PREVIOUS must differ from INBOUND_SECRET');
    if (/change-?me/i.test(config.INBOUND_SECRET_PREVIOUS)) throw new Error('INBOUND_SECRET_PREVIOUS still has a sample value');
  }
  // A widget without the secret could not be checked, and a secret without the widget would refuse every booking.
  if (Boolean(config.TURNSTILE_SITE_KEY) !== Boolean(config.TURNSTILE_SECRET)) {
    throw new Error('set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET, or neither');
  }
  if (Boolean(config.CASSO_CLIENT_ID) !== Boolean(config.CASSO_CLIENT_SECRET)) {
    throw new Error('set both CASSO_CLIENT_ID and CASSO_CLIENT_SECRET, or neither');
  }
  if (config.CASSO_CLIENT_ID?.startsWith('trial-app_')) {
    throw new Error('CASSO_CLIENT_ID must not use the shared Casso Public Starter Key; bring deployment-owned credentials');
  }
  if (config.TAX_LOOKUP_PROVIDER === 'casso' && (!config.CASSO_CLIENT_ID || !config.CASSO_CLIENT_SECRET)) {
    throw new Error('TAX_LOOKUP_PROVIDER=casso needs CASSO_CLIENT_ID and CASSO_CLIENT_SECRET');
  }
  const githubAppVars = [
    config.GITHUB_APP_ID,
    config.GITHUB_APP_PRIVATE_KEY,
    config.GITHUB_APP_CLIENT_ID,
    config.GITHUB_APP_CLIENT_SECRET,
    config.GITHUB_APP_WEBHOOK_SECRET,
  ];
  const githubAppSetCount = githubAppVars.filter(Boolean).length;
  if (githubAppSetCount > 0 && githubAppSetCount < githubAppVars.length) {
    throw new Error('set GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, and GITHUB_APP_WEBHOOK_SECRET together, or none');
  }
  if (config.GITHUB_APP_WEBHOOK_SECRET && /change-?me/i.test(config.GITHUB_APP_WEBHOOK_SECRET)) {
    throw new Error('GITHUB_APP_WEBHOOK_SECRET still has a sample value');
  }
  if (config.GITHUB_APP_CLIENT_SECRET && /change-?me/i.test(config.GITHUB_APP_CLIENT_SECRET)) {
    throw new Error('GITHUB_APP_CLIENT_SECRET still has a sample value');
  }
  if (config.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS) {
    if (!config.GITHUB_APP_WEBHOOK_SECRET) {
      throw new Error('GITHUB_APP_WEBHOOK_SECRET_PREVIOUS is set without GITHUB_APP_WEBHOOK_SECRET');
    }
    if (config.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS === config.GITHUB_APP_WEBHOOK_SECRET) {
      throw new Error('GITHUB_APP_WEBHOOK_SECRET_PREVIOUS must differ from GITHUB_APP_WEBHOOK_SECRET');
    }
    if (/change-?me/i.test(config.GITHUB_APP_WEBHOOK_SECRET_PREVIOUS)) {
      throw new Error('GITHUB_APP_WEBHOOK_SECRET_PREVIOUS still has a sample value');
    }
  }
  // A sign-up policy the deployment cannot enforce, or one set only halfway, stops the boot instead of leaving
  // sign-up more open than the operator meant (#350).
  if (config.AUTH_SIGNUP_POLICY === 'allowlist' && config.AUTH_SIGNUP_ALLOWED_DOMAINS.length === 0) {
    throw new Error('AUTH_SIGNUP_POLICY=allowlist needs AUTH_SIGNUP_ALLOWED_DOMAINS, the email domains that may sign up');
  }
  if (config.AUTH_SIGNUP_POLICY !== 'allowlist' && config.AUTH_SIGNUP_ALLOWED_DOMAINS.length > 0) {
    throw new Error(`AUTH_SIGNUP_ALLOWED_DOMAINS applies to AUTH_SIGNUP_POLICY=allowlist only (it is ${config.AUTH_SIGNUP_POLICY}); set the policy or remove the domains`);
  }
  // The /auth/v1 proxy refuses /authorize and /callback under a restricted policy, so a provider button there would land on its 403.
  if (config.AUTH_OAUTH_PROVIDERS.length > 0 && config.AUTH_UPSTREAM_URL && config.AUTH_SIGNUP_POLICY !== 'open') {
    throw new Error(
      `AUTH_OAUTH_PROVIDERS needs AUTH_SIGNUP_POLICY=open (it is ${config.AUTH_SIGNUP_POLICY}) behind the bundled Supabase Auth: the /auth/v1 proxy refuses provider sign-in under a restricted policy; use a remote identity provider (AUTH_UPSTREAM_URL empty) or leave AUTH_OAUTH_PROVIDERS unset`,
    );
  }
  if (config.AUTH_SIGNUP_POLICY !== 'open' && !config.AUTH_UPSTREAM_URL) {
    throw new Error(
      `AUTH_SIGNUP_POLICY=${config.AUTH_SIGNUP_POLICY} is enforced by the /auth/v1 proxy in front of the bundled Supabase Auth (AUTH_UPSTREAM_URL); ` +
        'with a remote Supabase Auth, restrict sign-up there and leave AUTH_SIGNUP_POLICY unset',
    );
  }
  // Only where the sandbox is used (the worker; the API resets EXTRACT_URL), so a stray value never stops another role.
  if (config.EXTRACT_URL && config.EXTRACT_WORKER_CONCURRENCY !== undefined && config.EXTRACT_WORKER_CONCURRENCY > config.EXTRACT_CONCURRENCY) {
    throw new Error('EXTRACT_WORKER_CONCURRENCY must not exceed EXTRACT_CONCURRENCY, the sandbox parser slots: more extract jobs than slots only wait, or are refused as busy');
  }
  if (config.STORAGE === 's3' && !config.S3_BUCKET) throw new Error('STORAGE=s3 needs S3_BUCKET');
  if (config.ARCHIVE_STORE === 's3' && !config.ARCHIVE_S3_BUCKET) throw new Error('ARCHIVE_STORE=s3 needs ARCHIVE_S3_BUCKET');
  // Fails the boot on a malformed key rather than at the first export or download.
  exportSealer(config);
  const tryDecodeKey = (raw: string | undefined): Buffer | null => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex');
    const decoded = Buffer.from(trimmed, 'base64');
    return decoded.byteLength === 32 && decoded.toString('base64') === trimmed ? decoded : null;
  };
  const tryDecodeContextKey = (raw: string | undefined): Buffer | null => {
    if (!raw) return null;
    try {
      return contextTokenKeyBytes(raw);
    } catch {
      return null;
    }
  };
  const assertSeparateUnsubKey = (candidateRaw: string, candidateBytes: Buffer, label: string) => {
    for (const [otherName, otherVal] of [
      ['EXPORT_ENCRYPTION_KEY', config.EXPORT_ENCRYPTION_KEY],
      ['CREDENTIAL_KEY', config.CREDENTIAL_KEY],
      ['LUDY_CONTEXT_TOKEN_KEY', config.LUDY_CONTEXT_TOKEN_KEY],
      ['AUTH_JWT_SECRET', config.AUTH_JWT_SECRET],
      ['INBOUND_SECRET', config.INBOUND_SECRET],
    ] as const) {
      if (!otherVal) continue;
      const otherBytes = otherName === 'LUDY_CONTEXT_TOKEN_KEY' ? tryDecodeContextKey(otherVal) : tryDecodeKey(otherVal);
      if (candidateRaw.trim() === otherVal.trim() || (otherBytes !== null && candidateBytes.equals(otherBytes))) {
        throw new Error(`${label} must be separate from ${otherName}`);
      }
    }
  };
  const currentUnsubKey = config.EMAIL_UNSUBSCRIBE_KEY ? parseUnsubscribeKey(config.EMAIL_UNSUBSCRIBE_KEY) : null;
  if (config.EMAIL_UNSUBSCRIBE_KEY !== undefined && currentUnsubKey !== null) {
    if (/change-?me/i.test(config.EMAIL_UNSUBSCRIBE_KEY)) throw new Error('EMAIL_UNSUBSCRIBE_KEY still has a sample value');
    assertSeparateUnsubKey(config.EMAIL_UNSUBSCRIBE_KEY, currentUnsubKey, 'EMAIL_UNSUBSCRIBE_KEY');
  }
  if (config.EMAIL_UNSUBSCRIBE_KEY_PREVIOUS !== undefined) {
    if (config.EMAIL_UNSUBSCRIBE_KEY === undefined && config.EMAIL_UNSUBSCRIBE_KEY_FILE === undefined) {
      throw new Error('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is set without EMAIL_UNSUBSCRIBE_KEY or EMAIL_UNSUBSCRIBE_KEY_FILE');
    }
    const prevParts = config.EMAIL_UNSUBSCRIBE_KEY_PREVIOUS.split(',').map((part) => part.trim()).filter((part) => part !== '');
    if (prevParts.length === 0) throw new Error('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS is empty');
    for (const part of prevParts) {
      if (/change-?me/i.test(part)) throw new Error('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS still has a sample value');
      const parsed = parseUnsubscribeKey(part);
      assertSeparateUnsubKey(part, parsed, 'EMAIL_UNSUBSCRIBE_KEY_PREVIOUS');
      if (currentUnsubKey && parsed.equals(currentUnsubKey)) {
        throw new Error('EMAIL_UNSUBSCRIBE_KEY_PREVIOUS contains EMAIL_UNSUBSCRIBE_KEY: remove it once rotation overlap ends');
      }
    }
  }
  if (config.REFUSAL_AUDIT_RESERVE_PER_ACTOR > config.REFUSAL_AUDIT_LIMIT_PER_ACTOR) {
    throw new Error('REFUSAL_AUDIT_RESERVE_PER_ACTOR must not exceed REFUSAL_AUDIT_LIMIT_PER_ACTOR');
  }
  if (Boolean(config.S3_ACCESS_KEY_ID) !== Boolean(config.S3_SECRET_ACCESS_KEY)) {
    throw new Error('set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default credential chain');
  }
  if (config.SMTP_HOST && !config.SMTP_FROM) throw new Error('SMTP_HOST needs SMTP_FROM, the sender address of Ludy mails');
  if (config.MAIL_PROVIDER === 'resend' && (!config.RESEND_API_KEY || !config.SMTP_FROM)) {
    throw new Error('MAIL_PROVIDER=resend needs RESEND_API_KEY and SMTP_FROM, the sender address on a domain verified at Resend');
  }
  if (config.MAIL_PROVIDER === 'ses') {
    if (!config.SES_REGION || !config.SES_ACCESS_KEY_ID || !config.SES_SECRET_ACCESS_KEY || !config.SMTP_FROM) {
      throw new Error('MAIL_PROVIDER=ses needs SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY and SMTP_FROM, the sender address on a domain verified at Amazon SES');
    }
    if (config.SES_SNS_TOPIC_ARN) {
      const snsRegion = config.SES_SNS_TOPIC_ARN.split(':')[3];
      if (snsRegion && snsRegion !== config.SES_REGION) {
        throw new Error(`SES_SNS_TOPIC_ARN region (${snsRegion}) must match SES_REGION (${config.SES_REGION})`);
      }
    }
  }
  if (Boolean(config.POSTMARK_WEBHOOK_BASIC_USER) !== Boolean(config.POSTMARK_WEBHOOK_BASIC_PASS)) {
    throw new Error('set both POSTMARK_WEBHOOK_BASIC_USER and POSTMARK_WEBHOOK_BASIC_PASS, or neither');
  }
  if (config.POSTMARK_WEBHOOK_SECRET && /change-?me/i.test(config.POSTMARK_WEBHOOK_SECRET)) {
    throw new Error('POSTMARK_WEBHOOK_SECRET still has a sample value');
  }
  if (config.POSTMARK_WEBHOOK_BASIC_PASS && /change-?me/i.test(config.POSTMARK_WEBHOOK_BASIC_PASS)) {
    throw new Error('POSTMARK_WEBHOOK_BASIC_PASS still has a sample value');
  }
  if (config.MAIL_PROVIDER === 'postmark' && (!config.POSTMARK_SERVER_TOKEN || !config.SMTP_FROM)) {
    throw new Error('MAIL_PROVIDER=postmark needs POSTMARK_SERVER_TOKEN and SMTP_FROM, the sender address on a domain verified at Postmark');
  }
  const presigned = config.STORAGE === 's3' && config.S3_PRESIGNED_URLS === 'true';
  // Cloudflare R2 has no POST policy uploads: with presigned URLs on, every browser upload would fail at the bucket.
  if (presigned && [config.S3_ENDPOINT, config.S3_PUBLIC_ENDPOINT].some(isR2Endpoint)) {
    throw new Error('Cloudflare R2 does not accept presigned POST uploads; set S3_PRESIGNED_URLS=false (transfers then stream through the kernel)');
  }
  if (Boolean(config.SMTP_USER) !== Boolean(config.SMTP_PASS)) throw new Error('set both SMTP_USER and SMTP_PASS, or neither');
  if (Boolean(config.CHANNEL_META_APP_ID) !== Boolean(config.CHANNEL_META_APP_SECRET)) {
    throw new Error('set both CHANNEL_META_APP_ID and CHANNEL_META_APP_SECRET, or neither');
  }
  if (config.CHANNEL_META_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_META_APP_ID)) throw new Error('CHANNEL_META_APP_ID is the numeric id of the Meta app');
  if (Boolean(config.CHANNEL_INSTAGRAM_APP_ID) !== Boolean(config.CHANNEL_INSTAGRAM_APP_SECRET)) {
    throw new Error('set both CHANNEL_INSTAGRAM_APP_ID and CHANNEL_INSTAGRAM_APP_SECRET, or neither');
  }
  if (config.CHANNEL_INSTAGRAM_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_INSTAGRAM_APP_ID)) throw new Error('CHANNEL_INSTAGRAM_APP_ID is the numeric id of the Meta app');
  const checkMetaPreviousSecret = (
    previousName: string,
    previous: string | undefined,
    currentName: string,
    current: string | undefined,
  ): void => {
    if (previous === undefined) return;
    if (current === undefined) throw new Error(`${previousName} is set without ${currentName}`);
    if (!/^\S{8,200}$/.test(previous)) throw new Error(`${previousName} is a Meta app secret: 8 to 200 characters, no whitespace`);
    if (previous === current) throw new Error(`${previousName} is the same as ${currentName}: remove it`);
  };
  checkMetaPreviousSecret(
    'CHANNEL_META_APP_SECRET_PREVIOUS',
    config.CHANNEL_META_APP_SECRET_PREVIOUS,
    'CHANNEL_META_APP_SECRET',
    config.CHANNEL_META_APP_SECRET ?? config.CHANNEL_INSTAGRAM_APP_SECRET,
  );
  checkMetaPreviousSecret(
    'CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS',
    config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS,
    'CHANNEL_INSTAGRAM_APP_SECRET',
    config.CHANNEL_INSTAGRAM_APP_SECRET,
  );
  if (
    !config.CHANNEL_META_APP_SECRET &&
    config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS !== undefined &&
    config.CHANNEL_META_APP_SECRET_PREVIOUS !== undefined &&
    config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS !== config.CHANNEL_META_APP_SECRET_PREVIOUS
  ) {
    throw new Error('CHANNEL_META_APP_SECRET_PREVIOUS is not CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS; remove one or match them');
  }
  if (
    !config.CHANNEL_META_APP_SECRET &&
    config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES !== undefined &&
    config.CHANNEL_META_APP_PREVIOUS_SIGNATURES !== undefined &&
    config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES !== config.CHANNEL_META_APP_PREVIOUS_SIGNATURES
  ) {
    throw new Error('CHANNEL_META_APP_PREVIOUS_SIGNATURES is not CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES; remove one or match them');
  }
  if (
    !config.CHANNEL_META_APP_SECRET &&
    config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL !== undefined &&
    config.CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL !== undefined &&
    parseMetaPreviousUntilMs(config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL) !==
      parseMetaPreviousUntilMs(config.CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL)
  ) {
    throw new Error('CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL is not CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL; remove one or match them');
  }
  if (config.CHANNEL_META_WEBHOOK_VERIFY_TOKEN !== undefined) {
    if (!config.CHANNEL_META_APP_ID && !config.CHANNEL_INSTAGRAM_APP_ID && !config.CHANNEL_THREADS_APP_ID) throw new Error('CHANNEL_META_WEBHOOK_VERIFY_TOKEN needs CHANNEL_META_APP_ID and CHANNEL_META_APP_SECRET, CHANNEL_INSTAGRAM_APP_ID and CHANNEL_INSTAGRAM_APP_SECRET, or CHANNEL_THREADS_APP_ID and CHANNEL_THREADS_APP_SECRET');
    if (!/^\S{8,200}$/.test(config.CHANNEL_META_WEBHOOK_VERIFY_TOKEN)) throw new Error('CHANNEL_META_WEBHOOK_VERIFY_TOKEN is the verify token for the Meta Page webhook: 8 to 200 characters, no spaces');
  }
  if (Boolean(config.CHANNEL_META_ADS_APP_ID) !== Boolean(config.CHANNEL_META_ADS_APP_SECRET)) {
    throw new Error('set both CHANNEL_META_ADS_APP_ID and CHANNEL_META_ADS_APP_SECRET, or neither');
  }
  if (config.CHANNEL_META_ADS_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_META_ADS_APP_ID)) throw new Error('CHANNEL_META_ADS_APP_ID is the numeric id of the Meta app');
  checkMetaPreviousSecret(
    'CHANNEL_META_ADS_APP_SECRET_PREVIOUS',
    config.CHANNEL_META_ADS_APP_SECRET_PREVIOUS,
    'CHANNEL_META_ADS_APP_SECRET',
    config.CHANNEL_META_ADS_APP_SECRET,
  );
  if (Boolean(config.CHANNEL_META_ADS_WRITE_APP_ID) !== Boolean(config.CHANNEL_META_ADS_WRITE_APP_SECRET)) {
    throw new Error('set both CHANNEL_META_ADS_WRITE_APP_ID and CHANNEL_META_ADS_WRITE_APP_SECRET, or neither');
  }
  if (config.CHANNEL_META_ADS_WRITE_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_META_ADS_WRITE_APP_ID)) throw new Error('CHANNEL_META_ADS_WRITE_APP_ID is the numeric id of the Meta app');
  checkMetaPreviousSecret(
    'CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS',
    config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS,
    'CHANNEL_META_ADS_WRITE_APP_SECRET',
    config.CHANNEL_META_ADS_WRITE_APP_SECRET,
  );
  if (Boolean(config.CHANNEL_THREADS_APP_ID) !== Boolean(config.CHANNEL_THREADS_APP_SECRET)) throw new Error('set both CHANNEL_THREADS_APP_ID and CHANNEL_THREADS_APP_SECRET, or neither');
  if (config.CHANNEL_THREADS_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_THREADS_APP_ID)) throw new Error('CHANNEL_THREADS_APP_ID is the numeric id of the Threads app');
  checkMetaPreviousSecret(
    'CHANNEL_THREADS_APP_SECRET_PREVIOUS',
    config.CHANNEL_THREADS_APP_SECRET_PREVIOUS,
    'CHANNEL_THREADS_APP_SECRET',
    config.CHANNEL_THREADS_APP_SECRET,
  );
  // When CHANNEL_META_APP_SECRET is unset, Instagram inherits CHANNEL_META_APP_SECRET_PREVIOUS (matching metaConversationSecrets).
  const effectiveInstagramPrevious =
    config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS ??
    (!config.CHANNEL_META_APP_SECRET ? config.CHANNEL_META_APP_SECRET_PREVIOUS : undefined);
  const instagramPreviousName =
    config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS === undefined &&
    !config.CHANNEL_META_APP_SECRET &&
    config.CHANNEL_META_APP_SECRET_PREVIOUS !== undefined
      ? 'CHANNEL_META_APP_SECRET_PREVIOUS'
      : 'CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS';
  const effectiveInstagramPreviousSignatures =
    config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES ??
    (!config.CHANNEL_META_APP_SECRET ? config.CHANNEL_META_APP_PREVIOUS_SIGNATURES : undefined);
  const effectiveInstagramPreviousSignaturesUntil =
    config.CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL ??
    (!config.CHANNEL_META_APP_SECRET ? config.CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL : undefined);
  type MetaAppEntry = {
    readonly prefix: string;
    readonly id: string | undefined;
    readonly secret: string | undefined;
    readonly previous: string | undefined;
    readonly previousName?: string;
    readonly previousSignatures?: 'true' | 'false' | undefined;
    readonly previousSignaturesUntil?: string | undefined;
  };
  const metaAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_META_APP',
    id: config.CHANNEL_META_APP_ID,
    secret: config.CHANNEL_META_APP_SECRET,
    previous: config.CHANNEL_META_APP_SECRET_PREVIOUS,
    previousSignatures: config.CHANNEL_META_APP_PREVIOUS_SIGNATURES,
    previousSignaturesUntil: config.CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL,
  };
  const instagramAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_INSTAGRAM_APP',
    id: config.CHANNEL_INSTAGRAM_APP_ID,
    secret: config.CHANNEL_INSTAGRAM_APP_SECRET,
    previous: effectiveInstagramPrevious,
    previousName: instagramPreviousName,
    previousSignatures: effectiveInstagramPreviousSignatures,
    previousSignaturesUntil: effectiveInstagramPreviousSignaturesUntil,
  };
  const adsAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_META_ADS_APP',
    id: config.CHANNEL_META_ADS_APP_ID,
    secret: config.CHANNEL_META_ADS_APP_SECRET,
    previous: config.CHANNEL_META_ADS_APP_SECRET_PREVIOUS,
    previousSignatures: config.CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES,
    previousSignaturesUntil: config.CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL,
  };
  const adsWriteAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_META_ADS_WRITE_APP',
    id: config.CHANNEL_META_ADS_WRITE_APP_ID,
    secret: config.CHANNEL_META_ADS_WRITE_APP_SECRET,
    previous: config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS,
    previousSignatures: config.CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES,
    previousSignaturesUntil: config.CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL,
  };
  const threadsAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_THREADS_APP',
    id: config.CHANNEL_THREADS_APP_ID,
    secret: config.CHANNEL_THREADS_APP_SECRET,
    previous: config.CHANNEL_THREADS_APP_SECRET_PREVIOUS,
    previousSignatures: config.CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES,
    previousSignaturesUntil: config.CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL,
  };
  // One Meta app has one secret (and one previous secret during rotation): settings that share an app ID must share both values.
  const checkSharedMetaApp = (app: MetaAppEntry, against: readonly MetaAppEntry[]): void => {
    if (!app.id) return;
    for (const other of against) {
      if (!other.id || other.id !== app.id) continue;
      if (app.secret !== other.secret) {
        throw new Error(`${app.prefix}_ID is the id of ${other.prefix}_ID but its secret is not ${other.prefix}_SECRET; one Meta app has one secret`);
      }
      if (app.previous !== other.previous) {
        const otherPrevName = other.previousName ?? `${other.prefix}_SECRET_PREVIOUS`;
        throw new Error(`${app.prefix}_ID is the id of ${other.prefix}_ID but its previous secret is not ${otherPrevName}; one Meta app has one secret`);
      }
      if (app.previousSignatures !== undefined && other.previousSignatures !== undefined && app.previousSignatures !== other.previousSignatures) {
        throw new Error(`${app.prefix}_ID is the id of ${other.prefix}_ID so ${app.prefix}_PREVIOUS_SIGNATURES must match ${other.prefix}_PREVIOUS_SIGNATURES`);
      }
      if (
        app.previousSignaturesUntil !== undefined &&
        other.previousSignaturesUntil !== undefined &&
        parseMetaPreviousUntilMs(app.previousSignaturesUntil) !== parseMetaPreviousUntilMs(other.previousSignaturesUntil)
      ) {
        throw new Error(`${app.prefix}_ID is the id of ${other.prefix}_ID so ${app.prefix}_PREVIOUS_SIGNATURES_UNTIL must match ${other.prefix}_PREVIOUS_SIGNATURES_UNTIL`);
      }
    }
  };
  checkSharedMetaApp(instagramAppEntry, [metaAppEntry]);
  checkSharedMetaApp(adsWriteAppEntry, [adsAppEntry, metaAppEntry, instagramAppEntry]);
  checkSharedMetaApp(adsAppEntry, [metaAppEntry, instagramAppEntry]);
  checkSharedMetaApp(threadsAppEntry, [metaAppEntry, instagramAppEntry, adsAppEntry, adsWriteAppEntry]);
  const allMetaApps: readonly MetaAppEntry[] = [metaAppEntry, instagramAppEntry, adsAppEntry, adsWriteAppEntry, threadsAppEntry];
  // An app that serves the Pages and the writing but not the reads: the person's Pages and Instagram tokens would hold the permission to
  // change campaigns, and the close at the switch-off covers the reading connections only. Use the read ads app, or an app of its own.
  if (config.CHANNEL_META_ADS_WRITE_APP_ID && [config.CHANNEL_META_APP_ID, config.CHANNEL_INSTAGRAM_APP_ID].includes(config.CHANNEL_META_ADS_WRITE_APP_ID) && config.CHANNEL_META_ADS_WRITE_APP_ID !== config.CHANNEL_META_ADS_APP_ID) {
    throw new Error(`CHANNEL_META_ADS_WRITE_APP_ID is the ${config.CHANNEL_META_ADS_WRITE_APP_ID === config.CHANNEL_META_APP_ID ? 'Pages' : 'Instagram'} app but not the read ads app: the Pages and Instagram tokens of the person who grants it could then change campaigns; use the read ads app or a Meta app of its own`);
  }
  if (Boolean(config.CHANNEL_LINKEDIN_CLIENT_ID) !== Boolean(config.CHANNEL_LINKEDIN_CLIENT_SECRET)) throw new Error('set both CHANNEL_LINKEDIN_CLIENT_ID and CHANNEL_LINKEDIN_CLIENT_SECRET, or neither');
  if (config.CHANNEL_LINKEDIN_CLIENT_ID && !/^[A-Za-z0-9]{8,64}$/.test(config.CHANNEL_LINKEDIN_CLIENT_ID)) throw new Error('CHANNEL_LINKEDIN_CLIENT_ID is the client id of the LinkedIn app');
  if (Boolean(config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID) !== Boolean(config.CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET)) throw new Error('set both CHANNEL_LINKEDIN_PAGE_CLIENT_ID and CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET, or neither');
  if (config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID && !/^[A-Za-z0-9]{8,64}$/.test(config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID)) throw new Error('CHANNEL_LINKEDIN_PAGE_CLIENT_ID is the client id of the LinkedIn Company Pages app');
  const linkedinPageViaHub = config.CHANNEL_OAUTH_HUB_URL !== undefined && config.CHANNEL_OAUTH_HUB_PROVIDERS.includes('linkedin_page');
  if (config.CHANNEL_LINKEDIN_ORGANIZATIONS === 'true' && !config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID && !config.CHANNEL_LINKEDIN_CLIENT_ID && !linkedinPageViaHub) throw new Error('CHANNEL_LINKEDIN_ORGANIZATIONS needs CHANNEL_LINKEDIN_PAGE_CLIENT_ID and CHANNEL_LINKEDIN_PAGE_CLIENT_SECRET, or CHANNEL_LINKEDIN_CLIENT_ID and CHANNEL_LINKEDIN_CLIENT_SECRET');
  if (Boolean(config.CHANNEL_TIKTOK_CLIENT_KEY) !== Boolean(config.CHANNEL_TIKTOK_CLIENT_SECRET)) throw new Error('set both CHANNEL_TIKTOK_CLIENT_KEY and CHANNEL_TIKTOK_CLIENT_SECRET, or neither');
  if (config.CHANNEL_TIKTOK_CLIENT_KEY && !/^[A-Za-z0-9]{8,64}$/.test(config.CHANNEL_TIKTOK_CLIENT_KEY)) throw new Error('CHANNEL_TIKTOK_CLIENT_KEY is the client key of the TikTok app');
  if (Boolean(config.CHANNEL_GOOGLE_CLIENT_ID) !== Boolean(config.CHANNEL_GOOGLE_CLIENT_SECRET)) throw new Error('set both CHANNEL_GOOGLE_CLIENT_ID and CHANNEL_GOOGLE_CLIENT_SECRET, or neither');
  if (Boolean(config.CHANNEL_GOOGLE_ADS_CLIENT_ID) !== Boolean(config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET)) throw new Error('set both CHANNEL_GOOGLE_ADS_CLIENT_ID and CHANNEL_GOOGLE_ADS_CLIENT_SECRET, or neither');
  if (config.CHANNEL_GOOGLE_ADS_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.CHANNEL_GOOGLE_ADS_CLIENT_ID)) throw new Error('CHANNEL_GOOGLE_ADS_CLIENT_ID is the client id of a Google OAuth web client');
  const googleAdsWriteVars = [
    config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID,
    config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET,
    config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN,
  ];
  const googleWriteHubDeveloperTokenOnly =
    config.CHANNEL_OAUTH_HUB_URL !== undefined &&
    config.CHANNEL_OAUTH_HUB_PROVIDERS.includes('googlewrite_ads') &&
    !config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID &&
    !config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET &&
    Boolean(config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN);
  if (googleAdsWriteVars.some(Boolean) && !googleAdsWriteVars.every(Boolean) && !googleWriteHubDeveloperTokenOnly) {
    throw new Error('set CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID, CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET, and CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN together, or none');
  }
  if (config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID)) {
    throw new Error('CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID is the client id of a Google OAuth web client');
  }
  if (config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN && !/^[\x21-\x7e]{6,128}$/.test(config.CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN)) {
    throw new Error('CHANNEL_GOOGLE_ADS_WRITE_DEVELOPER_TOKEN is the Google Ads developer token (6 to 128 visible ASCII characters)');
  }
  if (Boolean(config.CHANNEL_LINKEDIN_ADS_CLIENT_ID) !== Boolean(config.CHANNEL_LINKEDIN_ADS_CLIENT_SECRET)) throw new Error('set both CHANNEL_LINKEDIN_ADS_CLIENT_ID and CHANNEL_LINKEDIN_ADS_CLIENT_SECRET, or neither');
  if (config.CHANNEL_LINKEDIN_ADS_CLIENT_ID && !/^[A-Za-z0-9_-]{6,64}$/.test(config.CHANNEL_LINKEDIN_ADS_CLIENT_ID)) throw new Error('CHANNEL_LINKEDIN_ADS_CLIENT_ID is the client id of the LinkedIn Ads app');
  if (Boolean(config.CHANNEL_TIKTOK_ADS_APP_ID) !== Boolean(config.CHANNEL_TIKTOK_ADS_APP_SECRET)) throw new Error('set both CHANNEL_TIKTOK_ADS_APP_ID and CHANNEL_TIKTOK_ADS_APP_SECRET, or neither');
  if (config.CHANNEL_TIKTOK_ADS_APP_ID && !/^[0-9A-Za-z_-]{4,64}$/.test(config.CHANNEL_TIKTOK_ADS_APP_ID)) throw new Error('CHANNEL_TIKTOK_ADS_APP_ID is the app id of the TikTok for Business app');
  if (Boolean(config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID) !== Boolean(config.CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET)) throw new Error('set both CHANNEL_TIKTOK_ADS_WRITE_APP_ID and CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET, or neither');
  if (config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID && !/^[0-9A-Za-z_-]{4,64}$/.test(config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID)) throw new Error('CHANNEL_TIKTOK_ADS_WRITE_APP_ID is the app id of the TikTok for Business write app');
  if (Boolean(config.CHANNEL_X_ADS_CLIENT_ID) !== Boolean(config.CHANNEL_X_ADS_CLIENT_SECRET)) throw new Error('set both CHANNEL_X_ADS_CLIENT_ID and CHANNEL_X_ADS_CLIENT_SECRET, or neither');
  if (config.CHANNEL_X_ADS_CLIENT_ID && !/^[A-Za-z0-9_-]{16,64}$/.test(config.CHANNEL_X_ADS_CLIENT_ID)) throw new Error('CHANNEL_X_ADS_CLIENT_ID is the OAuth 2.0 client id of an X developer app');
  if (Boolean(config.CHANNEL_X_ADS_WRITE_CLIENT_ID) !== Boolean(config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET)) {
    throw new Error('set both CHANNEL_X_ADS_WRITE_CLIENT_ID and CHANNEL_X_ADS_WRITE_CLIENT_SECRET, or neither');
  }
  if (config.CHANNEL_X_ADS_WRITE_CLIENT_ID && !/^[A-Za-z0-9_-]{16,64}$/.test(config.CHANNEL_X_ADS_WRITE_CLIENT_ID)) {
    throw new Error('CHANNEL_X_ADS_WRITE_CLIENT_ID is the OAuth 2.0 client id of an X developer app');
  }
  if (Boolean(config.CALENDAR_GOOGLE_CLIENT_ID) !== Boolean(config.CALENDAR_GOOGLE_CLIENT_SECRET)) throw new Error('set both CALENDAR_GOOGLE_CLIENT_ID and CALENDAR_GOOGLE_CLIENT_SECRET, or neither');
  if (config.CALENDAR_GOOGLE_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.CALENDAR_GOOGLE_CLIENT_ID)) throw new Error('CALENDAR_GOOGLE_CLIENT_ID is the client id of a Google OAuth web client');
  if (Boolean(config.CALENDAR_MICROSOFT_CLIENT_ID) !== Boolean(config.CALENDAR_MICROSOFT_CLIENT_SECRET)) throw new Error('set both CALENDAR_MICROSOFT_CLIENT_ID and CALENDAR_MICROSOFT_CLIENT_SECRET, or neither');
  if (config.CALENDAR_MICROSOFT_CLIENT_ID && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(config.CALENDAR_MICROSOFT_CLIENT_ID)) throw new Error('CALENDAR_MICROSOFT_CLIENT_ID is the application (client) id of a Microsoft Entra app registration, a UUID');
  if (Boolean(config.MAIL_GMAIL_CLIENT_ID) !== Boolean(config.MAIL_GMAIL_CLIENT_SECRET)) throw new Error('set both MAIL_GMAIL_CLIENT_ID and MAIL_GMAIL_CLIENT_SECRET, or neither');
  if (config.MAIL_GMAIL_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.MAIL_GMAIL_CLIENT_ID)) throw new Error('MAIL_GMAIL_CLIENT_ID is the client id of a Google OAuth web client');
  if (Boolean(config.MAIL_OUTLOOK_CLIENT_ID) !== Boolean(config.MAIL_OUTLOOK_CLIENT_SECRET)) throw new Error('set both MAIL_OUTLOOK_CLIENT_ID and MAIL_OUTLOOK_CLIENT_SECRET, or neither');
  if (config.MAIL_OUTLOOK_CLIENT_ID && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(config.MAIL_OUTLOOK_CLIENT_ID)) throw new Error('MAIL_OUTLOOK_CLIENT_ID is the application (client) id of a Microsoft Entra app registration, a UUID');
  if (config.MAIL_OUTLOOK_TENANT && !/^(?:common|organizations|consumers|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63})$/.test(config.MAIL_OUTLOOK_TENANT)) throw new Error('MAIL_OUTLOOK_TENANT is common, organizations, consumers, a directory id or a verified domain');
  if (Boolean(config.CRM_GMAIL_CLIENT_ID) !== Boolean(config.CRM_GMAIL_CLIENT_SECRET)) throw new Error('set both CRM_GMAIL_CLIENT_ID and CRM_GMAIL_CLIENT_SECRET, or neither');
  if (config.CRM_GMAIL_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.CRM_GMAIL_CLIENT_ID)) throw new Error('CRM_GMAIL_CLIENT_ID is the client id of a Google OAuth web client');
  if (Boolean(config.CRM_OUTLOOK_CLIENT_ID) !== Boolean(config.CRM_OUTLOOK_CLIENT_SECRET)) throw new Error('set both CRM_OUTLOOK_CLIENT_ID and CRM_OUTLOOK_CLIENT_SECRET, or neither');
  if (config.CRM_OUTLOOK_CLIENT_ID && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(config.CRM_OUTLOOK_CLIENT_ID)) throw new Error('CRM_OUTLOOK_CLIENT_ID is the application (client) id of a Microsoft Entra app registration, a UUID');
  if (Boolean(config.MEETINGS_GOOGLE_CLIENT_ID) !== Boolean(config.MEETINGS_GOOGLE_CLIENT_SECRET)) throw new Error('set both MEETINGS_GOOGLE_CLIENT_ID and MEETINGS_GOOGLE_CLIENT_SECRET, or neither');
  if (config.MEETINGS_GOOGLE_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.MEETINGS_GOOGLE_CLIENT_ID)) throw new Error('MEETINGS_GOOGLE_CLIENT_ID is the client id of a Google OAuth web client');
  if (Boolean(config.MEETINGS_GOOGLE_PICKER_API_KEY) !== Boolean(config.MEETINGS_GOOGLE_PICKER_APP_ID)) throw new Error('set both MEETINGS_GOOGLE_PICKER_API_KEY and MEETINGS_GOOGLE_PICKER_APP_ID, or neither');
  if (config.MEETINGS_GOOGLE_PICKER_API_KEY && !config.MEETINGS_GOOGLE_CLIENT_ID) throw new Error('MEETINGS_GOOGLE_PICKER_API_KEY needs the Google Meet client (MEETINGS_GOOGLE_CLIENT_ID and MEETINGS_GOOGLE_CLIENT_SECRET)');
  if (Boolean(config.ZOOM_OAUTH_CLIENT_ID) !== Boolean(config.ZOOM_OAUTH_CLIENT_SECRET)) throw new Error('set both ZOOM_OAUTH_CLIENT_ID and ZOOM_OAUTH_CLIENT_SECRET, or neither');
  if (Boolean(config.TEAMS_OAUTH_CLIENT_ID) !== Boolean(config.TEAMS_OAUTH_CLIENT_SECRET)) throw new Error('set both TEAMS_OAUTH_CLIENT_ID and TEAMS_OAUTH_CLIENT_SECRET, or neither');
  if (config.TEAMS_OAUTH_CLIENT_ID && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(config.TEAMS_OAUTH_CLIENT_ID)) throw new Error('TEAMS_OAUTH_CLIENT_ID is the application (client) id of a Microsoft Entra app registration, a UUID');
  if (config.ZOOM_OAUTH_CLIENT_ID && !/^[A-Za-z0-9_-]{8,64}$/.test(config.ZOOM_OAUTH_CLIENT_ID)) throw new Error('ZOOM_OAUTH_CLIENT_ID is the client id of the Zoom app (letters, digits, - and _)');
  if (config.ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS !== undefined && config.ZOOM_WEBHOOK_SECRET_TOKEN === undefined) throw new Error('ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS is set without ZOOM_WEBHOOK_SECRET_TOKEN');
  for (const name of ['ZOOM_WEBHOOK_SECRET_TOKEN', 'ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS'] as const) {
    const value = config[name];
    // 16 at least: an unsigned URL validation challenge hands anyone the HMAC of a plainToken they choose, so a short token could be guessed offline. Zoom's own are random and about 22 characters.
    if (value !== undefined && !/^\S{16,200}$/.test(value)) throw new Error(`${name} is the secret token of the Zoom app: 16 to 200 characters, no whitespace`);
  }
  if (config.MEETINGS_BOT_ZOOM_RTMS === 'on' && config.ZOOM_WEBHOOK_SECRET_TOKEN === undefined) throw new Error('MEETINGS_BOT_ZOOM_RTMS=on needs ZOOM_WEBHOOK_SECRET_TOKEN');
  if (config.ZOOM_WEBHOOK_SECRET_TOKEN !== undefined && !config.ZOOM_OAUTH_CLIENT_ID) throw new Error('ZOOM_WEBHOOK_SECRET_TOKEN needs ZOOM_OAUTH_CLIENT_ID and ZOOM_OAUTH_CLIENT_SECRET');
  if (config.ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS !== undefined && config.ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS === config.ZOOM_WEBHOOK_SECRET_TOKEN) throw new Error('ZOOM_WEBHOOK_SECRET_TOKEN_PREVIOUS is the same as ZOOM_WEBHOOK_SECRET_TOKEN: remove it');
  if (config.CALENDAR_MICROSOFT_TENANT && !/^(?:common|organizations|consumers|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63})$/.test(config.CALENDAR_MICROSOFT_TENANT)) throw new Error('CALENDAR_MICROSOFT_TENANT is common, organizations, consumers, a directory id or a verified domain');
  if (config.CHANNEL_GOOGLE_BUSINESS === 'true' && !config.CHANNEL_GOOGLE_CLIENT_ID) throw new Error('CHANNEL_GOOGLE_BUSINESS needs CHANNEL_GOOGLE_CLIENT_ID and CHANNEL_GOOGLE_CLIENT_SECRET');
  if (config.CHANNEL_GOOGLE_CLIENT_ID && !/^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/.test(config.CHANNEL_GOOGLE_CLIENT_ID)) throw new Error('CHANNEL_GOOGLE_CLIENT_ID is the client id of a Google OAuth web client');
  if (Boolean(config.CHANNEL_X_CLIENT_ID) !== Boolean(config.CHANNEL_X_CLIENT_SECRET)) throw new Error('set both CHANNEL_X_CLIENT_ID and CHANNEL_X_CLIENT_SECRET, or neither');
  // Ludy's own Lazada partner app (#5491): both or neither, in the shape the connection's secret allows (printable ASCII without spaces, the key short enough for the `app_key` column). Nothing here echoes a value.
  if (Boolean(config.MARKETPLACE_LAZADA_APP_KEY) !== Boolean(config.MARKETPLACE_LAZADA_APP_SECRET)) throw new Error('set both MARKETPLACE_LAZADA_APP_KEY and MARKETPLACE_LAZADA_APP_SECRET, or neither');
  if (config.MARKETPLACE_LAZADA_APP_KEY && !/^[\x21-\x7e]{1,100}$/.test(config.MARKETPLACE_LAZADA_APP_KEY)) throw new Error('MARKETPLACE_LAZADA_APP_KEY is the app key of the Lazada app (printable characters, no spaces, at most 100)');
  if (config.MARKETPLACE_LAZADA_APP_SECRET && !/^[\x21-\x7e]{1,400}$/.test(config.MARKETPLACE_LAZADA_APP_SECRET)) throw new Error('MARKETPLACE_LAZADA_APP_SECRET is the app secret of the Lazada app (printable characters, no spaces, at most 400)');
  // Ludy's own TikTok Shop partner app (#5491, slice 2): all three or none, in the shape the connection's secret allows (the Service ID short enough for the `app_key` column). Nothing here echoes a value.
  const tiktokApp = [config.MARKETPLACE_TIKTOK_APP_KEY, config.MARKETPLACE_TIKTOK_APP_SECRET, config.MARKETPLACE_TIKTOK_SERVICE_ID];
  if (tiktokApp.some(Boolean) && !tiktokApp.every(Boolean)) throw new Error('set all of MARKETPLACE_TIKTOK_APP_KEY, MARKETPLACE_TIKTOK_APP_SECRET and MARKETPLACE_TIKTOK_SERVICE_ID, or none');
  if (config.MARKETPLACE_TIKTOK_APP_KEY && !/^[\x21-\x7e]{1,100}$/.test(config.MARKETPLACE_TIKTOK_APP_KEY)) throw new Error('MARKETPLACE_TIKTOK_APP_KEY is the app key of the TikTok Shop app (printable characters, no spaces, at most 100)');
  if (config.MARKETPLACE_TIKTOK_APP_SECRET && !/^[\x21-\x7e]{1,400}$/.test(config.MARKETPLACE_TIKTOK_APP_SECRET)) throw new Error('MARKETPLACE_TIKTOK_APP_SECRET is the app secret of the TikTok Shop app (printable characters, no spaces, at most 400)');
  if (config.MARKETPLACE_TIKTOK_SERVICE_ID && !/^[\x21-\x7e]{1,100}$/.test(config.MARKETPLACE_TIKTOK_SERVICE_ID)) throw new Error('MARKETPLACE_TIKTOK_SERVICE_ID is the Service ID of the TikTok Shop app (printable characters, no spaces, at most 100)');
  // Ludy's own Shopee partner app (#5491, slice 3): both or neither, in the shape a Shopee connection's secret allows (a numeric partner id, a printable key). Nothing here echoes a value.
  if (Boolean(config.MARKETPLACE_SHOPEE_PARTNER_ID) !== Boolean(config.MARKETPLACE_SHOPEE_PARTNER_KEY)) throw new Error('set both MARKETPLACE_SHOPEE_PARTNER_ID and MARKETPLACE_SHOPEE_PARTNER_KEY, or neither');
  if (config.MARKETPLACE_SHOPEE_PARTNER_ID && !/^[1-9]\d{0,11}$/.test(config.MARKETPLACE_SHOPEE_PARTNER_ID)) throw new Error('MARKETPLACE_SHOPEE_PARTNER_ID is the numeric partner id of the Shopee app');
  if (config.MARKETPLACE_SHOPEE_PARTNER_KEY && !/^[\x21-\x7e]{1,400}$/.test(config.MARKETPLACE_SHOPEE_PARTNER_KEY)) throw new Error('MARKETPLACE_SHOPEE_PARTNER_KEY is the partner key of the Shopee app (printable characters, no spaces, at most 400)');
  if (Boolean(config.CHANNEL_PINTEREST_APP_ID) !== Boolean(config.CHANNEL_PINTEREST_APP_SECRET)) throw new Error('set both CHANNEL_PINTEREST_APP_ID and CHANNEL_PINTEREST_APP_SECRET, or neither');
  if (config.CHANNEL_PINTEREST_APP_ID && !/^\d{4,32}$/.test(config.CHANNEL_PINTEREST_APP_ID)) throw new Error('CHANNEL_PINTEREST_APP_ID is the numeric id of the Pinterest app');
  if (config.CHANNEL_X_CLIENT_ID && !/^[A-Za-z0-9_-]{16,64}$/.test(config.CHANNEL_X_CLIENT_ID)) throw new Error('CHANNEL_X_CLIENT_ID is the OAuth 2.0 client id of the X app');
  if (config.CHANNEL_OAUTH_HUB_URL && !config.CHANNEL_OAUTH_HUB_API_KEY) {
    throw new Error('CHANNEL_OAUTH_HUB_URL needs CHANNEL_OAUTH_HUB_API_KEY');
  }
  if (config.CHANNEL_OAUTH_HUB_PROVIDERS.length > 0 && !config.CHANNEL_OAUTH_HUB_URL) {
    throw new Error('CHANNEL_OAUTH_HUB_PROVIDERS is set without CHANNEL_OAUTH_HUB_URL');
  }
  if (config.TRANSCRIBE_BASE_URL !== undefined) {
    const url = new URL(config.TRANSCRIBE_BASE_URL);
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname) && config.TRANSCRIBE_ALLOW_INSECURE_HTTP !== '1') {
      throw new Error('TRANSCRIBE_BASE_URL must be https (http only for localhost or 127.0.0.1, or any host with TRANSCRIBE_ALLOW_INSECURE_HTTP=1 on a private network)');
    }
  }
  if (config.BANK_FEED_SANDBOX_WEBHOOK_SECRET !== undefined) {
    if (config.BANK_FEED_SANDBOX !== 'true') throw new Error('BANK_FEED_SANDBOX_WEBHOOK_SECRET is set without BANK_FEED_SANDBOX=true');
    if (config.BANK_FEED_SANDBOX_WEBHOOK_SECRET.length < 32) throw new Error('BANK_FEED_SANDBOX_WEBHOOK_SECRET must be at least 32 characters');
  }
  if (config.BANK_FEED_TINGEE_UAT === 'true' && config.BANK_FEED_TINGEE !== 'true') throw new Error('BANK_FEED_TINGEE_UAT=true is set without BANK_FEED_TINGEE=true');
  if (config.BANK_FEED_TINGEE === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_TINGEE=true seals each org\'s Tingee credential: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (config.BANK_FEED_SEPAY_SANDBOX === 'true' && config.BANK_FEED_SEPAY !== 'true') throw new Error('BANK_FEED_SEPAY_SANDBOX=true is set without BANK_FEED_SEPAY=true');
  if (config.BANK_FEED_SEPAY === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_SEPAY=true seals each org\'s SePay token: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (config.BANK_FEED_WISE_SANDBOX === 'true' && config.BANK_FEED_WISE !== 'true') throw new Error('BANK_FEED_WISE_SANDBOX=true is set without BANK_FEED_WISE=true');
  if (config.BANK_FEED_WISE === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_WISE=true seals each org\'s Wise token: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (config.BANK_FEED_STRIPE === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_STRIPE=true seals each org\'s Stripe restricted key: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (config.BANK_FEED_PLAID_SANDBOX === 'true' && config.BANK_FEED_PLAID !== 'true') throw new Error('BANK_FEED_PLAID_SANDBOX=true is set without BANK_FEED_PLAID=true');
  if (Boolean(config.BANK_FEED_PLAID_CLIENT_ID) !== Boolean(config.BANK_FEED_PLAID_SECRET)) {
    throw new Error('set both BANK_FEED_PLAID_CLIENT_ID and BANK_FEED_PLAID_SECRET, or neither');
  }
  if (config.BANK_FEED_PLAID === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_PLAID=true seals each org\'s Plaid token: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (Boolean(config.BANK_FEED_GOCARDLESS_SECRET_ID) !== Boolean(config.BANK_FEED_GOCARDLESS_SECRET_KEY)) {
    throw new Error('set both BANK_FEED_GOCARDLESS_SECRET_ID and BANK_FEED_GOCARDLESS_SECRET_KEY, or neither');
  }
  if (config.BANK_FEED_GOCARDLESS === 'true' && config.CREDENTIAL_KEY === undefined && config.CREDENTIAL_KEY_FILE === undefined) {
    throw new Error('BANK_FEED_GOCARDLESS=true seals each org\'s GoCardless requisition: set CREDENTIAL_KEY (or CREDENTIAL_KEY_FILE)');
  }
  if (Boolean(config.CHANNEL_ZALO_APP_ID) !== Boolean(config.CHANNEL_ZALO_APP_SECRET)) throw new Error('set both CHANNEL_ZALO_APP_ID and CHANNEL_ZALO_APP_SECRET, or neither');
  if (config.CHANNEL_ZALO_APP_ID && !/^\d{1,32}$/.test(config.CHANNEL_ZALO_APP_ID)) throw new Error('CHANNEL_ZALO_APP_ID is the numeric id of the Zalo app');
  if (config.CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS !== undefined) {
    if (config.CHANNEL_ZALO_OA_SECRET_KEY === undefined) throw new Error('CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS is set without CHANNEL_ZALO_OA_SECRET_KEY');
    if (!/^\S{8,200}$/.test(config.CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS)) throw new Error('CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS is an OA secret key: 8 to 200 characters, no whitespace');
    if (config.CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS === config.CHANNEL_ZALO_OA_SECRET_KEY) throw new Error('CHANNEL_ZALO_OA_SECRET_KEY_PREVIOUS is the same as CHANNEL_ZALO_OA_SECRET_KEY: remove it');
  }
  if (config.CHANNEL_ZALO_OA_SECRET_KEY !== undefined) {
    if (!config.CHANNEL_ZALO_APP_ID) throw new Error('CHANNEL_ZALO_OA_SECRET_KEY needs CHANNEL_ZALO_APP_ID and CHANNEL_ZALO_APP_SECRET');
    if (!/^\S{8,200}$/.test(config.CHANNEL_ZALO_OA_SECRET_KEY)) throw new Error('CHANNEL_ZALO_OA_SECRET_KEY is the OA secret key of the Zalo app: 8 to 200 characters, no spaces');
  }
  if (config.CHANNEL_WHATSAPP_APP_SECRET !== undefined && !/^\S{8,200}$/.test(config.CHANNEL_WHATSAPP_APP_SECRET)) throw new Error('CHANNEL_WHATSAPP_APP_SECRET is the secret of the Meta app of the WhatsApp product: 8 to 200 characters, no whitespace');
  if (config.CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS !== undefined) {
    if (config.CHANNEL_WHATSAPP_APP_SECRET === undefined) throw new Error('CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is set without CHANNEL_WHATSAPP_APP_SECRET');
    if (!/^\S{8,200}$/.test(config.CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS)) throw new Error('CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is a Meta app secret: 8 to 200 characters, no whitespace');
    if (config.CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS === config.CHANNEL_WHATSAPP_APP_SECRET) throw new Error('CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS is the same as CHANNEL_WHATSAPP_APP_SECRET: remove it');
  }
  // A distinct Meta app's *_PREVIOUS secret must never match another Meta app's current secret (including WhatsApp, whether shared or separate).
  const whatsappAppEntry: MetaAppEntry = {
    prefix: 'CHANNEL_WHATSAPP_APP',
    id: undefined,
    secret: config.CHANNEL_WHATSAPP_APP_SECRET,
    previous: config.CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS,
  };
  const allMetaAppsWithWhatsapp: readonly MetaAppEntry[] = [...allMetaApps, whatsappAppEntry];
  for (const app of allMetaAppsWithWhatsapp) {
    if (app.previous === undefined || (app.prefix !== 'CHANNEL_WHATSAPP_APP' && !app.id)) continue;
    const prevName = app.previousName ?? `${app.prefix}_SECRET_PREVIOUS`;
    for (const other of allMetaAppsWithWhatsapp) {
      if (other === app || other.secret === undefined) continue;
      if (other.prefix !== 'CHANNEL_WHATSAPP_APP' && !other.id) continue;
      if (app.id !== undefined && other.id === app.id) continue;
      if (app.previous === other.secret) {
        throw new Error(
          `${prevName} is the same as ${other.prefix}_SECRET${other.id ? ` of another Meta app (${other.id})` : ''}; a previous secret cannot match another app's current secret`,
        );
      }
    }
  }
  if (config.CHANNEL_WHATSAPP_VERIFY_TOKEN !== undefined) {
    if (config.CHANNEL_WHATSAPP_APP_SECRET === undefined) throw new Error('CHANNEL_WHATSAPP_VERIFY_TOKEN needs CHANNEL_WHATSAPP_APP_SECRET');
    if (!/^\S{8,200}$/.test(config.CHANNEL_WHATSAPP_VERIFY_TOKEN)) throw new Error('CHANNEL_WHATSAPP_VERIFY_TOKEN is the verify token of the WhatsApp webhook: 8 to 200 characters, no spaces');
  }
  if (config.CHANNEL_WHATSAPP_MEDIA_HOSTS !== undefined) {
    const hosts = zaloMediaHostsOf(config.CHANNEL_WHATSAPP_MEDIA_HOSTS);
    if (hosts.length === 0 || hosts.length > 20 || hosts.some((h) => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h))) {
      throw new Error('CHANNEL_WHATSAPP_MEDIA_HOSTS is up to 20 domain names (for example fbsbx.com) separated by commas, each matching the domain and its subdomains');
    }
  }
  if (config.CHANNEL_ZALO_MEDIA_HOSTS !== undefined) {
    const hosts = zaloMediaHostsOf(config.CHANNEL_ZALO_MEDIA_HOSTS);
    if (hosts.length === 0 || hosts.length > 20 || hosts.some((h) => !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h))) {
      throw new Error('CHANNEL_ZALO_MEDIA_HOSTS is up to 20 domain names (for example zdn.vn) separated by commas, each matching the domain and its subdomains');
    }
  }
  if (config.LUDY_CONTEXT_TOKEN_KEY !== undefined) {
    const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(config.LUDY_CONTEXT_TOKEN_KEY.trim()) ? Buffer.from(config.LUDY_CONTEXT_TOKEN_KEY.trim(), 'base64') : Buffer.alloc(0);
    if (bytes.length < 32 || bytes.length > 64) throw new Error('LUDY_CONTEXT_TOKEN_KEY must be base64 of 32 to 64 random bytes');
  }
  if (config.MAIL_PROVISION_PROVIDER === 'stalwart') {
    if (!config.MAIL_PROVISION_ADMIN_URL || !config.MAIL_PROVISION_ADMIN_TOKEN) {
      throw new Error('MAIL_PROVISION_PROVIDER=stalwart requires MAIL_PROVISION_ADMIN_URL and MAIL_PROVISION_ADMIN_TOKEN');
    }
    const adminUrl = new URL(config.MAIL_PROVISION_ADMIN_URL);
    if (adminUrl.username || adminUrl.password) {
      throw new Error('MAIL_PROVISION_ADMIN_URL must not contain embedded credentials; use MAIL_PROVISION_ADMIN_TOKEN');
    }
    if (!isLocalUrl(config.PUBLIC_URL) && adminUrl.protocol !== 'https:') {
      throw new Error('MAIL_PROVISION_ADMIN_URL must use https on a public deployment');
    }
  }
  if (config.MAIL_PROVISION_MX_TARGET !== undefined && !normalizeHostedDomain(config.MAIL_PROVISION_MX_TARGET)) {
    throw new Error('MAIL_PROVISION_MX_TARGET must be a valid public FQDN (for example mail.example.vn)');
  }
  if (config.MAIL_PROVISION_SPF_INCLUDE !== undefined && !normalizeSpfIncludeDomain(config.MAIL_PROVISION_SPF_INCLUDE)) {
    throw new Error('MAIL_PROVISION_SPF_INCLUDE must be a valid public DNS name (for example _spf.example.vn)');
  }
  // A web app on another origin than the API calls it cross-origin, which the browser allows only for a listed origin.
  if (URL.canParse(config.PUBLIC_URL)) {
    const publicOrigin = new URL(config.PUBLIC_URL).origin;
    if (config.APP_URL !== undefined) {
      const appOrigin = new URL(config.APP_URL).origin;
      if (appOrigin !== publicOrigin && !config.CORS_ALLOWED_ORIGINS.includes(appOrigin)) {
        throw new Error(`APP_URL is another origin than PUBLIC_URL, so the app calls this API cross-origin: list ${appOrigin} in CORS_ALLOWED_ORIGINS`);
      }
    }
    for (const aliasOrigin of config.APP_URL_ALIASES) {
      if (aliasOrigin !== publicOrigin && !config.CORS_ALLOWED_ORIGINS.includes(aliasOrigin)) {
        throw new Error(`APP_URL_ALIASES lists ${aliasOrigin}, another origin than PUBLIC_URL, so the app calls this API cross-origin: list ${aliasOrigin} in CORS_ALLOWED_ORIGINS`);
      }
    }
  }
  if (config.PUBLIC_SUBDOMAIN_ALIASES.length > 0 && config.PUBLIC_SUBDOMAIN_BASE === undefined) {
    throw new Error('PUBLIC_SUBDOMAIN_ALIASES requires PUBLIC_SUBDOMAIN_BASE');
  }
  // Temporary objects can exist in a shared database (PUBLIC keeps TEMPORARY), and only the pool's own reset after each
  // checkout (DISCARD TEMP) clears them, which a transaction-mode pooler would send to another backend.
  if (config.LUDY_SHARED_DATABASE === 'true' && config.AUTH_SESSION_CHECK === 'db') {
    throw new Error('LUDY_SHARED_DATABASE=true cannot use AUTH_SESSION_CHECK=db: its auth-grants step is refused in a shared database; use AUTH_SESSION_CHECK=jwt');
  }
  // Supabase's transaction-mode pooler listens on port 6543 (its session mode and the direct connection on 5432): the one
  // URL-level sign of the pooler the reset cannot work behind. Another pooler is the operator's to keep out (runbook).
  if (config.LUDY_SHARED_DATABASE === 'true') {
    for (const [name, url] of [['DATABASE_URL', config.DATABASE_URL], ['WORKER_DATABASE_URL', config.WORKER_DATABASE_URL]] as const) {
      if (url !== undefined && URL.canParse(url) && new URL(url).port === '6543') {
        throw new Error(`${name} points at port 6543, Supabase's transaction-mode pooler: LUDY_SHARED_DATABASE=true needs a direct or session-mode connection (port 5432), so that temporary objects are cleared after each checkout`);
      }
    }
  }
  if (config.LUDY_SHARED_DATABASE === 'true' && config.DB_RESET_ON_RELEASE === 'false') {
    throw new Error('LUDY_SHARED_DATABASE=true needs DB_RESET_ON_RELEASE=true: temporary objects are cleared after each checkout, which a transaction-mode pooler cannot do; use a direct or session-mode connection');
  }
  if (config.OAUTH_SERVER === 'on') {
    if (config.OAUTH_JWKS === undefined) throw new Error('OAUTH_SERVER=on needs OAUTH_JWKS, the private JSON Web Key Set (ES256) the access tokens are signed with');
    let keys: unknown;
    try {
      keys = (JSON.parse(config.OAUTH_JWKS) as { keys?: unknown }).keys;
    } catch {
      throw new Error('OAUTH_JWKS is not valid JSON');
    }
    const usable = Array.isArray(keys) && keys.length > 0 && keys.every((k) => {
      const key = k as { kty?: unknown; crv?: unknown; kid?: unknown; d?: unknown } | null;
      return key !== null && typeof key === 'object' && key.kty === 'EC' && key.crv === 'P-256' && typeof key.kid === 'string' && key.kid.length > 0 && typeof key.d === 'string';
    });
    if (!usable) throw new Error('OAUTH_JWKS must be a JSON Web Key Set of ES256 private keys (kty EC, crv P-256, with kid and d)');
    const cookieKeys = (config.OAUTH_COOKIE_KEYS ?? '').split(',').map((k) => k.trim()).filter((k) => k.length > 0);
    if (cookieKeys.length === 0 || cookieKeys.some((k) => k.length < 32)) throw new Error('OAUTH_SERVER=on needs OAUTH_COOKIE_KEYS: one or more secrets of at least 32 characters, comma separated');
    if (!URL.canParse(config.PUBLIC_URL)) throw new Error('OAUTH_SERVER=on needs a valid http(s) PUBLIC_URL');
    const oauthPublicUrl = new URL(config.PUBLIC_URL);
    if (oauthPublicUrl.protocol !== 'https:' && oauthPublicUrl.protocol !== 'http:') {
      throw new Error('OAUTH_SERVER=on needs a valid http(s) PUBLIC_URL');
    }
    if (oauthPublicUrl.username !== '' || oauthPublicUrl.password !== '') {
      throw new Error('OAUTH_SERVER=on does not allow user information in PUBLIC_URL');
    }
    if (!isLocalUrl(config.PUBLIC_URL) && oauthPublicUrl.protocol !== 'https:') {
      throw new Error('OAUTH_SERVER=on needs an https PUBLIC_URL on a public deployment');
    }
    if (config.APP_URL !== undefined) {
      const oauthAppUrl = new URL(config.APP_URL);
      if (oauthAppUrl.origin !== oauthPublicUrl.origin && (oauthPublicUrl.protocol !== 'https:' || oauthAppUrl.protocol !== 'https:')) {
        throw new Error("OAUTH_SERVER=on with APP_URL on another origin than PUBLIC_URL requires both PUBLIC_URL and APP_URL to use https (otherwise APP_URL must be PUBLIC_URL's own origin)");
      }
    }
    for (const aliasOrigin of config.APP_URL_ALIASES) {
      if (aliasOrigin !== oauthPublicUrl.origin && (oauthPublicUrl.protocol !== 'https:' || !aliasOrigin.startsWith('https://'))) {
        throw new Error("OAUTH_SERVER=on with APP_URL_ALIASES on another origin than PUBLIC_URL requires both PUBLIC_URL and every APP_URL_ALIASES entry to use https");
      }
    }
  }
  if (config.MCP_ALLOWED_ORIGINS !== undefined) {
    for (const origin of config.MCP_ALLOWED_ORIGINS.split(',').map((o) => o.trim())) {
      if (!URL.canParse(origin) || new URL(origin).origin !== origin) throw new Error('MCP_ALLOWED_ORIGINS lists origins only (scheme, host, optional port), comma separated');
    }
  }
  // Wave J4 (#13111): the offline rep mailbox sandbox lets a member log synthetic emails and mark them sent
  // without contacting Gmail or Microsoft 365, so refuse CRM_MAILBOX_SANDBOX=true on any non-local deployment URL.
  if (
    config.CRM_MAILBOX_SANDBOX === 'true' &&
    (!isLocalUrl(config.PUBLIC_URL) || (config.APP_URL !== undefined && !isLocalUrl(config.APP_URL)))
  ) {
    throw new Error(
      'CRM_MAILBOX_SANDBOX=true simulates mailbox sync and outbound replies without a provider; it is for local development only: set CRM_MAILBOX_SANDBOX=false',
    );
  }
  if (!isLocalUrl(config.PUBLIC_URL)) {
    // A hosted login on this machine would send every visitor to their own localhost.
    for (const [name, value] of [['AUTH_HOSTED_LOGIN_URL', config.AUTH_HOSTED_LOGIN_URL], ['AUTH_HOSTED_LOGIN_TOKEN_URL', config.AUTH_HOSTED_LOGIN_TOKEN_URL]] as const) {
      if (value !== undefined && isLocalUrl(value)) throw new Error(`${name} is a localhost address on a public PUBLIC_URL; use the provider's https address`);
    }
    // The same for the OAuth sign-in: its authorize and token endpoints are under PUBLIC_AUTH_URL (issue #4704).
    if (config.AUTH_SIGN_IN === 'oauth' && config.PUBLIC_AUTH_URL !== undefined && isLocalUrl(config.PUBLIC_AUTH_URL)) {
      throw new Error('AUTH_SIGN_IN=oauth: PUBLIC_AUTH_URL is a localhost address on a public PUBLIC_URL; use the identity provider\'s https address');
    }
    if (config.AUTH_SIGN_IN === 'oauth' && config.AUTH_POST_LOGOUT_URL !== undefined && isLocalUrl(config.AUTH_POST_LOGOUT_URL)) {
      throw new Error('AUTH_SIGN_IN=oauth: AUTH_POST_LOGOUT_URL is a localhost address on a public PUBLIC_URL; use an https address');
    }
    if (config.externalAgentGateway && isLocalUrl(config.externalAgentGateway.gatewayUrl)) {
      throw new Error('AGENT_GATEWAY_URL is a localhost address on a public PUBLIC_URL; use the gateway\'s https address');
    }
    if (config.CHANNEL_OAUTH_HUB_URL !== undefined) {
      if (new URL(config.CHANNEL_OAUTH_HUB_URL).protocol !== 'https:' || isLocalUrl(config.CHANNEL_OAUTH_HUB_URL)) {
        throw new Error('CHANNEL_OAUTH_HUB_URL must be an https non-localhost address on a public PUBLIC_URL');
      }
      if (
        config.CHANNEL_OAUTH_HUB_API_KEY !== undefined &&
        (SAMPLE_SECRETS.has(config.CHANNEL_OAUTH_HUB_API_KEY) || /change-?me/i.test(config.CHANNEL_OAUTH_HUB_API_KEY))
      ) {
        throw new Error('CHANNEL_OAUTH_HUB_API_KEY is a sample value; generate a random secret before exposing Ludy');
      }
    }
    const problem = config.LUDY_CONTEXT_TOKEN_KEY === undefined ? null : contextTokenKeyProblem(config.LUDY_CONTEXT_TOKEN_KEY);
    if (problem) throw new Error(problem);
    if (config.AUTH_JWT_SECRET && SAMPLE_SECRETS.has(config.AUTH_JWT_SECRET)) {
      throw new Error('AUTH_JWT_SECRET is a sample value; generate a random secret before exposing Ludy');
    }
    // docker-compose.yml falls back to these passwords when a variable is unset, so a deployment that forgot one would
    // otherwise run its database logins on a value this public repository publishes. Only the setting is named.
    for (const name of ['DATABASE_URL', 'WORKER_DATABASE_URL', 'ADMIN_DATABASE_URL', 'DATABASE_LISTEN_URL'] as const) {
      if (hasSampleDbPassword(config[name])) {
        throw new Error(`${name} carries a database password shipped in .env.example or docker-compose.yml; set a random one (openssl rand -base64 24) before exposing Ludy`);
      }
    }
    if ([config.TURNSTILE_SITE_KEY, config.TURNSTILE_SECRET].some((key) => key !== undefined && TURNSTILE_TEST_KEY.test(key))) {
      throw new Error("TURNSTILE_SITE_KEY or TURNSTILE_SECRET is one of Cloudflare's test keys; use the widget's real keys before exposing Ludy");
    }
    if (config.AUTH_AUTOCONFIRM === 'true') {
      throw new Error('AUTH_AUTOCONFIRM=true lets anyone claim any email address; set it to false and configure SMTP');
    }
    // The Tingee UAT host answers with test data, so a public deployment keeps to production.
    if (config.BANK_FEED_TINGEE_UAT === 'true') {
      throw new Error('BANK_FEED_TINGEE_UAT=true reads Tingee\'s test environment; it is for the UAT run only');
    }
    // SePay's sandbox host answers with test data, so a public deployment keeps to production.
    if (config.BANK_FEED_SEPAY_SANDBOX === 'true') {
      throw new Error('BANK_FEED_SEPAY_SANDBOX=true reads SePay\'s test environment; it is for the UAT run only');
    }
    if (config.BANK_FEED_WISE_SANDBOX === 'true') {
      throw new Error('BANK_FEED_WISE_SANDBOX=true reads Wise\'s sandbox environment; it is for local/UAT runs only');
    }
    if (config.BANK_FEED_PLAID_SANDBOX === 'true') {
      throw new Error('BANK_FEED_PLAID_SANDBOX=true reads Plaid\'s sandbox environment; it is for local/UAT runs only');
    }
    // ADR-0039 point 3: the sandbox feed writes made-up bank lines, so it stays on development deployments.
    if (config.BANK_FEED_SANDBOX === 'true') {
      throw new Error('BANK_FEED_SANDBOX=true writes made-up bank lines into the books; it is for local development only');
    }
    // ADR-0040: the sandbox ad platform reports made-up spend, which the Ads screen sets beside the real ledger. docker
    // compose falls back to ADS_SANDBOX=true, so a public deployment that runs the ads module must set it to false.
    if (config.ADS_SANDBOX === 'true' && (config.LUDY_MODULES as readonly string[]).includes('ads')) {
      throw new Error('ADS_SANDBOX=true shows made-up ad spend next to the real books; it is for local development only: set ADS_SANDBOX=false');
    }
    // ADR-0045 point 7 (#2519): the offline marketplace provider serves made-up orders, which a member could confirm into the stock book; it stays on development deployments. docker
    // compose falls back to MARKETPLACE_PROVIDERS=sandbox, so a public deployment that runs the finance module must set it to an empty list.
    if (config.MARKETPLACE_PROVIDERS.split(',').some((id) => id.trim() === 'sandbox') && (config.LUDY_MODULES as readonly string[]).includes('finance')) {
      throw new Error('MARKETPLACE_PROVIDERS=sandbox offers made-up marketplace orders to the stock book; it is for local development only: set MARKETPLACE_PROVIDERS to an empty list');
    }
    if (config.MARKETPLACE_STOCK_WRITEBACK_PROVIDERS.split(',').some((id) => id.trim() === 'sandbox') && (config.LUDY_MODULES as readonly string[]).includes('finance')) {
      throw new Error('MARKETPLACE_STOCK_WRITEBACK_PROVIDERS=sandbox is an offline mock stock writer for local development only: set MARKETPLACE_STOCK_WRITEBACK_PROVIDERS to an empty list');
    }
    // ADR-0044 point 8 (#2502): the offline provider "issues" invoices that the intake reads into sales of the books, so it stays on development deployments. docker compose
    // falls back to EINVOICE_SANDBOX=true, so a public deployment that runs the finance module must set it to false.
    if (config.EINVOICE_SANDBOX === 'true' && (config.LUDY_MODULES as readonly string[]).includes('finance')) {
      throw new Error('EINVOICE_SANDBOX=true issues made-up sales invoices into the books; it is for local development only: set EINVOICE_SANDBOX=false');
    }
    // ADR-0043 (#2296, W2-3): creating the objects of a campaign at Meta is for the owner's own live check, not for a deployment others reach, until the activation,
    // the pause on switch-off (W2-4) and the live-check runbook (W2-5) are built. Turning it on in production is a step the owner approves.
    if (config.ADS_LIVE_LAUNCH === 'true') {
      throw new Error('ADS_LIVE_LAUNCH=true lets the worker create campaign objects at Meta and switch them on, which spends real money; it is for the owner\'s own live check only and a public deployment refuses it until the live-check runbook is done and the owner has approved the production step list: set ADS_LIVE_LAUNCH=false');
    }
    // ADR-0043 point 4 (#2366): with the read ads app or the Pages app as the write app, once the owner connects to run ads, that person's
    // reading tokens can change campaigns too, in every org of the deployment while the switch-off closes them one org at a time. A
    // deployment others reach runs ads with a Meta app of its own.
    const readOrSocialMetaSecrets = new Set(
      [
        config.CHANNEL_META_ADS_APP_SECRET,
        config.CHANNEL_META_APP_SECRET,
        config.CHANNEL_INSTAGRAM_APP_SECRET,
        config.CHANNEL_META_ADS_APP_SECRET_PREVIOUS,
        config.CHANNEL_META_APP_SECRET_PREVIOUS,
        config.CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS,
      ].filter((secret): secret is string => secret !== undefined),
    );
    if (
      config.CHANNEL_META_ADS_WRITE_APP_ID &&
      ([config.CHANNEL_META_ADS_APP_ID, config.CHANNEL_META_APP_ID, config.CHANNEL_INSTAGRAM_APP_ID].includes(config.CHANNEL_META_ADS_WRITE_APP_ID) ||
        (config.CHANNEL_META_ADS_WRITE_APP_SECRET !== undefined && readOrSocialMetaSecrets.has(config.CHANNEL_META_ADS_WRITE_APP_SECRET)) ||
        (config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS !== undefined &&
          readOrSocialMetaSecrets.has(config.CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS)))
    ) {
      throw new Error('CHANNEL_META_ADS_WRITE_APP_ID is the read ads app or the Pages app: a public deployment runs ads with a Meta app of its own, so no reading token can hold the permission to change campaigns');
    }
    if (
      config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID &&
      ([config.CHANNEL_GOOGLE_ADS_CLIENT_ID, config.CHANNEL_GOOGLE_CLIENT_ID, config.CALENDAR_GOOGLE_CLIENT_ID].includes(config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID) ||
        (config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET !== undefined && config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_SECRET === config.CHANNEL_GOOGLE_ADS_CLIENT_SECRET))
    ) {
      throw new Error('CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID is shared with another Google OAuth client: a public deployment runs Google Ads writes with an OAuth client of its own');
    }
    if (
      config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID &&
      ([config.CHANNEL_TIKTOK_ADS_APP_ID, config.CHANNEL_TIKTOK_CLIENT_KEY].includes(config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID) ||
        (config.CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET !== undefined && config.CHANNEL_TIKTOK_ADS_WRITE_APP_SECRET === config.CHANNEL_TIKTOK_ADS_APP_SECRET))
    ) {
      throw new Error('CHANNEL_TIKTOK_ADS_WRITE_APP_ID is the read TikTok Ads app: a public deployment runs ads with a TikTok for Business app of its own, so no reading token can hold write permissions');
    }
    const readOrSocialXSecrets = new Set(
      [config.CHANNEL_X_ADS_CLIENT_SECRET, config.CHANNEL_X_CLIENT_SECRET].filter((secret): secret is string => secret !== undefined),
    );
    if (
      config.CHANNEL_X_ADS_WRITE_CLIENT_ID &&
      ([config.CHANNEL_X_ADS_CLIENT_ID, config.CHANNEL_X_CLIENT_ID].includes(config.CHANNEL_X_ADS_WRITE_CLIENT_ID) ||
        (config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET !== undefined && readOrSocialXSecrets.has(config.CHANNEL_X_ADS_WRITE_CLIENT_SECRET)))
    ) {
      throw new Error(
        'CHANNEL_X_ADS_WRITE_CLIENT_ID is the read X Ads app or the Social X app: a public deployment runs ads with an X developer app of its own so write credentials stay isolated',
      );
    }
    if (config.AUTH_SESSION_CHECK === 'off') {
      throw new Error('AUTH_SESSION_CHECK=off keeps signed-out sessions working; use db (bundled Supabase Auth) or jwt');
    }
    if (config.AUTH_SESSION_CHECK === 'jwt' && !liveAuthUrl(config)) {
      throw new Error('AUTH_SESSION_CHECK=jwt confirms R3 actions with Supabase Auth; set PUBLIC_AUTH_URL (or AUTH_UPSTREAM_URL)');
    }
    if (config.AUTH_STEP_UP === 'off') {
      throw new Error('AUTH_STEP_UP=off lets a stolen session approve and change roles without MFA; set it to required');
    }
    // A provider sends the authorization code to APP_URL (else PUBLIC_URL)/channels/oauth/<provider>/callback (#375, and /channels/oauth/github_app/callback for GitHub App setup/OAuth #5158), a
    // page of the web app.
    const oauthApps = [config.CHANNEL_META_APP_ID, config.CHANNEL_INSTAGRAM_APP_ID, config.CHANNEL_META_ADS_APP_ID, config.CHANNEL_META_ADS_WRITE_APP_ID, config.CHANNEL_GOOGLE_ADS_CLIENT_ID, config.CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID, config.CHANNEL_LINKEDIN_ADS_CLIENT_ID, config.CHANNEL_TIKTOK_ADS_APP_ID, config.CHANNEL_TIKTOK_ADS_WRITE_APP_ID, config.CHANNEL_X_ADS_CLIENT_ID, config.CHANNEL_X_ADS_WRITE_CLIENT_ID, config.CHANNEL_OAUTH_HUB_URL, config.CHANNEL_ZALO_APP_ID, config.CHANNEL_THREADS_APP_ID, config.CHANNEL_LINKEDIN_CLIENT_ID, config.CHANNEL_LINKEDIN_PAGE_CLIENT_ID, config.CHANNEL_GOOGLE_CLIENT_ID, config.CHANNEL_TIKTOK_CLIENT_KEY, config.CHANNEL_X_CLIENT_ID, config.CHANNEL_PINTEREST_APP_ID, config.CALENDAR_GOOGLE_CLIENT_ID, config.CALENDAR_MICROSOFT_CLIENT_ID, config.MAIL_GMAIL_CLIENT_ID, config.MAIL_OUTLOOK_CLIENT_ID, config.CRM_GMAIL_CLIENT_ID, config.CRM_OUTLOOK_CLIENT_ID, config.GITHUB_APP_CLIENT_ID];
    if (oauthApps.some(Boolean) && !appUrl(config).startsWith('https://')) {
      throw new Error('channel OAuth sends authorization codes back to the web app (APP_URL, else PUBLIC_URL); on a public deployment it must be https when a CHANNEL_*, CALENDAR_*, MAIL_*, CRM_*, or GITHUB_APP_CLIENT_ID app is set');
    }
    if (config.APP_URL !== undefined && !config.APP_URL.startsWith('https://')) {
      throw new Error('APP_URL is where people open the app and every link in mail points at it; a public APP_URL must be https');
    }
    if (config.APP_URL_ALIASES.some((origin) => !origin.startsWith('https://'))) {
      throw new Error('APP_URL_ALIASES lists an http origin on a public deployment; list https origins only');
    }
    if (config.PUBLIC_URL_ALIASES.some((origin) => !origin.startsWith('https://'))) {
      throw new Error('PUBLIC_URL_ALIASES lists an http origin on a public deployment; list https origins only');
    }
    if (config.USER_CONTENT_URL !== undefined && !config.USER_CONTENT_URL.startsWith('https://')) {
      throw new Error('USER_CONTENT_URL serves sandboxed user-content previews on a public deployment; it must be https');
    }
    // A browser origin on plain http (a laptop's dev server) is no caller of a public API.
    if (config.CORS_ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
      throw new Error('CORS_ALLOWED_ORIGINS lists an http origin on a public deployment; list https origins only');
    }
    // Browsers send files to, and fetch them from, this endpoint, and it is allowed in the app's CSP connect-src.
    const browserEndpoint = config.S3_PUBLIC_ENDPOINT ?? config.S3_ENDPOINT;
    if (presigned && browserEndpoint && new URL(browserEndpoint).protocol !== 'https:') {
      throw new Error(
        `presigned transfers would send files over plain http to ${new URL(browserEndpoint).origin}; set S3_PUBLIC_ENDPOINT to the https URL ` +
          'browsers reach the bucket at, or S3_PRESIGNED_URLS=false',
      );
    }
    const budget = config.AUTH_RATE_LIMIT_EMAIL_SENT;
    if (config.AUTH_UPSTREAM_URL && budget !== undefined && config.AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR * EMAIL_BUDGET_MIN_CLIENTS > budget) {
      throw new Error(
        `AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR=${config.AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR} lets ${Math.ceil(budget / config.AUTH_EMAIL_CLIENT_LIMIT_PER_HOUR)} ` +
          `client addresses use up the email budget (AUTH_RATE_LIMIT_EMAIL_SENT=${budget}); keep it at most ` +
          `${Math.floor(budget / EMAIL_BUDGET_MIN_CLIENTS)}, or raise the budget`,
      );
    }
  }
  // Hosted Supabase refuses requests without the project's publishable key, which would turn every R3 into a 401.
  const live = config.AUTH_SESSION_CHECK === 'jwt' ? liveAuthUrl(config) : null;
  if (live && !config.PUBLIC_AUTH_ANON_KEY && isHostedSupabase(live)) {
    throw new Error('hosted Supabase Auth needs PUBLIC_AUTH_ANON_KEY (the publishable key) for the R3 live check');
  }
  validateBillingConfig(config, env);
  return config;
}

const BILLING_KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function validateBillingEndpointUrl(
  name: 'BILLING_ENTITLEMENTS_URL' | 'BILLING_USAGE_REPORT_URL',
  raw: string,
  config: Pick<Config, 'PUBLIC_URL'>,
  env: NodeJS.ProcessEnv,
): void {
  if (!URL.canParse(raw)) {
    throw new Error(`${name} is not a valid URL`);
  }
  const url = new URL(raw);
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${name} must not include userinfo credentials`);
  }
  if (url.search !== '' || raw.includes('?')) {
    throw new Error(`${name} must not include a query string`);
  }
  if (url.hash !== '' || raw.includes('#')) {
    throw new Error(`${name} must not include a URL fragment`);
  }
  const allowLoopbackHttp = env.NODE_ENV === 'test' && isLocalUrl(raw);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowLoopbackHttp)) {
    throw new Error(`${name} must use https (http is allowed only on loopback when NODE_ENV=test)`);
  }
  if (!isLocalUrl(config.PUBLIC_URL) && isLocalUrl(raw)) {
    throw new Error(`${name} must not be a localhost address on a public PUBLIC_URL`);
  }
}

function validateBillingConfig(config: Config, env: NodeJS.ProcessEnv): void {
  const hasUrl = config.BILLING_ENTITLEMENTS_URL !== undefined;
  const hasPrevKeyId = config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID !== undefined;
  const hasPrevSecret = config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET !== undefined;

  if (!hasUrl) {
    if (
      config.BILLING_ENTITLEMENTS_KEY_ID !== undefined ||
      config.BILLING_ENTITLEMENTS_SECRET !== undefined ||
      hasPrevKeyId ||
      hasPrevSecret ||
      config.BILLING_AI_CURRENCY !== undefined ||
      config.BILLING_USAGE_REPORT_URL !== undefined
    ) {
      throw new Error('BILLING_* settings require BILLING_ENTITLEMENTS_URL');
    }
    return;
  }

  validateBillingEndpointUrl('BILLING_ENTITLEMENTS_URL', config.BILLING_ENTITLEMENTS_URL as string, config, env);

  if (config.BILLING_ENTITLEMENTS_KEY_ID === undefined) {
    throw new Error('BILLING_ENTITLEMENTS_URL requires BILLING_ENTITLEMENTS_KEY_ID');
  }
  if (!BILLING_KEY_ID_RE.test(config.BILLING_ENTITLEMENTS_KEY_ID)) {
    throw new Error('BILLING_ENTITLEMENTS_KEY_ID must be 1 to 64 characters of letters, digits, ., _, or -');
  }
  if (config.BILLING_ENTITLEMENTS_SECRET === undefined) {
    throw new Error('BILLING_ENTITLEMENTS_URL requires BILLING_ENTITLEMENTS_SECRET');
  }
  if (config.BILLING_ENTITLEMENTS_SECRET.length < 32) {
    throw new Error('BILLING_ENTITLEMENTS_SECRET must be at least 32 characters');
  }
  if (/change-?me/i.test(config.BILLING_ENTITLEMENTS_SECRET)) {
    throw new Error('BILLING_ENTITLEMENTS_SECRET still has a sample value');
  }
  if (config.BILLING_AI_CURRENCY === undefined) {
    throw new Error('BILLING_ENTITLEMENTS_URL requires BILLING_AI_CURRENCY (VND or USD)');
  }

  if (hasPrevKeyId !== hasPrevSecret) {
    throw new Error('set both BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID and BILLING_ENTITLEMENTS_PREVIOUS_SECRET, or neither');
  }
  if (hasPrevKeyId && hasPrevSecret) {
    const prevKeyId = config.BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID as string;
    const prevSecret = config.BILLING_ENTITLEMENTS_PREVIOUS_SECRET as string;
    if (!BILLING_KEY_ID_RE.test(prevKeyId)) {
      throw new Error('BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID must be 1 to 64 characters of letters, digits, ., _, or -');
    }
    if (prevKeyId === config.BILLING_ENTITLEMENTS_KEY_ID) {
      throw new Error('BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID must differ from BILLING_ENTITLEMENTS_KEY_ID');
    }
    if (prevSecret.length < 32) {
      throw new Error('BILLING_ENTITLEMENTS_PREVIOUS_SECRET must be at least 32 characters');
    }
    if (/change-?me/i.test(prevSecret)) {
      throw new Error('BILLING_ENTITLEMENTS_PREVIOUS_SECRET still has a sample value');
    }
    if (prevSecret === config.BILLING_ENTITLEMENTS_SECRET) {
      throw new Error('BILLING_ENTITLEMENTS_PREVIOUS_SECRET must differ from BILLING_ENTITLEMENTS_SECRET');
    }
  }

  if (config.BILLING_USAGE_REPORT_URL !== undefined) {
    validateBillingEndpointUrl('BILLING_USAGE_REPORT_URL', config.BILLING_USAGE_REPORT_URL, config, env);
  }
}

// The domains CHANNEL_ZALO_MEDIA_HOSTS names, in lower case; none when it is unset.
export function zaloMediaHostsOf(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
}

// The extract jobs this worker runs at once: EXTRACT_WORKER_CONCURRENCY, else 4 or the sandbox's slots if fewer (#2119).
export function extractConcurrency(config: Pick<Config, 'EXTRACT_WORKER_CONCURRENCY' | 'EXTRACT_CONCURRENCY'>): number {
  return config.EXTRACT_WORKER_CONCURRENCY ?? Math.min(DEFAULT_EXTRACT_WORKER_CONCURRENCY, config.EXTRACT_CONCURRENCY);
}

// How many client addresses it must take, at least, to use up Supabase Auth's deployment-wide email budget.
export const EMAIL_BUDGET_MIN_CLIENTS = 10;

// Values shipped in docker-compose.yml and .env.example. Fine on localhost, never on a public URL.
const SAMPLE_SECRETS = new Set(['local-only-jwt-secret-change-me-0123456789', 'change-me-to-a-long-random-string-0123456789']);
// Database passwords shipped in docker-compose.yml (the fallbacks) and .env.example. The rule is checked on a public
// PUBLIC_URL when the kernel loads its settings; pilot-check keeps its own list in step (KNOWN_DEFAULTS).
export const SAMPLE_DB_PASSWORDS: ReadonlySet<string> = new Set([
  'local-postgres-password',
  'local-app-password',
  'local-worker-password',
  'local-prober-password',
  'local-reporter-password',
  'local-auth-password',
  'change-me-postgres',
  'change-me-app',
  'change-me-worker',
  'change-me-prober',
  'change-me-reporter',
  'change-me-auth',
]);

// Whether a database URL carries one of those passwords, or any `change-me` placeholder (broader than the shipped
// values on purpose: it is a sample whatever its tail). The password may sit in the userinfo or in a `?password=` query
// parameter, which node-postgres reads too. A value that is not a URL has no password to read here (the connection
// itself fails later). The prober's and the reporter's URLs are read by their own roles; pilot-check fails their
// sample *_PASSWORD settings.
export function hasSampleDbPassword(url: string | undefined): boolean {
  if (url === undefined || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return [parsed.password, parsed.searchParams.get('password') ?? ''].some((raw) => {
    let password = raw;
    try {
      password = decodeURIComponent(raw);
    } catch {
      // Keep the raw spelling.
    }
    return SAMPLE_DB_PASSWORDS.has(password) || /change-?me/i.test(password);
  });
}

// The context token key the test suites use (vitest.config.ts, vitest.invariant.config.ts): public, so never a
// deployment's.
const SAMPLE_CONTEXT_TOKEN_KEYS = [Buffer.from('test-only-context-token-key-0123456789')];

// Why a context token key may not serve a public URL (#1822), or null: the test suites' key, compared as bytes so its
// unpadded or base64url spelling is the same key, or a passphrase (a key that decodes to printable text; one in about
// 10^14 random keys does). For the setting and for the key file alike (context-token-key.ts).
export function contextTokenKeyProblem(key: string): string | null {
  const bytes = Buffer.from(key.trim(), 'base64');
  if (SAMPLE_CONTEXT_TOKEN_KEYS.some((sample) => sample.equals(bytes))) {
    return 'LUDY_CONTEXT_TOKEN_KEY is the test suite key; generate a random key before exposing Ludy';
  }
  if (bytes.every((byte) => byte >= 0x20 && byte <= 0x7e)) {
    return 'LUDY_CONTEXT_TOKEN_KEY decodes to printable text; generate random bytes (openssl rand -base64 32) before exposing Ludy';
  }
  return null;
}

// Cloudflare's published Turnstile test site keys and secrets (1x00000000000000000000AA, 1x0000000000000000000000000000000AA
// and their 2x and 3x siblings): siteverify passes any token for the always-pass pair, so they are refused on a public URL.
const TURNSTILE_TEST_KEY = /^[123]x0+[A-F]{2}$/;

// Cloudflare R2's S3 API: https://<account>.r2.cloudflarestorage.com (and jurisdiction hosts such as <account>.eu.).
export function isR2Endpoint(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname.replace(/\.$/, '').endsWith('.r2.cloudflarestorage.com');
  } catch {
    return false;
  }
}

export function isHostedSupabase(url: string): boolean {
  try {
    // The DNS root's trailing dot names the same host.
    return new URL(url).hostname.replace(/\.$/, '').endsWith('.supabase.co');
  } catch {
    return false;
  }
}

// The api, worker and all roles refuse to start on a public PUBLIC_URL without an export key (issue #212): an org
// export is the whole org in one place and is sealed at rest. Checked when a role starts (createKernel), not in loadConfig, so
// tools and tests that load a public configuration without serving exports keep working.
export function assertExportKey(config: Pick<Config, 'PUBLIC_URL' | 'EXPORT_ENCRYPTION_KEY'>): void {
  if (!isLocalUrl(config.PUBLIC_URL) && !config.EXPORT_ENCRYPTION_KEY) {
    throw new Error('set EXPORT_ENCRYPTION_KEY (32 random bytes, openssl rand -base64 32): org exports hold the whole org and are sealed at rest');
  }
}

// The all role refuses to start on a public PUBLIC_URL unless LUDY_ALLOW_ALL_IN_ONE=true (#2118): the API would run on
// the worker's database login, which enters the system context of every org, and on every secret. A missing
// compose.pilot.yml, or a stray profile, would otherwise do that silently. Run api and worker as two processes
// (docs/runbooks/deploy.md, "The pilot layout"). Checked when a role starts, like the export key above.
//
// The api role holds no worker login at all on a public PUBLIC_URL (#2133): it refuses to start when WORKER_DATABASE_URL is
// set. The pilot layout keeps it out with `!reset` under `extends`, which needs compose 2.24 or newer, and a host file or
// an `env_file` can put it back; the API is the process the internet reaches, and the worker's login enters the system
// context of every org, so the kernel checks it itself and does not rely on how the container was composed.
//
// The same goes for the other logins that are not the API's (#2162): ADMIN_DATABASE_URL, the postgres login that only migrate and the operator's tools
// hold (whether in ADMIN_DATABASE_URL, DATABASE_URL or DATABASE_LISTEN_URL), and the worker login in DATABASE_URL or DATABASE_LISTEN_URL.
// A LISTEN url on the app login is the API's own (its SSE stream reads it), so only the worker and postgres logins in it are refused;
// candidate logins are extracted matching pg-connection-string's URL normalization and ?user= precedence, userless URLs check
// pg's PGUSER || USER fallback (#5535), unparseable URLs fail closed, and no message carries a value.
const WORKER_DB_LOGINS = new Set(['ludy_worker', 'crove_worker']);

export function assertSplitRoles(
  config: Pick<Config, 'PUBLIC_URL' | 'LUDY_ALLOW_ALL_IN_ONE' | 'DATABASE_URL' | 'WORKER_DATABASE_URL' | 'ADMIN_DATABASE_URL' | 'DATABASE_LISTEN_URL'>,
  role: 'api' | 'worker' | 'all',
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (role === 'all' && !isLocalUrl(config.PUBLIC_URL) && config.LUDY_ALLOW_ALL_IN_ONE !== 'true') {
    throw new Error(
      'the all role runs the API on the worker database login and every secret; on a public PUBLIC_URL run api and worker as separate processes ' +
        '(docs/runbooks/deploy.md, "The pilot layout"), or set LUDY_ALLOW_ALL_IN_ONE=true to accept that',
    );
  }
  if (role === 'api' && !isLocalUrl(config.PUBLIC_URL)) {
    if (config.WORKER_DATABASE_URL !== undefined) {
      throw new Error(
        'the api role must not hold WORKER_DATABASE_URL on a public PUBLIC_URL: that login enters the system context of every org, and only the worker needs it; ' +
          'remove it from the api container (docs/runbooks/deploy.md, "The pilot layout")',
      );
    }
    if (config.ADMIN_DATABASE_URL !== undefined) {
      throw new Error(
        'the api role must not hold ADMIN_DATABASE_URL on a public PUBLIC_URL: that is the postgres login, and only migrate and the operator\'s tools need it; ' +
          'remove it from the api container (docs/runbooks/deploy.md, "The pilot layout")',
      );
    }
    assertApiDatabaseSetting('DATABASE_URL', config.DATABASE_URL, env);
    if (config.DATABASE_LISTEN_URL !== undefined) {
      assertApiDatabaseSetting('DATABASE_LISTEN_URL', config.DATABASE_LISTEN_URL, env);
    }
  }
}

function assertApiDatabaseSetting(setting: 'DATABASE_URL' | 'DATABASE_LISTEN_URL', url: string, env: NodeJS.ProcessEnv): void {
  const info = databaseLoginInfo(url);
  if (info === null) {
    throw new Error(
      `the api role requires a valid ${setting} on a public PUBLIC_URL (docs/runbooks/deploy.md, "The pilot layout")`,
    );
  }
  const logins = [...info.logins];
  const fallback = info.usesEnvUser ? fallbackDatabaseLogin(env) : null;
  if (fallback !== null) logins.push(fallback);
  const target = (role: 'postgres' | 'worker') =>
    setting === 'DATABASE_URL' ? `the ${role} login in ${setting}` : `a ${setting} on the ${role} login`;
  if (logins.includes('postgres')) {
    throw new Error(
      `the api role must not hold ${target('postgres')} on a public PUBLIC_URL: only migrate and the operator's tools need it; ` +
        'point it at the app login (docs/runbooks/deploy.md, "The pilot layout")',
    );
  }
  if (logins.some((login) => WORKER_DB_LOGINS.has(login))) {
    throw new Error(
      `the api role must not hold ${target('worker')} on a public PUBLIC_URL: that login enters the system context of every org; ` +
        'point it at the app login (docs/runbooks/deploy.md, "The pilot layout")',
    );
  }
}

// Matches pg's ConnectionParameters user fallback: PGUSER when non-empty, else defaults.user (USERNAME on win32, USER elsewhere).
function fallbackDatabaseLogin(env: NodeJS.ProcessEnv): string | null {
  const defaultUser = process.platform === 'win32' ? env.USERNAME : env.USER;
  const login = env.PGUSER || defaultUser;
  return login ? login.toLowerCase() : null;
}

// Extracts candidate logins matching pg-connection-string's normalization (encodeURI fixup, relative base URL,
// @___DUMMY___/ Unix-socket fallback, and all ?user= parameters without double-decoding) and whether pg falls back
// to PGUSER/USER when both userinfo and the effective ?user= parameter are empty, or null when it does not parse.
function databaseLoginInfo(url: string): { logins: string[]; usesEnvUser: boolean } | null {
  if (url.startsWith('/')) return { logins: [], usesEnvUser: true };
  let parsed: URL;
  try {
    let normalized = url;
    if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(normalized)) {
      normalized = encodeURI(normalized).replace(/%25(\d\d)/g, '%$1');
    }
    try {
      parsed = new URL(normalized, 'postgres://base');
    } catch {
      parsed = new URL(normalized.replace('@/', '@___DUMMY___/'), 'postgres://base');
    }
  } catch {
    return null;
  }
  const logins: string[] = [];
  if (parsed.username !== '') {
    let user = parsed.username;
    try {
      user = decodeURIComponent(user);
    } catch {
      // Keep the raw spelling when percent-decoding fails.
    }
    logins.push(user.toLowerCase());
  }
  const userParams = parsed.searchParams.getAll('user');
  for (const param of userParams) {
    if (param !== '') logins.push(param.toLowerCase());
  }
  const lastUserParam = userParams.at(-1) ?? '';
  return { logins, usesEnvUser: parsed.username === '' && lastUserParam === '' };
}

export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch {
    return false;
  }
}

function parseOriginAliases(value: string | undefined, envName: 'APP_URL_ALIASES' | 'PUBLIC_URL_ALIASES'): readonly string[] {
  if (value === undefined) return [];
  const origins: string[] = [];
  for (const raw of value.split(',')) {
    const entry = raw.trim();
    if (entry === '') continue;
    if (entry.includes('*')) throw new Error(`${envName} lists exact origins; a wildcard is not accepted`);
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`${envName} entry "${entry}" is not an origin such as https://app.example.com`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`${envName} entry "${entry}" must use http or https`);
    }
    if (url.origin !== entry || url.username !== '' || url.password !== '') {
      throw new Error(`${envName} entry "${entry}" must be an origin only (scheme, host, optional port; no path, query, fragment, user information or trailing slash)`);
    }
    if (!origins.includes(entry)) origins.push(entry);
  }
  if (origins.length > CORS_MAX_ORIGINS) throw new Error(`${envName} lists at most ${CORS_MAX_ORIGINS} origins`);
  return origins;
}

// APP_URL_ALIASES: comma-separated strict origin-only http(s) URLs (#11158).
// Wildcards, paths, queries, fragments, userinfo, trailing slashes or non-http(s) schemes fail boot.
export function parseAppUrlAliases(value: string | undefined): readonly string[] {
  return parseOriginAliases(value, 'APP_URL_ALIASES');
}

// PUBLIC_URL_ALIASES: comma-separated strict origin-only http(s) URLs (#11196).
// Wildcards, paths, queries, fragments, userinfo, trailing slashes or non-http(s) schemes fail boot.
export function parsePublicUrlAliases(value: string | undefined): readonly string[] {
  return parseOriginAliases(value, 'PUBLIC_URL_ALIASES');
}

// PUBLIC_SUBDOMAIN_BASE: optional strict DNS suffix for unified public org subdomains (#13922).
// Rejects schemes, leading/trailing dots, wildcards, ports, paths, queries, fragments, and whitespace.
export function parsePublicSubdomainBase(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const normalized = normalizePublicSubdomainBase(trimmed);
  if (normalized === null) {
    throw new Error(`PUBLIC_SUBDOMAIN_BASE entry "${trimmed}" must be a DNS suffix such as ludy.vn (no scheme, dot prefix/suffix, path, port, or wildcard)`);
  }
  return normalized;
}

// PUBLIC_SUBDOMAIN_ALIASES: optional comma-separated strict DNS suffixes (#13922).
export function parsePublicSubdomainAliases(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  const bases: string[] = [];
  for (const raw of value.split(',')) {
    const entry = raw.trim();
    if (entry === '') continue;
    const normalized = normalizePublicSubdomainBase(entry);
    if (normalized === null) {
      throw new Error(`PUBLIC_SUBDOMAIN_ALIASES entry "${entry}" must be a DNS suffix such as ludy.so (no scheme, dot prefix/suffix, path, port, or wildcard)`);
    }
    if (!bases.includes(normalized)) bases.push(normalized);
  }
  if (bases.length > CORS_MAX_ORIGINS) throw new Error(`PUBLIC_SUBDOMAIN_ALIASES lists at most ${CORS_MAX_ORIGINS} suffixes`);
  return bases;
}

// All recognized public org subdomain DNS suffixes: canonical PUBLIC_SUBDOMAIN_BASE first, then PUBLIC_SUBDOMAIN_ALIASES (#13922).
export function publicSubdomainBases(
  config: Pick<Config, 'PUBLIC_SUBDOMAIN_BASE' | 'PUBLIC_SUBDOMAIN_ALIASES'>,
): readonly string[] {
  if (config.PUBLIC_SUBDOMAIN_BASE === undefined) return [];
  const bases: string[] = [config.PUBLIC_SUBDOMAIN_BASE];
  for (const alias of config.PUBLIC_SUBDOMAIN_ALIASES) {
    if (!bases.includes(alias)) bases.push(alias);
  }
  return bases;
}

// All recognized API origins: canonical PUBLIC_URL first, followed by explicitly configured PUBLIC_URL_ALIASES (#11196).
// Never synthesizes API origins from APP_URL_ALIASES so OpenAPI servers never advertise an unprovisioned or third-party host.
export function apiOrigins(
  config: Pick<Config, 'PUBLIC_URL' | 'PUBLIC_URL_ALIASES'>,
): readonly string[] {
  const origins: string[] = [];
  const publicUrl = URL.canParse(config.PUBLIC_URL) ? new URL(config.PUBLIC_URL) : null;
  if (publicUrl !== null) origins.push(publicUrl.origin);
  for (const alias of config.PUBLIC_URL_ALIASES) {
    if (!origins.includes(alias)) origins.push(alias);
  }
  return origins;
}

const HOST_HEADER_FORBIDDEN_RE = /[\s/\\@?#,]|\p{Cc}/u;

function matchAllowedApiHost(rawHost: string | null | undefined, allowedOrigins: readonly string[]): string | null {
  if (!rawHost) return null;
  const trimmed = rawHost.trim();
  if (trimmed === '' || trimmed.length > 255 || HOST_HEADER_FORBIDDEN_RE.test(trimmed)) return null;
  for (const allowedOrigin of allowedOrigins) {
    const expected = new URL(allowedOrigin);
    const candidateRaw = `${expected.protocol}//${trimmed}`;
    if (!URL.canParse(candidateRaw)) continue;
    const candidate = new URL(candidateRaw);
    if (
      candidate.username === '' &&
      candidate.password === '' &&
      candidate.pathname === '/' &&
      candidate.search === '' &&
      candidate.hash === '' &&
      candidate.origin === expected.origin
    ) {
      return expected.origin;
    }
  }
  return null;
}

// Resolves the active API origin strictly against apiOrigins(config) (#11196).
// Never trusts arbitrary Host or X-Forwarded-Host headers; X-Forwarded-Host is consulted only when
// TRUSTED_PROXY_HOPS > 0 and at least TRUSTED_PROXY_HOPS entries exist (matching clientIp() in http.ts),
// and any unlisted, incomplete, malformed, or spoofed host falls back to canonical PUBLIC_URL.
export function resolveAllowedApiOrigin(
  config: Pick<Config, 'PUBLIC_URL' | 'PUBLIC_URL_ALIASES' | 'TRUSTED_PROXY_HOPS'>,
  headers: { host?: string | null | undefined; xForwardedHost?: string | null | undefined },
  precomputedAllowedOrigins?: readonly string[],
): string {
  const allowed = precomputedAllowedOrigins ?? apiOrigins(config);
  const canonical = allowed[0] ?? config.PUBLIC_URL.replace(/\/+$/, '');
  if (allowed.length <= 1) return canonical;

  if (config.TRUSTED_PROXY_HOPS > 0 && headers.xForwardedHost !== undefined && headers.xForwardedHost !== null) {
    const trimmedHeader = headers.xForwardedHost.trim();
    if (trimmedHeader !== '') {
      const entries = trimmedHeader
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== '');
      if (entries.length < config.TRUSTED_PROXY_HOPS) return canonical;
      const trustedEntry = entries[entries.length - config.TRUSTED_PROXY_HOPS];
      return matchAllowedApiHost(trustedEntry, allowed) ?? canonical;
    }
  }

  return matchAllowedApiHost(headers.host, allowed) ?? canonical;
}

// Where people open the web app (#2261): APP_URL in a split deployment, else PUBLIC_URL, which then serves both.
export function appUrl(config: Pick<Config, 'APP_URL' | 'PUBLIC_URL'>): string {
  return config.APP_URL ?? config.PUBLIC_URL;
}

// All recognized frontend origins: primary app origin (APP_URL, else PUBLIC_URL) plus any APP_URL_ALIASES (#11158).
export function appOrigins(config: Pick<Config, 'APP_URL' | 'APP_URL_ALIASES' | 'PUBLIC_URL'>): readonly string[] {
  const origins: string[] = [];
  const primary = appUrl(config);
  if (URL.canParse(primary)) origins.push(new URL(primary).origin);
  for (const alias of config.APP_URL_ALIASES) {
    if (!origins.includes(alias)) origins.push(alias);
  }
  return origins;
}

// True when `origin` is a valid frontend origin for browser session/CSRF/upload checks (#11158).
export function isAllowedAppOrigin(
  origin: string,
  config: Pick<Config, 'APP_URL' | 'APP_URL_ALIASES' | 'PUBLIC_URL' | 'CORS_ALLOWED_ORIGINS'>,
  requestOrigin?: string,
): boolean {
  if (requestOrigin !== undefined && origin === requestOrigin) return true;
  const publicOrigin = URL.canParse(config.PUBLIC_URL) ? new URL(config.PUBLIC_URL).origin : null;
  if (origin === publicOrigin) return true;
  const primaryAppOrigin = config.APP_URL !== undefined && URL.canParse(config.APP_URL) ? new URL(config.APP_URL).origin : null;
  if (origin === primaryAppOrigin) return true;
  if (config.APP_URL_ALIASES.includes(origin)) return true;
  return config.CORS_ALLOWED_ORIGINS.includes(origin);
}

export function publicAuthUrl(config: Config): string {
  return config.PUBLIC_AUTH_URL ?? `${config.PUBLIC_URL.replace(/\/$/, '')}/auth/v1`;
}

// Where the kernel confirms a session live with Supabase Auth (GET /user, ADR-0028 section 5): the bundled Auth
// directly when it is proxied, otherwise the Auth URL the SPA signs in with. null: not configured.
export function liveAuthUrl(config: Config): string | null {
  return config.AUTH_UPSTREAM_URL ?? config.PUBLIC_AUTH_URL ?? null;
}

export interface MailOAuthResolvedConfig {
  gmail?: { clientId: string; clientSecret: string };
  outlook?: { clientId: string; clientSecret: string; tenant: string };
}

// Resolves canonical MAIL_GMAIL_* / MAIL_OUTLOOK_* OAuth settings for Ludy Mail (#13976),
// falling back to CRM_GMAIL_* / CRM_OUTLOOK_* when the corresponding MAIL_* pair is unset.
export function resolveMailOAuthConfig(
  config: Pick<
    Config,
    | 'MAIL_GMAIL_CLIENT_ID'
    | 'MAIL_GMAIL_CLIENT_SECRET'
    | 'MAIL_OUTLOOK_CLIENT_ID'
    | 'MAIL_OUTLOOK_CLIENT_SECRET'
    | 'MAIL_OUTLOOK_TENANT'
    | 'CRM_GMAIL_CLIENT_ID'
    | 'CRM_GMAIL_CLIENT_SECRET'
    | 'CRM_OUTLOOK_CLIENT_ID'
    | 'CRM_OUTLOOK_CLIENT_SECRET'
    | 'CRM_OUTLOOK_TENANT'
  >,
): MailOAuthResolvedConfig {
  const gmail =
    config.MAIL_GMAIL_CLIENT_ID && config.MAIL_GMAIL_CLIENT_SECRET
      ? { clientId: config.MAIL_GMAIL_CLIENT_ID, clientSecret: config.MAIL_GMAIL_CLIENT_SECRET }
      : config.CRM_GMAIL_CLIENT_ID && config.CRM_GMAIL_CLIENT_SECRET
        ? { clientId: config.CRM_GMAIL_CLIENT_ID, clientSecret: config.CRM_GMAIL_CLIENT_SECRET }
        : undefined;
  const outlook =
    config.MAIL_OUTLOOK_CLIENT_ID && config.MAIL_OUTLOOK_CLIENT_SECRET
      ? {
          clientId: config.MAIL_OUTLOOK_CLIENT_ID,
          clientSecret: config.MAIL_OUTLOOK_CLIENT_SECRET,
          tenant: config.MAIL_OUTLOOK_TENANT ?? 'common',
        }
      : config.CRM_OUTLOOK_CLIENT_ID && config.CRM_OUTLOOK_CLIENT_SECRET
        ? {
            clientId: config.CRM_OUTLOOK_CLIENT_ID,
            clientSecret: config.CRM_OUTLOOK_CLIENT_SECRET,
            tenant: config.CRM_OUTLOOK_TENANT ?? 'common',
          }
        : undefined;
  return {
    ...(gmail ? { gmail } : {}),
    ...(outlook ? { outlook } : {}),
  };
}

// The per-org abuse limits (#675) the worker checks, from ORG_LIMIT_*: attachment MB as bytes.
export function usageLimits(config: Config): UsageLimits {
  return {
    inbound_emails: String(config.ORG_LIMIT_INBOUND_EMAILS_PER_DAY),
    attachment_bytes: String(config.ORG_LIMIT_ATTACHMENT_MB_PER_DAY * 1024 * 1024),
    extraction_pages: String(config.ORG_LIMIT_EXTRACTION_PAGES_PER_DAY),
    ai_cost: config.ORG_LIMIT_AI_COST_PER_DAY,
    conversation_emails: String(config.ORG_LIMIT_CONVERSATION_EMAILS_PER_DAY),
  };
}
