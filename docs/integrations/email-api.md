# Ludy External Email API v1.2 Integration Guide

Integrate transactional email sending, delivery status tracking, template/domain discovery, contact consent management, audience membership, sequence enrollment, and HMAC-signed delivery webhooks against any Ludy deployment (cloud or self-hosted).

Machine-readable contract: [email-api-v1.openapi.yaml](./email-api-v1.openapi.yaml) (OpenAPI 3.1.0), or download the host-aware runtime spec from `GET /api/email/openapi.json` using a signed-in Ludy session bearer token (its `servers` list automatically reflects the validated active API origin; `ludy_ak_` org API keys are not accepted on this session-authenticated metadata route, so external tools and codegen should download the JSON from the Playground or use `email-api-v1.openapi.yaml`).

## 1. Quickstart (under 5 minutes)

Choose the base URL for your Ludy deployment:

| Deployment | Web App Origin | API Base URL (`LUDY_BASE_URL`) |
| --- | --- | --- |
| Ludy Cloud (Global) | `https://app.ludy.so` | `https://api.ludy.so` |
| Ludy Cloud (Vietnam) | `https://app.ludy.vn` | `https://api.ludy.vn` |
| Self-hosted / Local | Your app origin | Your `PUBLIC_URL` (for example `https://api.example.com` or `http://localhost:8080`) |

When you open **Email -> API** (`/<org-slug>/email?tab=api`), the in-app Playground, `curl` / TypeScript / Python snippets, Webhook HMAC verifier guide, and OpenAPI 3.1 URL automatically resolve to the matching active API origin (`https://api.ludy.so` on `app.ludy.so`, `https://api.ludy.vn` on `app.ludy.vn`, or your self-hosted origin).

Set two environment variables for your target Ludy server origin and scoped organization API key:

```bash
# Global: https://api.ludy.so | Vietnam: https://api.ludy.vn | Self-hosted: your PUBLIC_URL
export LUDY_BASE_URL="https://api.ludy.so"
export LUDY_API_KEY="replace_with_org_api_key"
```

Never hardcode API keys in source code or pass them in query strings. Create and rotate organization API keys in the Ludy app under **Settings -> Connections -> API Keys**, and test payloads safely inside **Email -> API** (`/<org-slug>/email?tab=api`).

### Step 1: Check sender domain readiness (`email:read`)

```bash
curl -sS "$LUDY_BASE_URL/api/v1/email/domains" \
  -H "Authorization: Bearer $LUDY_API_KEY"
```

### Step 2: Send a transactional email (`email:send`)

```bash
curl -sS -X POST "$LUDY_BASE_URL/api/v1/email/send" \
  -H "Authorization: Bearer $LUDY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-0001" \
  --data-raw '{
    "to": "customer@example.com",
    "templateSlug": "order_receipt",
    "variables": {
      "customer_name": "Minh Anh",
      "order_id": "ORD-1042",
      "receipt_url": "https://shop.example.com/orders/ORD-1042"
    }
  }'
```

A successful request returns HTTP `202 Accepted` with `{ "messageId", "status": "queued" | "suppressed", "suppressed", "queuedAt" }`.

### Step 3: Poll message status (`email:read`)

```bash
curl -sS "$LUDY_BASE_URL/api/v1/email/messages/<message_id>" \
  -H "Authorization: Bearer $LUDY_API_KEY"
```

---

## 2. Authentication, Scopes, and Security Headers

### Bearer API keys

All `/api/v1/email/*` endpoints require an organization API key in the `Authorization` header:

```http
Authorization: Bearer ludy_ak_<32-to-64-url-safe-chars>
```

- Keys are hashed with SHA-256 on the server and matched against active, non-revoked, non-expired organization keys.
- Passing keys in query parameters (`token`, `api_key`, `apiKey`, `access_token`, `key`) is rejected immediately with `400 EMAIL_QUERY_TOKEN_FORBIDDEN`.
- Missing, malformed, revoked, or expired keys return `401 UNAUTHENTICATED` with `WWW-Authenticate: Bearer`.
- If the organization is inactive, the Email app is turned off, or the organization lacks the Email entitlement, the API returns an opaque `404 NOT_FOUND`.

### Scopes

| Scope | Permitted endpoints |
| --- | --- |
| `email:send` | `POST /api/v1/email/send` |
| `email:read` | `GET /api/v1/email/messages/{id}`, `GET /api/v1/email/templates`, `GET /api/v1/email/templates/{id}`, `GET /api/v1/email/domains` |
| `email:contacts` | `POST /api/v1/email/contacts/upsert`, `POST /api/v1/email/subscriptions`, `POST /api/v1/email/audiences/{id}/members`, `DELETE /api/v1/email/audiences/{id}/members`, `POST /api/v1/email/sequences/{id}/enroll` |

Calling an endpoint without its required scope returns `403 FORBIDDEN`.

### Response security headers

Every `/api/v1/email/*` response includes:

- `Cache-Control: no-store`
- `Referrer-Policy: no-referrer`
- `X-Content-Type-Options: nosniff`

---

## 3. Idempotency Semantics

Use the `Idempotency-Key` request header to make retries safe across network timeouts.

- **Format:** 1 to 128 printable characters (no Unicode control characters).
- **Required on:** `POST /api/v1/email/send` (missing or invalid returns `400 IDEMPOTENCY_KEY_REQUIRED`).
- **Optional on:** `POST /api/v1/email/contacts/upsert`, `POST /api/v1/email/subscriptions`, `POST /api/v1/email/sequences/{id}/enroll` (invalid when supplied returns `400 IDEMPOTENCY_KEY_INVALID`).
- **Replay behavior:** Repeating the same `Idempotency-Key` with the exact same canonical payload returns the original response body along with the response header `Idempotency-Replayed: true`.
- **Conflict behavior:** Reusing an existing `Idempotency-Key` with a different request payload returns `409 IDEMPOTENCY_CONFLICT`.

---

## 4. Rate Limits, Body Size Limit, and Daily Cap

| Limit | Default | HTTP Status | Error Code |
| --- | --- | --- | --- |
| Max JSON request body | `64 KiB` (65,536 bytes) | `413` | `PAYLOAD_TOO_LARGE` |
| Edge per-IP rate limit | `120 requests / minute` | `429` | `RATE_LIMITED` |
| Edge per-API-key rate limit | `60 requests / minute` | `429` | `RATE_LIMITED` |
| Organization daily API send cap | `1,000 sends / day` (configurable per org) | `429` | `DAILY_CAP_EXCEEDED` |
| Double opt-in confirmation throttle | Per contact and topic | `429` | `RATE_LIMITED` |

All `429` responses include a `Retry-After` header (in seconds) and a `retryAfterSeconds` field in the JSON body.

---

## 5. Endpoints Reference (9 Routes, 10 Operations)

| Method & Path | Scope | Success Status | Idempotency-Key | Purpose |
| --- | --- | --- | --- | --- |
| `POST /api/v1/email/send` | `email:send` | `202` | Required | Queue a transactional email (published template or inline text/blocks) |
| `GET /api/v1/email/messages/{id}` | `email:read` | `200` | N/A | Inspect delivery status and ordered mail events for an API-sent message |
| `GET /api/v1/email/templates` | `email:read` | `200` | N/A | List published transactional API templates with extracted variables |
| `GET /api/v1/email/templates/{id}` | `email:read` | `200` | N/A | Fetch one published transactional template snapshot (blocks, text, SHA-256) |
| `GET /api/v1/email/domains` | `email:read` | `200` | N/A | List org sender domains, verification status, default sender, and DNS flags |
| `POST /api/v1/email/contacts/upsert` | `email:contacts` | `201` / `200` | Optional | Upsert a CRM party and normalized email contact point |
| `POST /api/v1/email/subscriptions` | `email:contacts` | `200` / `202` | Optional | Record `opt_in` (`api` attested or `double_opt_in`) or `opt_out` consent |
| `POST /api/v1/email/audiences/{id}/members` | `email:contacts` | `200` | N/A | Add 1 to 100 email contact point UUIDs to a static list audience |
| `DELETE /api/v1/email/audiences/{id}/members` | `email:contacts` | `200` | N/A | Remove 1 to 100 email contact point UUIDs from a static list audience |
| `POST /api/v1/email/sequences/{id}/enroll` | `email:contacts` | `201` / `200` | Optional | Enroll a subscribed, non-suppressed contact into an approved active sequence |

### 5.1 `POST /api/v1/email/send`

Supports two mutually exclusive payload modes (never mix template fields with inline fields, and never send an `html` field):

1. **Template mode:** `to` + exactly one of `templateSlug` (regex `^[a-z0-9][a-z0-9_-]{1,63}$`) or `templateId` (UUID) + optional `variables` (up to 50 keys matching `^[a-zA-Z0-9_]{1,40}$`; values are string <= 4000 chars, finite number, or boolean).
2. **Inline mode:** `to` + `subject` (1..240 chars) + optional `preheader` (<= 240 chars) + optional `locale` (`vi` or `en`, default `vi`) + exactly one of `text` (1..20,000 chars, auto-split into 5,000-char text blocks) or `blocks` (1..100 structured `EmailBlock` items).

Optional sender overrides on both modes:
- `fromLocalPart`: lowercase `^[a-z0-9][a-z0-9._-]{0,62}$` (default `noreply`), combined with the organization's default verified sender domain.
- `fromName`: 1..120 chars (defaults to organization name).
- `replyTo`: valid email address (<= 320 chars).

**Verified domain policy:** Non-local deployments (or non-SMTP mail providers) require at least one verified sender domain on the organization; otherwise the endpoint returns `422 SENDER_DOMAIN_REQUIRED`.

**Suppression behavior:** If the recipient is on the organization suppression list, Ludy returns `202 Accepted` with `"status": "suppressed"` and `"suppressed": true` instead of sending mail.

### 5.2 `GET /api/v1/email/messages/{id}`

Returns `{ "message": { id, status, attempts, errorCode, createdAt, sentAt, updatedAt, events } }`. Only messages originally queued through `/api/v1/email/send` (`source = 'email.api_v1'`) are visible; invalid UUIDs or other messages return `404 NOT_FOUND`.

### 5.3 `GET /api/v1/email/templates` & `GET /api/v1/email/templates/{id}`

- Query parameters on list: `slug` (optional exact `apiSlug` filter), `locale` (`vi` or `en`), `limit` (`1..50`, default `25`), `offset` (`0..500`, default `0`).
- Only published, non-archived transactional templates with an `apiSlug` are returned.
- Detail response includes `blocks`, `textBody`, `variables`, and `contentSha256`.

### 5.4 `GET /api/v1/email/domains`

Returns `{ domains, verifiedCount, requireVerifiedDomain }`. Each domain reports `id`, `domain`, `status` (`pending | verified | failing`), `isDefault`, `dkimSelector`, `spfOk`, `dkimOk`, `dmarcPresent`, `marketingReady`, `verifiedAt`, and `checkedAt`.

### 5.5 `POST /api/v1/email/contacts/upsert`

Upserts an email contact point in CRM. Body: `{ email, name?, partyKind?: "person" | "organization", phone? }`. Returns `201 Created` when a new party is created or `200 OK` when matched/updated, with `{ partyId, contactPointId, email, name, partyKind, phone, created, contactPointCreated }`.

### 5.6 `POST /api/v1/email/subscriptions`

Records marketing consent or opt-out for a contact (`contactPointId` OR `email`, never both) and optional `topicId` (defaults to the org's default topic):
- `action: "opt_in"` with `basis: "api"`: requires `evidence.attestedOrigin` (`front_desk`, `trade_show`, `paper_form`, `phone_call`, `checkout`, `web_form`, `api`, `crm_sync`, `other`) and `evidence.legalConfirmed: true` (otherwise `422 CONSENT_ATTESTATION_REQUIRED`). Optional `evidence.consentedAt` (ISO-8601 with offset) and `evidence.metaHash` (64-char lowercase hex SHA-256).
- `action: "opt_in"` with `basis: "double_opt_in"`: queues a confirmation email and returns `202 Accepted` with `status: "pending"`, `confirmationQueued: true`, and `confirmationMessageId`.
- `action: "opt_out"`: unsubscribes immediately (`basis: "api"` is applied; `basis: "double_opt_in"` is rejected with `422 VALIDATION`) and triggers outbound `email.unsubscribed` webhooks.
- **Strict suppression refusal:** Opting in an address that is PDPL-erased (`409 CONTACT_ERASED_SUPPRESSED`), spam-complained (`409 MAIL_COMPLAINT_REQUIRES_DOI`), or otherwise suppressed (`409 CONTACT_SUPPRESSED`) is refused.

### 5.7 `POST` & `DELETE /api/v1/email/audiences/{id}/members`

Adds (`POST`) or removes (`DELETE`) `contactPointIds` (1 to 100 deduplicated UUIDs) on a static list audience (`kind = 'list'`). Dynamic segments return `422 AUDIENCE_LIST_REQUIRED`; archived audiences return `409 AUDIENCE_ARCHIVED`. Returns `{ audienceId, op, requested, changed, totalMembers }`.

### 5.8 `POST /api/v1/email/sequences/{id}/enroll`

Enrolls a contact (`contactPointId` OR `email`) into a human-approved (`409 SEQUENCE_NOT_APPROVED`), active (`409 SEQUENCE_NOT_ACTIVE`) sequence that has at least one step (`422 SEQUENCE_HAS_NO_STEPS`). The contact must be subscribed to the sequence's topic (`409 CONTACT_NOT_SUBSCRIBED`) and not suppressed (`409 CONTACT_ERASED_SUPPRESSED`, `MAIL_COMPLAINT_REQUIRES_DOI`, `CONTACT_SUPPRESSED`). Returns `201 Created` on new enrollment or `200 OK` with `alreadyEnrolled: true` if already active.

---

## 6. Structured Block Schema and Content Linting

Raw HTML is forbidden (`422 RAW_HTML_FORBIDDEN`). All emails are rendered deterministically on the worker from structured JSON blocks with automatic HTML escaping and URL validation.

### Block types (`blocks`: 1 to 100 items)

| `type` | Required fields | Optional fields | Rules |
| --- | --- | --- | --- |
| `heading` | `level` (`1`, `2`, `3`), `text` (1..500) | - | Plain text; `{{var}}` allowed in templates |
| `text` | `text` (1..5000) | `tone` (`normal` \| `muted`), `promotional` (boolean) | `promotional: true` is blocked in transactional sends |
| `button` | `label` (1..120), `url` (1..1000) | `promotional` (boolean) | `url` must resolve to `https://` or `http://` |
| `image` | `url` (1..1000), `alt` (0..300) | `width` (int 40..600) | `url` must resolve to `https://` only |
| `divider` | - | - | Horizontal rule |
| `columns` | `columns` (2 to 3 items of `{ heading? (<=160), text (1..2000) }`) | - | Multi-column layout |
| `promo` | `title` (1..200), `body` (1..2000) | `badge` (1..80), `buttonLabel` (1..120), `buttonUrl` (1..1000) | Always blocked in transactional sends (`PROMOTIONAL_IN_TRANSACTIONAL`) |
| `footer` | `text` (1..500) | - | Footer notice text |

### Deterministic lint codes

`POST /api/v1/email/send` runs `lintEmailContent` with `kind: 'transactional'`. The following codes **block** sending with HTTP `422`:

- `UNSAFE_URL`: A button or promo URL does not use `https://` or `http://`, or an image URL does not use `https://` (also rejects credentials in URLs and `javascript:`/`data:` schemes).
- `PROMOTIONAL_IN_TRANSACTIONAL`: A `promo` block, `promotional: true` flag, promotional copy (for example flash sale, promo code, discount percentage), or promotional URL path/UTM was detected in a transactional email.
- `MISSING_TEXT_PART`: Rendered blocks contain no readable alphanumeric text for the plain-text part.

Additional lint codes surfaced in template/campaign editors and the Playground preview (non-blocking warnings or campaign-only checks):

- `MALFORMED_MERGE_FIELD`: Unclosed `{{`, stray `}}`, nested `{{`, triple braces `{{{...}}}`, or invalid placeholder token.
- `UNKNOWN_MERGE_FIELD`: Placeholder outside the allowlist for built-in slots or campaigns (custom transactional API templates allow any `^[a-zA-Z0-9_]{1,40}$`).
- `ALL_CAPS_SUBJECT`: Subject line is entirely uppercase letters.
- `LINK_SHORTENER`: URL points to a public link shortener (use your own branded domain instead).
- `IMAGE_ONLY_BODY`: Campaign body contains only images and dividers.
- `MISSING_QC_LABEL`: Campaign subject missing `[QC]` prefix when Vietnam advertising label enforcement is enabled.
- `REMOTE_IMAGE`: Campaign image loads from an external host when opened.

---

## 7. Outbound Signed Delivery Webhooks

Configure up to 10 HTTPS webhook endpoints per organization under **Settings -> Connections -> Email delivery webhooks**. Mail-backed webhook events are strictly isolated to messages sent via `/api/v1/email/send` (`source = 'email.api_v1'`), and `email.unsubscribed` is scoped to API-managed contacts.

### Headers

Every webhook delivery is an HTTP `POST` with `Content-Type: application/json` and `User-Agent: Ludy-Webhook/1`. The HMAC-SHA256 signing format (`${Ludy-Timestamp}.${rawBody}` verified against `Ludy-Signature`) is identical whether your integration targets `https://api.ludy.so`, `https://api.ludy.vn`, or a self-hosted API origin:

| Header | Description |
| --- | --- |
| `Ludy-Event-Id` | Stable delivery UUID across retries. Store processed IDs for idempotent handling. |
| `Ludy-Timestamp` | Unix epoch seconds when this attempt was signed. Refreshed on every retry attempt. |
| `Ludy-Signature` | Comma-separated `v1=<hex>` HMAC-SHA256 signatures over `${Ludy-Timestamp}.${rawBody}`. |

### Event types and PII-minimal payloads

Payloads are canonically ordered JSON containing IDs and statuses only (never recipient email addresses, subjects, or message bodies):

- `email.delivered`: `{ "eventId", "eventType": "email.delivered", "occurredAt", "orgId", "status": "delivered", "messageId" }`
- `email.bounced`: `{ "eventId", "eventType": "email.bounced", "occurredAt", "orgId", "status": "bounced", "messageId", "bounceType"?: "hard" | "soft" }`
- `email.complained`: `{ "eventId", "eventType": "email.complained", "occurredAt", "orgId", "status": "complained", "messageId" }`
- `email.unsubscribed`: `{ "eventId", "eventType": "email.unsubscribed", "occurredAt", "orgId", "status": "unsubscribed", "contactId", "topicId"? }`
- `ping` (manual test ping): `{ "eventId", "eventType": "ping", "occurredAt", "orgId", "status": "ok" }`

### 24-hour dual-secret rotation

Webhook secrets use the `whsec_<base64url>` format (with a public `whk_<8 hex>` hint). When you rotate a secret in Ludy:

1. Ludy activates the new secret immediately and keeps the previous secret valid for **24 hours** (`previousExpiresAt`).
2. During that 24-hour grace window, `Ludy-Signature` carries two signatures, newest first: `v1=<new_hex>,v1=<previous_hex>`.
3. Your receiver should split `Ludy-Signature` on `,`, extract every `v1=` entry, and accept the request if **any** entry matches your configured secret using constant-time comparison, while rejecting timestamps older or newer than **+/- 300 seconds** (5 minutes).

### Delivery policy, retries, and 7-day circuit breaker

- **Transport rules:** HTTPS only on the default port (443) to public IP addresses (egress SSRF guard). Redirects are not followed and count as failures. Each attempt times out after **10 seconds**; at most **4 KiB** of response body is read and ignored. Any `2xx` HTTP status marks delivery `sent`.
- **Retry schedule:** A minute sweep dispatches queued deliveries to the `email-hook-deliver` worker. Failed attempts are retried up to **8 additional times** (`9` total attempts) with exponential backoff starting at **30 seconds** (roughly 2 hours total). Any queued delivery still unsettled after **8 hours** expires as `failed`.
- **7-day circuit breaker:** Continuous failures record `failingSince`. If an endpoint fails continuously for **7 days** without a single `2xx` delivery, Ludy automatically disables it (`enabled: false`, `pausedReason: "failing"`). Re-enable it in settings after fixing the receiver.
- **Retention:** Settled delivery logs (`sent`, `failed`, `dropped`) are retained for 30 days.

---

## 8. Runnable Code Recipes

### 8.1 cURL: Full Workflow

```bash
export LUDY_BASE_URL="https://api.example.com"
export LUDY_API_KEY="replace_with_org_api_key"

# 1. Discover published templates (scope: email:read)
curl -sS "$LUDY_BASE_URL/api/v1/email/templates?limit=25&offset=0" \
  -H "Authorization: Bearer $LUDY_API_KEY"

# 2. Send inline transactional email (scope: email:send)
curl -sS -X POST "$LUDY_BASE_URL/api/v1/email/send" \
  -H "Authorization: Bearer $LUDY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: invoice-2026-0001" \
  --data-raw '{
    "to": "accounting@example.com",
    "subject": "Invoice #2026-0001 issued",
    "locale": "en",
    "text": "Your invoice #2026-0001 is ready."
  }'

# 3. Upsert contact and record double opt-in (scope: email:contacts)
curl -sS -X POST "$LUDY_BASE_URL/api/v1/email/contacts/upsert" \
  -H "Authorization: Bearer $LUDY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: contact-upsert-001" \
  --data-raw '{
    "email": "subscriber@example.com",
    "name": "Minh Anh",
    "partyKind": "person"
  }'

curl -sS -X POST "$LUDY_BASE_URL/api/v1/email/subscriptions" \
  -H "Authorization: Bearer $LUDY_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: sub-doi-001" \
  --data-raw '{
    "email": "subscriber@example.com",
    "action": "opt_in",
    "basis": "double_opt_in"
  }'
```

### 8.2 TypeScript (`fetch` + Node.js / Web Crypto Webhook Verifier)

```ts
const baseUrl = (process.env.LUDY_BASE_URL ?? 'https://api.example.com').replace(/\/+$/, '');
const apiKey = process.env.LUDY_API_KEY;
if (!apiKey) throw new Error('Set LUDY_API_KEY');

const sendRes = await fetch(`${baseUrl}/api/v1/email/send`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': 'order-0001',
  },
  body: JSON.stringify({
    to: 'customer@example.com',
    templateSlug: 'order_receipt',
    variables: {
      customer_name: 'Minh Anh',
      order_id: 'ORD-1042',
    },
  }),
});

if (!sendRes.ok) {
  const problem = await sendRes.json();
  throw new Error(`Email API ${sendRes.status} (${problem.code}): ${problem.message}`);
}

const queued = (await sendRes.json()) as { messageId: string; status: string };
console.log('Queued message:', queued.messageId);
```

Verify webhooks in Node.js (`node:crypto`):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyLudyWebhook(rawBody: string, headers: Record<string, string | undefined>, secret: string): boolean {
  const timestamp = headers['ludy-timestamp'];
  const signature = headers['ludy-signature'];
  if (!timestamp || !signature) return false;

  const ts = Number.parseInt(timestamp, 10);
  const now = Math.floor(Date.now() / 1000);
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now - ts) > 300) return false;

  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');

  return signature.split(',').some((part) => {
    const trimmed = part.trim();
    if (!trimmed.startsWith('v1=')) return false;
    const candidateBuf = Buffer.from(trimmed.slice(3).toLowerCase(), 'utf8');
    return candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf);
  });
}
```

### 8.3 Python (Standard Library Send + Webhook Verifier)

```python
import hashlib
import hmac
import json
import os
import time
import urllib.request


def send_transactional_email(to_email: str, template_slug: str, variables: dict[str, str], idem_key: str) -> dict:
    base_url = os.environ.get("LUDY_BASE_URL", "https://api.example.com").rstrip("/")
    api_key = os.environ["LUDY_API_KEY"]
    payload = json.dumps(
        {
            "to": to_email,
            "templateSlug": template_slug,
            "variables": variables,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        f"{base_url}/api/v1/email/send",
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Idempotency-Key": idem_key,
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def verify_ludy_webhook(raw_body: bytes, timestamp: str, signature_header: str, secret: str, tolerance: int = 300) -> bool:
    if not timestamp.isdigit():
        return False
    if abs(int(time.time()) - int(timestamp)) > tolerance:
        return False

    signed_payload = timestamp.encode("utf-8") + b"." + raw_body
    expected = hmac.new(secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()

    for part in signature_header.split(","):
        trimmed = part.strip()
        if not trimmed.startswith("v1="):
            continue
        if hmac.compare_digest(trimmed[3:].lower(), expected):
            return True
    return False
```

---

## 9. Error Codes Summary

| HTTP Status | Code | Meaning |
| --- | --- | --- |
| `400` | `EMAIL_QUERY_TOKEN_FORBIDDEN` | API key was passed in a query parameter instead of `Authorization: Bearer` |
| `400` | `IDEMPOTENCY_KEY_REQUIRED` | Missing or invalid `Idempotency-Key` header on `POST /api/v1/email/send` |
| `400` | `IDEMPOTENCY_KEY_INVALID` | Optional `Idempotency-Key` header exceeded 1..128 printable characters |
| `401` | `UNAUTHENTICATED` | Missing, malformed, revoked, or expired Bearer API key |
| `403` | `FORBIDDEN` | API key lacks the required scope (`email:send`, `email:read`, or `email:contacts`) |
| `404` | `NOT_FOUND` | Resource not found, invalid UUID path param, org inactive, or Email app/entitlement off |
| `404` | `EMAIL_TEMPLATE_NOT_FOUND` | Requested transactional template slug or ID does not exist in this organization |
| `404` | `TOPIC_NOT_FOUND` | Requested email subscription topic was not found |
| `404` | `CONTACT_NOT_FOUND` | Referenced email contact point was not found or has been erased |
| `404` | `AUDIENCE_NOT_FOUND` | Audience ID was not found in this organization |
| `404` | `SEQUENCE_NOT_FOUND` | Sequence ID was not found in this organization |
| `409` | `IDEMPOTENCY_CONFLICT` | Same `Idempotency-Key` was already used with a different request payload |
| `409` | `TOPIC_ARCHIVED` | Target email topic is archived |
| `409` | `AUDIENCE_ARCHIVED` | Target audience is archived |
| `409` | `CONTACT_ERASED_SUPPRESSED` | Contact address was erased under PDPL and cannot be opted in or enrolled |
| `409` | `MAIL_COMPLAINT_REQUIRES_DOI` | Contact reported spam and cannot be opted in via `api` basis or enrolled |
| `409` | `CONTACT_SUPPRESSED` | Contact address is currently suppressed |
| `409` | `CONTACT_NOT_SUBSCRIBED` | Contact does not have an active subscription for the sequence topic |
| `409` | `SEQUENCE_NOT_APPROVED` | Sequence has not been human-approved yet |
| `409` | `SEQUENCE_NOT_ACTIVE` | Sequence is not currently active |
| `409` | `SEQUENCE_ENROLLMENT_CONFLICT` | Concurrent sequence enrollment update; retry safely |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeded `64 KiB` |
| `422` | `VALIDATION` | Request body or query parameter failed schema validation |
| `422` | `INVALID_EMAIL` | Email address failed syntax normalization checks |
| `422` | `RAW_HTML_FORBIDDEN` | `html` field was sent; use a published template or structured `text`/`blocks` |
| `422` | `EMAIL_TEMPLATE_NOT_PUBLISHED` | Transactional template exists but has no published version |
| `422` | `EMAIL_TEMPLATE_INVALID` | Published template snapshot contains invalid blocks |
| `422` | `SENDER_DOMAIN_REQUIRED` | Production sends require a verified organization sender domain |
| `422` | `UNSAFE_URL` | Block URL failed `https://` / `http://` safety checks |
| `422` | `PROMOTIONAL_IN_TRANSACTIONAL` | Promotional block, flag, copy, or link detected in transactional send |
| `422` | `MISSING_TEXT_PART` | Rendered blocks contain no readable text |
| `422` | `CONSENT_ATTESTATION_REQUIRED` | `basis="api"` `opt_in` requires `evidence.attestedOrigin` and `evidence.legalConfirmed=true` |
| `422` | `AUDIENCE_LIST_REQUIRED` | Direct member add/remove is only allowed on static `list` audiences |
| `422` | `SEQUENCE_HAS_NO_STEPS` | Sequence has no configured steps |
| `429` | `RATE_LIMITED` | Per-IP (120/min), per-key (60/min), or double opt-in throttle exceeded |
| `429` | `DAILY_CAP_EXCEEDED` | Organization daily transactional API send cap reached |
