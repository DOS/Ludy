# Ludy Accounting Partner Connect Integration Guide (`/partner/v1/*`)

Integrate external accounting software, bookkeeping practices, and tax-filing workflows with any Ludy deployment (cloud or self-hosted) using OAuth 2.1 Authorization Code + PKCE (`S256`) and the scoped `/partner/v1/*` REST API ([ADR-0070](../adr/0070-accounting-partner-connect.md)).

- Machine-readable contract: [partner-api-v1.openapi.yaml](./partner-api-v1.openapi.yaml) (OpenAPI 3.1.0)
- Vietnamese companion guide: [partner-connect.vi.md](./partner-connect.vi.md)

All examples below use generic placeholder origins (`https://api.example.com` for the Ludy server and `https://partner.example.com` for your partner application).

---

## 1. Architecture and Trust Boundaries

Ludy Accounting Partner Connect is designed for safe, auditable, two-way collaboration between an SME organization and an external accounting partner:

1. **Single-tenant, single-grant binding:** Every OAuth 2.1 grant is bound to exactly one Ludy `orgId` and one consenting organization `owner` or `admin`.
2. **Strict RFC 8707 audience (`aud`) isolation:** Partner access tokens carry `aud = {baseUrl}/partner/v1`. They are refused on `/mcp` and `/api`. Conversely, MCP tokens and browser session JWTs are refused on `/partner/v1/*`. A single authorization request cannot mix MCP scopes and Partner scopes.
3. **Zero direct ledger posting:** Partner write scopes (`finance:partner:doc-request`, `finance:partner:propose`) execute strictly through `Runtime.execute()` and can only create Wave 6A missing-document requests or draft proposals (`status: pending_approval`) in the organization's Approval Queue. An authorized human member must approve every journal or reconciliation proposal before it affects the books.
4. **Live grant verification and instant revocation:** Every `/partner/v1/*` request verifies both the ES256 JWT signature and the live `partner_grant` row in Postgres. Revoking a grant in Ludy immediately invalidates even unexpired 10-minute access tokens on the very next request.
5. **Synchronous fail-closed audit trail:** Every authenticated `/partner/v1/*` request commits an append-only row in `ludy_finance.partner_access_audit` before the HTTP response is released. If audit insertion fails, the endpoint fails closed with `500 audit_failed`.
6. **Decimal strings for money:** Every monetary amount in requests and responses is a decimal string (for example `"15000000"` or `"1250.50"`), never a JSON number.

---

## 2. OAuth 2.1 Onboarding Flow

### 2.1 Discovery

Discover the partner resource and authorization server endpoints dynamically from the target Ludy deployment:

```bash
export LUDY_BASE_URL="https://api.example.com"

# 1. RFC 9728 Protected Resource Metadata
curl -sS "$LUDY_BASE_URL/.well-known/oauth-protected-resource/partner"

# 2. RFC 8414 Authorization Server Metadata
curl -sS "$LUDY_BASE_URL/.well-known/oauth-authorization-server"
```

`/.well-known/oauth-protected-resource/partner` returns:

```json
{
  "resource": "https://api.example.com/partner/v1",
  "authorization_servers": ["https://api.example.com"],
  "scopes_supported": [
    "finance:partner:read",
    "finance:partner:dossier",
    "finance:partner:doc-request",
    "finance:partner:propose"
  ],
  "bearer_methods_supported": ["header"],
  "resource_name": "Ludy Accounting Partner Connect"
}
```

### 2.2 Client Registration (CIMD or DCR)

Ludy accepts public OAuth 2.1 clients only (`token_endpoint_auth_method: "none"`, mandatory PKCE `S256`). Redirect URIs must be exact `https://` URLs with no wildcards and no userinfo (plain `http://` is permitted only on loopback hosts for native clients).

- **Preferred:** OAuth Client ID Metadata Documents (CIMD `draft-02`), where `client_id` is a public `https://` metadata URL on your domain (for example `https://partner.example.com/oauth/client-metadata.json`). Ludy fetches metadata through an SSRF-hardened client that blocks loopback, link-local, and RFC 1918 addresses.
- **Fallback:** Dynamic Client Registration (`POST {baseUrl}/oauth/register`, RFC 7591):

```bash
curl -sS -X POST "$LUDY_BASE_URL/oauth/register" \
  -H "Content-Type: application/json" \
  --data-raw '{
    "client_name": "Example Accounting Partner",
    "redirect_uris": ["https://partner.example.com/oauth/ludy/callback"],
    "application_type": "web",
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"],
    "response_types": ["code"]
  }'
```

### 2.3 Authorization Request (PKCE `S256` + RFC 8707 `resource`)

Generate a cryptographically random `code_verifier` (43 to 128 URL-safe characters), compute `code_challenge = BASE64URL(SHA256(code_verifier))`, and redirect the user's browser to `{baseUrl}/oauth/authorize`:

```text
GET https://api.example.com/oauth/authorize
  ?client_id=<your_client_id>
  &response_type=code
  &redirect_uri=https%3A%2F%2Fpartner.example.com%2Foauth%2Fludy%2Fcallback
  &scope=finance%3Apartner%3Aread%20finance%3Apartner%3Adossier%20finance%3Apartner%3Adoc-request%20finance%3Apartner%3Apropose
  &resource=https%3A%2F%2Fapi.example.com%2Fpartner%2Fv1
  &code_challenge=<s256_challenge>
  &code_challenge_method=S256
  &state=<opaque_csrf_state>
```

On the first-party Ludy consent screen, an organization `owner` or `admin`:
- selects the single organization to connect,
- approves the requested partner scopes (`finance:partner:read` is always required as the baseline scope), and
- selects the grant lifetime:
  - **`30d` (30-day review):** sets a concrete UTC `expires_at` 30 days from consent; all requests and token refreshes fail automatically once expired.
  - **`continuous`:** sets `expires_at = null`; remains active until revoked by the organization or partner.

### 2.4 Token Exchange and Refresh Rotation

Exchange the 60-second authorization code at `POST {baseUrl}/oauth/token`:

```bash
curl -sS -X POST "$LUDY_BASE_URL/oauth/token" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=<authorization_code>" \
  --data-urlencode "redirect_uri=https://partner.example.com/oauth/ludy/callback" \
  --data-urlencode "code_verifier=<code_verifier>" \
  --data-urlencode "client_id=<your_client_id>" \
  --data-urlencode "resource=$LUDY_BASE_URL/partner/v1"
```

Token characteristics:
- **Access token:** RFC 9068 JWT (`typ: "at+jwt"`, `alg: "ES256"`, TTL `600` seconds / 10 minutes), `aud = "{baseUrl}/partner/v1"`, custom claims `ludy_grant` (grant UUID) and `ludy_org` (organization UUID).
- **Refresh token:** 30-day TTL, **single-use rotating**. Every refresh call returns a new refresh token. Reusing a previously rotated refresh token triggers reuse detection and invalidates the grant's tokens. Always persist the newly returned `refresh_token` atomically before releasing any concurrent refresh lock.

To refresh an expired access token:

```bash
curl -sS -X POST "$LUDY_BASE_URL/oauth/token" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "grant_type=refresh_token" \
  --data-urlencode "refresh_token=<current_refresh_token>" \
  --data-urlencode "client_id=<your_client_id>" \
  --data-urlencode "resource=$LUDY_BASE_URL/partner/v1"
```

### 2.5 Revocation

Either side can terminate access immediately:
- **Organization side:** Click **Revoke** in Ludy under **Settings -> Accounting Partner** (`revoked_at = now()`). Even an unexpired 10-minute access token is rejected on the very next `/partner/v1/*` request with `401 invalid_token`.
- **Partner side:** Call RFC 7009 `POST {baseUrl}/oauth/revoke` with `token=<current_refresh_token>`, `token_type_hint=refresh_token`, and `client_id`. (Send the refresh token rather than the ES256 JWT access token; revoking the refresh token terminates the grant.)

---

## 3. Scopes and Endpoint Matrix (12 Routes)

| Method and Path | Required Scope | Success Status | Idempotency | Purpose |
| --- | --- | --- | --- | --- |
| `GET /partner/v1/org` | `finance:partner:read` | `200` | N/A | Connected org profile, tax code, currency, and accounting regime |
| `GET /partner/v1/ledger/trial-balance` | `finance:partner:read` | `200` | N/A | Opening, movement, and closing balances for `fromDate..toDate` |
| `GET /partner/v1/vouchers` | `finance:partner:read` | `200` | N/A | Paginated sales invoices, purchase bills, cash vouchers, and journal vouchers |
| `GET /partner/v1/bank-lines` | `finance:partner:read` | `200` | N/A | Paginated bank statement lines with reconciliation state and matched voucher IDs |
| `GET /partner/v1/tax/snapshots` | `finance:partner:read` | `200` | N/A | Paginated confirmed VAT and CIT summary snapshots |
| `GET /partner/v1/sync/delta` | `finance:partner:read` | `200` | N/A | Commit-safe ascending incremental change feed |
| `GET /partner/v1/dossiers` | `finance:partner:dossier` | `200` | N/A | Paginated tax-audit dossier and period archive readiness snapshots |
| `GET /partner/v1/document-requests` | `finance:partner:doc-request` | `200` | N/A | Paginated missing-document requests |
| `POST /partner/v1/document-requests` | `finance:partner:doc-request` | `201` | Body `idempotencyKey` | Create a draft Wave 6A missing-document request for 1 to 50 bank lines |
| `POST /partner/v1/proposals/journal` | `finance:partner:propose` | `201` | Body `idempotencyKey` | Queue a draft balanced journal voucher proposal for human approval |
| `POST /partner/v1/proposals/reconciliation` | `finance:partner:propose` | `201` | Body `idempotencyKey` | Queue a draft bank-line-to-voucher match proposal for human approval |
| `GET /partner/v1/proposals` | `finance:partner:propose` | `200` | N/A | List proposals submitted by the calling partner `clientId` |

---

## 4. Incremental Delta Sync (`GET /partner/v1/sync/delta`)

Use `GET /partner/v1/sync/delta` instead of re-scanning full tables on every sync cycle:

- **Commit-safe ordering:** Events are ordered strictly ascending by Postgres transaction visibility (`row_xid ASC, entityType ASC, changeType ASC, entityId ASC`) and filtered strictly below `pg_snapshot_xmin`. Long-running transactions that started before your poll and commit afterward will appear on a subsequent poll and are never skipped.
- **Entity types emitted:** `voucher`, `bank_line`, `document_request`, and `proposal_decision` (filtered to proposals submitted by your `clientId`).
- **Change types:** `created`, `updated`, `voided`.
- **Opaque cursors:** Never parse or construct cursors manually. Pass `nextCursor` while `hasMore` is `true`. When `hasMore` is `false`, persist the last event's `cursor` (`events[events.length - 1].cursor`) as your checkpoint for the next scheduled poll; if `events` is empty, keep your previously saved cursor unchanged.
- **Invalid cursor:** Passing a corrupted cursor returns `400 INVALID_CURSOR`.
- **Page size:** `limit` accepts `1` to `100` (default `50`). All other paginated list endpoints (`/vouchers`, `/bank-lines`, `/tax/snapshots`, `/dossiers`, `/document-requests`, `/proposals`) use the same `limit` range (`1..100`, default `50`) and opaque `cursor` / `nextCursor` / `hasMore` envelope, ordered newest-first (`DESC`).

---

## 5. Idempotency, Rate Limits, Security Headers, and Errors

### 5.1 Idempotency on `POST` Routes

All three `POST` routes (`POST /partner/v1/document-requests`, `POST /partner/v1/proposals/journal`, `POST /partner/v1/proposals/reconciliation`) require a non-empty `idempotencyKey` field (1 to 128 characters) **inside the JSON request body** (unlike some APIs, `/partner/v1/*` does not read an `Idempotency-Key` HTTP header).

- Ludy scopes the key server-side to `partner:${grantId}:${endpoint}:${idempotencyKey}` and executes the command through `Runtime.execute()`.
- Retrying the exact same request body with the same `idempotencyKey` after a network timeout safely replays the original creation result instead of creating duplicates.
- Reusing an existing `idempotencyKey` with a different request payload fails with `422 IDEMPOTENCY_MISMATCH`.

### 5.2 Rate Limits and Request Body Limit

| Limit | Value | HTTP Status | Error Code |
| --- | --- | --- | --- |
| Max JSON request body (`POST` routes) | `64 KiB` (65,536 bytes) | `413` | `payload_too_large` |
| Edge per-IP rate limit | `120 requests / minute` | `429` | `too_many_requests` |
| Edge per-partner-grant rate limit | `60 requests / minute` | `429` | `too_many_requests` |

Every `429` response includes a `Retry-After` header (integer seconds). Back off for at least `Retry-After` seconds with jitter before retrying.

### 5.3 Response Security Headers

Every `/partner/v1/*` response includes:

- `Cache-Control: no-store`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`

### 5.4 Error Envelope

All errors return JSON with `error` and `error_description`:

```json
{
  "error": "insufficient_scope",
  "error_description": "Missing required scope: finance:partner:propose"
}
```

Common status codes:
- `400`: `invalid_request` (bad query/body or malformed JSON) or `INVALID_CURSOR`
- `401`: `invalid_token` (missing/expired/wrong-`aud`/revoked token; includes `WWW-Authenticate: Bearer resource_metadata="...", error="invalid_token"`)
- `403`: `insufficient_scope` (includes `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`), `finance_app_disabled`, or `LEGAL_ENTITY_NOT_ALLOWED`
- `404`: `ORG_NOT_FOUND`, `BANK_LINE_NOT_FOUND`, `VOUCHER_NOT_FOUND`
- `409`: `DOCUMENT_REQUEST_CONFLICT`, `BANK_LINE_MATCHED`, `BANK_LINE_PROPOSED`, `VOUCHER_ALREADY_LINKED`, `CONFLICT`, `RETRY`
- `413`: `payload_too_large`
- `422`: `IDEMPOTENCY_MISMATCH`, `LEGAL_ENTITY_REQUIRED`, `CURRENCY_MISMATCH`, `PERIOD_LOCKED`, `JOURNAL_VOUCHER_INVALID`, `ACCOUNT_INACTIVE`, `AMOUNT_SCALE`, `VALIDATION`, `DOCUMENT_REQUEST_BANK_LINE_INVALID`, `VOUCHER_TYPE_MISMATCH`, `BANK_ACCOUNT_MISMATCH`, `VOUCHER_DATE_OUT_OF_WINDOW`, `AMOUNT_MISMATCH`, `INVALID_AMOUNT`
- `429`: `too_many_requests` (with `Retry-After`)
- `500`: `audit_failed` or `INTERNAL`
- `503`: `temporarily_unavailable`

---

## 6. Runnable Examples

### 6.1 cURL: Read Profile, Poll Delta, and Submit a Journal Proposal

```bash
export LUDY_BASE_URL="https://api.example.com"
export PARTNER_ACCESS_TOKEN="replace_with_es256_access_token"

# 1. Inspect connected organization profile
curl -sS "$LUDY_BASE_URL/partner/v1/org" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 2. Fetch trial balance for Q1 2026
curl -sS "$LUDY_BASE_URL/partner/v1/ledger/trial-balance?fromDate=2026-01-01&toDate=2026-03-31" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 3. Poll incremental delta events
curl -sS "$LUDY_BASE_URL/partner/v1/sync/delta?limit=50" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 4. Submit a balanced draft journal proposal to the Approval Queue
curl -sS -X POST "$LUDY_BASE_URL/partner/v1/proposals/journal" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  --data-raw '{
    "idempotencyKey": "accrual-2026-03-001",
    "entryDate": "2026-03-31",
    "currency": "VND",
    "description": "Accrue March office utilities",
    "referenceCode": "ACC-2026-03",
    "lines": [
      { "lineNo": 1, "accountCode": "6422", "debit": "2500000", "credit": "0", "memo": "Utilities expense" },
      { "lineNo": 2, "accountCode": "335", "debit": "0", "credit": "2500000", "memo": "Accrued payable" }
    ]
  }'
```

### 6.2 TypeScript: Incremental Delta Sync Loop with 429 Backoff

```ts
interface DeltaEvent {
  cursor: string;
  entityType: 'voucher' | 'bank_line' | 'document_request' | 'proposal_decision';
  entityId: string;
  changeType: 'created' | 'updated' | 'voided';
  occurredAt: string;
}

interface DeltaResponse {
  events: DeltaEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function syncPartnerDelta(
  baseUrl: string,
  accessToken: string,
  initialCursor: string | null,
  onEvent: (event: DeltaEvent) => Promise<void>,
): Promise<string | null> {
  const origin = baseUrl.replace(/\/+$/, '');
  let cursor = initialCursor;

  for (;;) {
    const url = new URL(`${origin}/partner/v1/sync/delta`);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 429) {
      const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '5', 10);
      await new Promise((r) => setTimeout(r, Math.max(1, retryAfter) * 1000));
      continue;
    }

    if (!res.ok) {
      const err = (await res.json()) as { error: string; error_description: string };
      throw new Error(`Partner API ${res.status} (${err.error}): ${err.error_description}`);
    }

    const page = (await res.json()) as DeltaResponse;
    for (const event of page.events) {
      await onEvent(event);
      cursor = event.cursor;
    }

    if (!page.hasMore) {
      return cursor;
    }
    cursor = page.nextCursor ?? cursor;
  }
}
```
