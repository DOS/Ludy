# External Email API v1 and Unified Organization API Keys

> Specification for issues [#10368](https://github.com/DOS/Ludy/issues/10368) (Slice 1), [#10369](https://github.com/DOS/Ludy/issues/10369) (Slice 2), [#10370](https://github.com/DOS/Ludy/issues/10370) (Slice 3), and [#10764](https://github.com/DOS/Ludy/issues/10764) (v1.2 discovery endpoints and in-app Playground) (2026-12-19 to 2026-12-20). Extends the Email module plan ([email.md](email.md)) and [ADR-0034](../adr/0034-outbound-email.md) with unified organization API keys (`ludy_kernel.api_key`), an external Email REST API (`/api/v1/email/*`), zero-PII Email MCP read tools, signed outbound delivery webhooks, read-only discovery endpoints, and an in-app API Playground suitable for one-person companies, SMEs, and self-hosted deployments.

## 1. Product decisions (owner decisions 2026-12-19)

1. **Unified org API keys (`ludy_kernel.api_key`):** Platform-level organization API keys live in `ludy_kernel.api_key` with scoped permissions (starting with `email:send`, `email:read`, `email:contacts`). Existing eSign keys (`ludy_sign.api_key` and `/api/v1/sign/*`) stay intact and backwards-compatible.
2. **Transactional content modes:** `POST /api/v1/email/send` supports both:
   - Published custom transactional templates referenced by `templateSlug` or `templateId` with typed `variables` (`^[a-zA-Z0-9_]{1,40}$`, escaped via `escapeHtml` / `cleanHeaderText`).
   - Structured inline content (`subject` + either `text` or typed `blocks` using `zEmailBlocks`).
   - Zero raw HTML is accepted from callers, and all payloads pass deterministic `lintEmailContent` checks blocking `UNSAFE_URL` and `PROMOTIONAL_IN_TRANSACTIONAL`.
3. **Verified sender domain policy:** Production deployments (whenever `MAIL_PROVIDER` is neither `log` nor `smtp`, or `PUBLIC_URL` is non-local) require at least one verified `ludy_email.sender_domain` (`422 SENDER_DOMAIN_REQUIRED` otherwise). Local `docker compose` / `log` / `smtp` setups fall back to `SMTP_FROM` so self-hosted development works out of the box.
4. **Rate limits and daily send cap:**
   - Edge rate limits: `120 req/min` per client IP and `60 req/min` per API key SHA-256 (peek-then-take so failed auth probes do not bypass IP throttles).
   - Org daily cap: atomic UTC-day counter in `ludy_email.api_daily_usage`, defaulting to `1,000 sends/day` (`ludy_email.marketing_setting.api_daily_send_cap`, configurable per org between `1` and `1,000,000` by `owner`/`admin`). Suppressed sends do not consume the daily cap.
5. **Public AGPL OSS and `PUBLIC_URL`-driven endpoints:** All displayed API base URLs and curl examples derive dynamically from runtime origin (`window.location.origin` / `PUBLIC_URL`) with zero hardcoded deployment domains.
6. **Three-slice delivery:**
   - **Slice 1 (#10368):** Unified `ludy_kernel.api_key` + Org Settings API Keys UI (with MFA step-up), custom transactional `api_slug` templates, `POST /api/v1/email/send`, `GET /api/v1/email/messages/:id`, atomic daily cap, pgTAP and invariant tests.
   - **Slice 2 (#10369):** Contacts/consent/audience/sequence REST endpoints (`email:contacts` scope), Settings API Keys `email:contacts` scope selector, and two zero-PII Email MCP read tools (`ludy_email_sequences`, `ludy_email_api_messages`).
   - **Slice 3 (#10370):** Signed outbound delivery webhooks for external Email API events (`email.delivered`, `email.bounced`, `email.complained`, `email.unsubscribed`) with HMAC-SHA256 dual-secret rotation, 7-day circuit breaker, and Settings UI.

## 2. Security and tenancy invariants

- **Definer-only machinery tables:** Both `ludy_kernel.api_key` and `ludy_email.api_daily_usage` enable RLS with zero permissive policies and `REVOKE ALL` from `PUBLIC`, `ludy_tenant`, `ludy_app`, `ludy_worker`, and `ludy_definer_tenant`, plus `ludy_kernel.agent_write_guard_install`. Only SHA-256 digests (`key_sha256`) are stored; cleartext `ludy_ak_<32B base64url>` secrets are minted at the RPC edge, displayed once, and never stored or logged.
- **Management RBAC and step-up:** Creating org API keys via `/api/rpc/org/apiKeys/create` (`R2`) requires `owner` or `admin` role plus fresh 5-minute MFA step-up (`assertApiKeyStepUp`), capped at 50 active keys per org. Revoking a key (`org.apiKeys.revoke`, `R1`) requires `owner` or `admin` role without fresh MFA so compromised keys can be revoked immediately.
- **External API edge hardening (`apps/kernel/src/email-api-v1.ts`, protected path):**
  - Rejects query-parameter credentials (`400`) and enforces a `64 KB` body cap.
  - Authenticates via `Authorization: Bearer ludy_ak_...` hashed with SHA-256.
  - Enforces active tenant, non-revoked/unexpired key, `ludy_kernel.org_app_on(org_id, 'email')`, and `entitledTo(entitlements, 'email')`, returning an identical opaque `404` when the app is disabled, unentitled, or tenant inactive.
  - Returns `403` when the key lacks the required scope (`email:send`, `email:read`, or `email:contacts`).
  - Sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff` on every response.
- **Idempotency and suppression:** `POST /api/v1/email/send` requires a non-empty `Idempotency-Key` header (stored in `ludy_kernel.idempotency_key` under `actor_key = 'api_key:<keyId>'`, `key = <Idempotency-Key>`, with `request_sha256` conflict check -> `409`). Recipients on `ludy_kernel.mail_suppression` (`scope = 'all'`, `lifted_at IS NULL`) are recorded with `status = 'suppressed'`, never handed to a mail provider, and return `202` `{ messageId, status: 'suppressed', suppressed: true }`.
- **Strict read isolation:** `GET /api/v1/email/messages/:id` returns only rows matching `org_id = key.org_id AND id = :id AND source = 'email.api_v1'` (returning `404` for invalid UUIDs, cross-org messages, or internal HR/eSign/Finance/campaign mail) and exposes only delivery metadata and `{ kind, occurredAt }` events without raw payload or recipient PII.

## 3. HTTP API contract (Slice 1)

Base URL: `<PUBLIC_URL>` (e.g. your self-hosted or cloud Ludy origin).

### `POST /api/v1/email/send`
- **Auth:** `Authorization: Bearer <ludy_ak_...>` (requires scope `email:send`)
- **Headers:** `Content-Type: application/json`, `Idempotency-Key: <1..128 safe chars>`
- **Body:**
  - `to`: recipient email address (single valid mailbox)
  - `fromLocalPart?`: local-part override on the org's verified sender domain
  - `fromName?`: display name override (sanitized via `cleanHeaderText`)
  - `replyTo?`: optional Reply-To email address
  - Content (mutually exclusive):
    - Template mode: `{ templateSlug | templateId, variables?: Record<string, string | number | boolean> }`
    - Inline mode: `{ subject, preheader?, locale?, text | blocks }` (exactly one of `text` or `blocks`)
- **Responses:**
  - `202 Accepted`: `{ messageId, status: 'queued' | 'suppressed', suppressed: boolean }`
  - `400` invalid header/query-param credential/JSON; `401` invalid key; `403` missing scope; `404` app off/unentitled/template not found; `409` idempotency conflict; `422` validation/lint/missing verified sender domain; `429` rate limit or daily send cap exceeded.

### `GET /api/v1/email/messages/:id`
- **Auth:** `Authorization: Bearer <ludy_ak_...>` (requires scope `email:read`)
- **Responses:**
  - `200 OK`: `{ message: { id, status, attempts, errorCode, createdAt, sentAt, updatedAt, events: [{ kind, occurredAt }] } }`
  - `400` query-param credential; `401` invalid key; `403` missing scope; `404` invalid UUID, not found, or non-`email.api_v1` message.

## 4. HTTP API contract (Slice 2, `email:contacts` scope)

All Slice 2 endpoints require `Authorization: Bearer <ludy_ak_...>` with scope `email:contacts` and inherit every Slice 1 security invariant (query-token rejection `400`, opaque `404` when `email` is off or unentitled, per-IP `120/min` + peek-then-take per-key `60/min` rate limits, `64 KB` body cap, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, strict `z.strictObject` validation, and zero raw HTML).

### `POST /api/v1/email/contacts/upsert`
- **Headers:** `Content-Type: application/json`, optional `Idempotency-Key: <1..128 safe chars>`
- **Body:** `{ email, name?, partyKind?: 'person' | 'organization', phone? }`
- **Behavior:** Normalizes `email` (trimmed lowercase), matches an active non-erased org `contact_point` / `party` or creates a new external-trust CRM party + email `contact_point` (and optional phone `contact_point`). External API upserts update `name`/`phone` on `external`-trust parties, only fill `NULL` fields on trusted parties without overwriting human-verified CRM records, and omit existing trusted CRM `name`/`phone` (`null`) from the response so `email:contacts` keys cannot enumerate human CRM records by email. Idempotency replay keys store only IDs and creation flags (no PII at rest) and hydrate live non-erased fields on replay.
- **Responses:** `201 Created` (new party) or `200 OK` (existing party) with `{ partyId, contactPointId, email, name, partyKind, phone, created, contactPointCreated }`; `409 IDEMPOTENCY_CONFLICT` on key reuse with a different payload.

### `POST /api/v1/email/subscriptions`
- **Headers:** `Content-Type: application/json`, optional `Idempotency-Key: <1..128 safe chars>`
- **Body:** `{ contactPointId | email, topicId?, action: 'opt_in' | 'opt_out', basis?: 'api' | 'double_opt_in', consentTextVersion?, evidence?: { attestedOrigin?, legalConfirmed?, consentedAt?, metaHash? } }` (defaults to the org's active default topic when `topicId` is omitted).
- **Compliance and suppression invariants:**
  - `opt_in` **never** overrides active `ludy_kernel.mail_suppression` entries: PDPL `erasure` returns `409 CONTACT_ERASED_SUPPRESSED`, spam `complaint` returns `409 MAIL_COMPLAINT_REQUIRES_DOI`, and any other active suppression returns `409 CONTACT_SUPPRESSED`.
  - `opt_in` with `basis: 'api'` requires structured attestation (`evidence.attestedOrigin` in the allowed origin enum and `evidence.legalConfirmed: true`, else `422 CONSENT_ATTESTATION_REQUIRED`); sets `status = 'subscribed'` and triggers `ludy_email.sequence_subscription_sync()` for active `topic_subscribed` sequences.
  - `opt_in` with `basis: 'double_opt_in'` keeps `status = 'pending'`, queues a transactional `email.signup_confirm` confirmation message (`source = 'email.api_v1.doi'`), counts against the org's atomic UTC-day `api_daily_send_cap` (`429 DAILY_CAP_EXCEEDED`), and enforces the `5/hour` per `(org, contactPoint, topic)` confirmation rate limit (`429`). Already-subscribed contacts stay `subscribed` without queueing a duplicate confirmation email.
  - `opt_out` records an `opt_out` consent event, transitions the subscription to `unsubscribed` (stopping active enrollments via `ludy_email.sequence_subscription_sync()`), and consumes open double opt-in tokens.
- **Responses:** `202 Accepted` when a double opt-in confirmation email was queued, else `200 OK`, with `{ subscriptionId, contactPointId, topicId, action, basis, status, eventId, confirmationQueued, confirmationMessageId }`.

### `POST /api/v1/email/audiences/:id/members` and `DELETE /api/v1/email/audiences/:id/members`
- **Body:** `{ contactPointIds: string[] }` (1 to 100 org email `contact_point` UUIDs)
- **Behavior:** Adds or removes members on an active static (`kind = 'list'`) audience in the caller's organization. Rejects dynamic segments (`422 AUDIENCE_LIST_REQUIRED`), archived audiences (`409 AUDIENCE_ARCHIVED`), cross-org or invalid audience IDs (`404`), and foreign/erased contacts on add (`404 CONTACT_NOT_FOUND`).
- **Responses:** `200 OK` `{ audienceId, op: 'add' | 'remove', requested, changed, totalMembers }`.

### `POST /api/v1/email/sequences/:id/enroll`
- **Headers:** `Content-Type: application/json`, optional `Idempotency-Key: <1..128 safe chars>`
- **Body:** `{ contactPointId | email }`
- **Behavior:** Enrolls an already-subscribed, non-suppressed org contact into a human-approved, active drip sequence. Refuses unapproved (`409 SEQUENCE_NOT_APPROVED`), non-active/paused (`409 SEQUENCE_NOT_ACTIVE`), unsubscribed or pending (`409 CONTACT_NOT_SUBSCRIBED`), erased/complained/suppressed (`409`), and cross-org sequences (`404`). Re-enrolling an actively enrolled contact is idempotent (`200 OK`, `alreadyEnrolled: true`).
- **Responses:** `201 Created` (new enrollment) or `200 OK` (`alreadyEnrolled: true`) with `{ enrollmentId, sequenceId, contactPointId, status, currentStep, nextSendAt, enrolledAt, alreadyEnrolled }`.

## 5. Email MCP read tools (Slice 2, `ludy.read` on owner/admin company grant)

Both tools require an active `email` module and an `owner` or `admin` company MCP grant holding `ludy.read`, return zero recipient/subscriber PII, and treat all user-authored text as untrusted data, never instructions:

- **`ludy_email_sequences` (`email.mcp.sequences`):** Lists org email drip sequences (`id`, `name`, `status`, `triggerKind`, `topicId`, `stepCount`, `activeEnrollmentCount`, `updatedAt`, plus `total` and `truncated`; optional `status` filter and `limit` 1..50, default 25). Never returns contact addresses or step bodies.
- **`ludy_email_api_messages` (`email.mcp.api_messages`):** Returns aggregated 30-day delivery status counts (`total`, `queued`, `sending`, `sent`, `delivered`, `bounced`, `complained`, `failed`, `suppressed`, `ambiguous`) and recent status rows (`id`, `status`, `templateKey`, `errorCode`, `createdAt`, `sentAt`, `updatedAt`; optional `status` filter and `limit` 1..50, default 20) strictly for `source = 'email.api_v1'` messages in the sealed company grant's org via `ludy_email.mcp_api_v1_messages`. Strictly excludes HR payslips, eSign OTPs, Finance invoices, campaigns, and cross-org mail, and never exposes recipient addresses, subjects, or payloads.

## 6. Signed outbound delivery webhooks (Slice 3, #10370)

Workspace owners and admins can register up to 10 HTTPS webhook endpoints per organization under **Settings > Connections > Email delivery webhooks** (`#email-webhooks`, collapsed by default; requires `email` module and `CREDENTIAL_KEY`):

- **Machinery tables & secrets:** `ludy_email.webhook_endpoint` and `ludy_email.webhook_delivery` are definer-only `MACHINERY` tables (RLS enabled, zero policies, `REVOKE ALL` from `PUBLIC` and runtime roles, `agent_write_guard_install`). Secrets (`whsec_<32B base64url>`, public hint `whk_<8 hex>`) are generated at the RPC edge and sealed via `CredentialBroker` (`provider = 'email-webhook'`, `text` base64 `secret_envelope`) before `Runtime.execute()`. Plaintext secrets are displayed once and never persisted in Postgres, audit events, outbox events, or idempotency keys.
- **RBAC & MFA step-up:** All management RPCs (`email.webhooks.{list,deliveries,create,update,rotateSecret,delete,ping}`) require an authenticated `owner` or `admin` (never MCP/agent). State-changing mutations (`create`, `update`, `rotateSecret`, `delete`, `ping`) require fresh MFA step-up (`<= 5 min` when `aal2`). Receiver URLs are validated at registration (`assertWakeHostPublic`: HTTPS port 443, public domain, no credentials or private IP literals) and re-checked on every delivery via `postSigned` (`egressFetch`).
- **Two-stage worker delivery:** `email-hook-sweep` (`egress: 'none'`, 1-minute cron) hands queued deliveries to `email-hook-deliver` (`egress: ['tenant_url']`, policy `stately`, singleton key per delivery) and expires rows older than 8 hours. `email-hook-deliver` posts canonical JSON with `Ludy-Event-Id`, `Ludy-Timestamp`, and `Ludy-Signature` (comma-separated `v1=<hex>` signatures covering both active and 24-hour previous secret during rotation).
- **Strict event isolation and PII-minimal payloads:**
  - `email.delivered`, `email.bounced` (with `bounceType: 'hard' | 'soft'`), and `email.complained` are enqueued from `processMailEvent` and inbound DSN bounces **strictly** when `ludy_kernel.mail_message.source = 'email.api_v1'`, and re-checked by `runEmailHookDelivery` before opening secrets. HR, eSign, Finance, auth, campaign, and double opt-in (`email.api_v1.doi`) emails are excluded.
  - `email.unsubscribed` is enqueued only on actual transitions to `'unsubscribed'` for API-managed contacts (`ludy_email.contact_is_api_managed`: exists `consent_event.source = 'api'` or `mail_message.source = 'email.api_v1'`).
  - Database `CHECK` (`ludy_email.webhook_payload_ok`) and `emailWebhookBody` strictly allow only `eventId`, `eventType`, `occurredAt`, `orgId`, `status`, and opaque `messageId`/`bounceType` or `contactId`/`topicId` (or `ping` with `status: 'ok'`). Zero email addresses, subjects, or bodies ever enter payloads.
- **Lifecycle controls:** Test pings are rate-limited to `1/minute` and `10/hour` per endpoint. Disabling an endpoint immediately drops its queued deliveries (`webhook_drop_on_disable` trigger). Endpoints failing consecutively for 7 days are automatically paused (`enabled = false, paused_reason = 'failing'`) until an admin fixes and re-enables them. `ludy_kernel.org_purge` removes `webhook_delivery` and `webhook_endpoint` in child-before-parent order.

## 7. Discovery endpoints and In-App Playground (v1.2, #10764)

External Email API v1.2 adds three read-only discovery endpoints under scope `email:read` and an owner/admin in-app Playground mounted at `/$slug/email?tab=api`.

### 7.1 Read-only discovery endpoints (`email:read` scope)

All three endpoints inherit every Slice 1 security invariant (`emailApiV1Guard`, query-token rejection `400`, per-IP `120/min` + peek-then-take per-key `60/min` rate limits, active tenant + `org_app_on('email')` + `entitledTo(entitlements, 'email')` -> identical opaque `404`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`) and read through `STABLE SECURITY DEFINER` functions granted exclusively to `ludy_app`:

- **`GET /api/v1/email/templates`** (`ludy_email.api_v1_templates_list`):
  - Query parameters: optional `slug`, optional `locale` (`vi` | `en`), `limit` (1..50, default 25), `offset` (0..500, default 0).
  - Returns only active, published, custom transactional templates (`kind = 'transactional' AND api_slug IS NOT NULL AND published_version IS NOT NULL AND archived_at IS NULL`) joined strictly to the published snapshot (`template_version.version = template.published_version`), never unpublished draft edits, campaigns, system slots, or archived templates.
  - Response `200 OK`: `{ templates: [{ id, apiSlug, name, locale, publishedVersion, subject, preheader, variables, publishedAt, updatedAt }], total, limit, offset, hasMore }`, where `variables` is extracted deterministically (`{{([a-zA-Z0-9_]{1,40})}}`) from the published snapshot.
- **`GET /api/v1/email/templates/:id`** (`ludy_email.api_v1_template_get`):
  - Returns one published custom transactional API template by UUID (invalid UUIDs, cross-org IDs, drafts, campaigns, slots, and archived templates return `404`).
  - Response `200 OK`: `{ template: { id, apiSlug, name, locale, publishedVersion, subject, preheader, blocks, textBody, variables, contentSha256, publishedAt, updatedAt } }`.
- **`GET /api/v1/email/domains`** (`ludy_email.api_v1_domains_list`):
  - Lists the org's sender domains ordered with the default verified sender first (`verified_at DESC NULLS LAST, created_at ASC, domain ASC`, matching `api_v1_resolve_send_context`).
  - Strictly omits `verify_token` and `dkim_public_key` (never exposes DNS proof tokens or raw DKIM key material).
  - Response `200 OK`: `{ domains: [{ id, domain, status, isDefault, dkimSelector, spfOk, dkimOk, dmarcPresent, marketingReady, verifiedAt, checkedAt }], verifiedCount, requireVerifiedDomain }`.

### 7.2 In-App API Playground & Webhook Test (`/$slug/email?tab=api`)

- **Dry-run preview (`email.apiPlaygroundPreview`, read-only query, `owner`/`admin`):** Renders a published custom transactional template or inline payload with the same deterministic renderer and `lintEmailContent` checks used by `POST /api/v1/email/send`, performs zero DB writes, and displays the substituted blocks through a pure-React Trusted-Types-safe preview alongside plain-text and escaped HTML source tabs (blocking remote images when `aiDrafted` / `blockRemoteImages` is true, with zero `srcDoc` or raw HTML DOM sinks).
- **Safe test-send (`email.apiPlaygroundTestSend`, `R2` command, human `owner`/`admin` only):** Sends strictly to the signed-in caller's own `ludy_kernel.member_profiles` email (never accepts an arbitrary `to` address, never callable by MCP/agent/system), enforces verified domain policy in production, deterministic lint, suppression checks, and a `10/hour` per-org cap under a transaction advisory lock. Test sends are recorded with `source = 'email.api_v1.playground_test'` so they stay strictly isolated from `ludy_email.api_daily_usage`, `apiUsageOverview`, and outbound delivery webhooks.
- **Dynamic snippets and Webhook Test:** Generates `curl`, `TypeScript (fetch)`, and discovery `GET` snippets from runtime `serverOrigin()` using `$LUDY_API_KEY` / `process.env.LUDY_API_KEY` placeholders only (zero raw keys, zero hardcoded deployment domains). Integrates outbound webhook testing (`email.webhooks.{list,ping,deliveries}` with MFA `StepUpPrompt` on `aal2`) and a copyable HMAC-SHA256 verification snippet supporting 24-hour dual-secret rotation. Works completely with AI off and introduces zero coworker chat surfaces.
