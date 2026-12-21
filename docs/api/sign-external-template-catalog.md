# eSign External Template Catalog Open API Specification

Ludy eSign supports an **opt-in, open-standard External Template Catalog Adapter** so any organization can connect an external HTTPS legal template catalog (for example `luat.app` or an internal Vietnamese legal library) to browse and import blank contract templates + `{{variable}}` schemas into their Ludy `ludy_sign.template` library.

## Privacy & Self-Host Guarantees

- **Disabled by default (`$0` self-host):** A fresh `docker compose up` instance makes zero outbound network calls and hardcodes zero third-party or cloud URLs.
- **Zero customer or contract data leaves Ludy:** Ludy only sends catalog search queries (`q`, `category`) and opaque template IDs (`id`). No organization ID, user ID, signer PII, or contract content is ever transmitted outbound.
- **Blank templates only:** Imported templates are rendered deterministically inside Ludy into A4 PDF files with embedded Vietnamese fonts and stored in the organization's own tenant storage (`ludy_sign.template`).

## Transport & Security Requirements

Every external catalog server MUST satisfy the following requirements enforced by Ludy's SSRF-safe `egressFetch`:

| Requirement | Rule |
| --- | --- |
| Protocol | `https://` only (plain `http://` is rejected) |
| Port | Default HTTPS port `443` only |
| Network | Publicly routable IP address only (loopback, RFC 1918 private networks, link-local / cloud metadata IPs are blocked) |
| Redirects | `0` redirects allowed (`3xx` responses are rejected) |
| URL format | No embedded userinfo (`user:pass@`), no query string, no fragment on `baseUrl` |
| Authentication | Optional static bearer token sent as `Authorization: Bearer <apiKey>` (encrypted at rest inside Ludy via `CredentialBroker`) |
| Timeout & size | 10 seconds timeout, 512 KB maximum JSON response body |

---

## Endpoint 1: List / Search Blank Templates

```http
GET {baseUrl}/templates?q={query}&category={category}
Accept: application/json
Authorization: Bearer <optional-api-key>
```

### Query Parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `q` | `string` (max 120 chars) | No | Keyword search query entered by the user |
| `category` | `string` (max 80 chars) | No | Optional category filter (for example `employment`, `service`, `nda`) |

### Response (`200 OK`, `application/json`)

Return either a JSON object `{ "items": [...] }` (recommended) or a top-level JSON array `[...]`, with at most **50 items**.

```json
{
  "items": [
    {
      "id": "vn-service-contract-2026",
      "title": "Hợp đồng cung cấp dịch vụ (Chuẩn B2B)",
      "category": "service",
      "description": "Mẫu hợp đồng dịch vụ tiêu chuẩn giữa hai doanh nghiệp tại Việt Nam.",
      "variableCount": 4,
      "updatedAt": "2026-12-01T00:00:00Z"
    }
  ]
}
```

### Item Summary Fields

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Matches `^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$` (`.` and `..` rejected) |
| `title` | `string` | Yes | 1..300 chars |
| `category` | `string \| null` | No | Max 120 chars |
| `description` | `string \| null` | No | Max 2000 chars |
| `variableCount` | `integer` | No | 0..40 |
| `updatedAt` | `string \| null` | No | ISO-8601 timestamp (max 64 chars) |

---

## Endpoint 2: Fetch Blank Template Detail

```http
GET {baseUrl}/templates/{id}
Accept: application/json
Authorization: Bearer <optional-api-key>
```

### Path Parameters

| Parameter | Type | Constraints |
| --- | --- | --- |
| `id` | `string` | Matches `^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$` (URL-encoded; `.` and `..` rejected) |

### Response (`200 OK`, `application/json`)

```json
{
  "id": "vn-service-contract-2026",
  "title": "Hợp đồng cung cấp dịch vụ (Chuẩn B2B)",
  "category": "service",
  "description": "Mẫu hợp đồng dịch vụ tiêu chuẩn kèm biến điền nhanh.",
  "bodyText": "CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM\nĐộc lập - Tự do - Hạnh phúc\n\nHỢP ĐỒNG CUNG CẤP DỊCH VỤ\n\nBên A (Bên sử dụng dịch vụ): {{party_a_name}} (MST: {{party_a_tax_code}})\nBên B (Bên cung cấp dịch vụ): {{party_b_name}}\n\nĐiều 1. Phạm vi dịch vụ\nBên B cung cấp dịch vụ theo mô tả công việc với tổng giá trị {{contract_value}} VNĐ.\n\nĐiều 2. Hiệu lực\nHợp đồng có hiệu lực kể từ ngày {{effective_date}}.",
  "variables": [
    { "key": "party_a_name", "label": "Tên công ty Bên A", "type": "text", "required": true },
    { "key": "party_a_tax_code", "label": "Mã số thuế Bên A", "type": "text", "required": true },
    { "key": "party_b_name", "label": "Tên công ty Bên B", "type": "text", "required": true },
    { "key": "contract_value", "label": "Giá trị hợp đồng (VNĐ)", "type": "money", "required": true },
    { "key": "effective_date", "label": "Ngày hiệu lực", "type": "date", "required": true }
  ],
  "defaultFields": [
    {
      "roleKey": "r1",
      "fieldType": "signature",
      "label": "Chữ ký Bên A",
      "required": true
    },
    {
      "roleKey": "r2",
      "fieldType": "signature",
      "label": "Chữ ký Bên B",
      "required": true
    }
  ]
}
```

### Detail Schema

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Matches `^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$` (`.` and `..` rejected) |
| `title` | `string` | Yes | 1..300 chars |
| `category` | `string \| null` | No | Max 120 chars |
| `description` | `string \| null` | No | Max 2000 chars |
| `bodyText` | `string` | Yes | Plain UTF-8 text (newlines `\n` separate paragraphs), 1..100,000 chars. May embed `{{variable_key}}` placeholders. |
| `variables` | `Variable[]` | No | Max 40 items. Each item: `{ key, label, type, required }`. |
| `defaultFields` | `DefaultField[]` | No | Max 100 items. When omitted or empty, Ludy automatically places two-column signature and date fields for `r1` (Bên A) and `r2` (Bên B) on the final page. |

#### `Variable` Object

| Field | Type | Constraints |
| --- | --- | --- |
| `key` | `string` | Matches `^[a-z][a-z0-9_]{0,63}(\.[a-z0-9_]{1,32})?$` (lowercase snake_case, optional dot segment) |
| `label` | `string` | 1..120 chars |
| `type` | `enum` | `text` \| `date` \| `number` \| `money` \| `email` \| `phone` \| `textarea` (default `text`) |
| `required` | `boolean` | Default `false` |

#### `DefaultField` Object

| Field | Type | Constraints |
| --- | --- | --- |
| `roleKey` | `enum` | `r1` \| `r2` \| `r3` \| `r4` (default `r1`) |
| `fieldType` | `enum` | `signature` \| `initials` \| `date` \| `text` \| `checkbox` (default `signature`) |
| `pageNumber` | `integer` | Optional 1-based page number (defaults to final page) |
| `xNorm`, `yNorm` | `number` | Optional normalized top-left coordinates (`0..0.99`) |
| `wNorm`, `hNorm` | `number` | Optional normalized width/height (`0.01..1`) |
| `label` | `string` | Optional field label (max 120 chars) |
| `required` | `boolean` | Default `true` |

## Error Handling

- `401` / `403`: Ludy reports an API key authentication error to the user without leaking the key.
- `404` on `/templates/{id}`: Ludy reports that the template was not found on the external catalog.
- Non-`2xx`, invalid JSON, schema mismatch, or response > 512 KB: Ludy fails closed and does not create a partial template.
