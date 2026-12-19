# External Email API v1 and Unified Organization API Keys

> Specification for issue [#10368](https://github.com/DOS/Ludy/issues/10368) (2026-12-19). Extends the Email module plan ([email.md](email.md)) and [ADR-0034](../adr/0034-outbound-email.md) with unified organization API keys (`ludy_kernel.api_key`) and an external transactional email REST API (`/api/v1/email/*`) suitable for one-person companies, SMEs, and self-hosted deployments.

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
   - **Slice 1 (#10368, this slice):** Unified `ludy_kernel.api_key` + Org Settings API Keys UI (with MFA step-up), custom transactional `api_slug` templates, `POST /api/v1/email/send`, `GET /api/v1/email/messages/:id`, atomic daily cap, pgTAP and invariant tests.
   - **Slice 2 (follow-up):** Read-only MCP tools and Email contacts/audience API endpoints (`email:contacts`).
   - **Slice 3 (V1.1 follow-up):** Signed outbound delivery webhooks for external Email API events.

## 2. Security and tenancy invariants

- **Definer-only machinery tables:** Both `ludy_kernel.api_key` and `ludy_email.api_daily_usage` enable RLS with zero permissive policies and `REVOKE ALL` from `PUBLIC`, `ludy_tenant`, `ludy_app`, `ludy_worker`, and `ludy_definer_tenant`, plus `ludy_kernel.agent_write_guard_install`. Only SHA-256 digests (`key_sha256`) are stored; cleartext `ludy_ak_<32B base64url>` secrets are minted at the RPC edge, displayed once, and never stored or logged.
- **Management RBAC and step-up:** Creating org API keys via `/api/rpc/org/apiKeys/create` (`R2`) requires `owner` or `admin` role plus fresh 5-minute MFA step-up (`assertApiKeyStepUp`), capped at 50 active keys per org. Revoking a key (`org.apiKeys.revoke`, `R1`) requires `owner` or `admin` role without fresh MFA so compromised keys can be revoked immediately.
- **External API edge hardening (`apps/kernel/src/email-api-v1.ts`, protected path):**
  - Rejects query-parameter credentials (`400`) and enforces a `64 KB` body cap.
  - Authenticates via `Authorization: Bearer ludy_ak_...` hashed with SHA-256.
  - Enforces active tenant, non-revoked/unexpired key, `ludy_kernel.org_app_on(org_id, 'email')`, and `entitledTo(entitlements, 'email')`, returning an identical opaque `404` when the app is disabled, unentitled, or tenant inactive.
  - Returns `403` when the key lacks the required scope (`email:send` or `email:read`).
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
