# Hướng dẫn tích hợp Ludy Accounting Partner Connect (`/partner/v1/*`)

Tài liệu này hướng dẫn các phần mềm kế toán, đại lý thuế và công ty dịch vụ kế toán kết nối hai chiều với mọi bản triển khai Ludy (cloud hoặc tự vận hành) qua giao thức OAuth 2.1 Authorization Code + PKCE (`S256`) và REST API `/partner/v1/*` ([ADR-0070](../adr/0070-accounting-partner-connect.vi.md)).

- Đặc tả máy đọc được: [partner-api-v1.openapi.yaml](./partner-api-v1.openapi.yaml) (OpenAPI 3.1.0)
- Bản tiếng Anh: [partner-connect.md](./partner-connect.md)

Mọi ví dụ dưới đây dùng tên miền mẫu trung lập (`https://api.example.com` cho máy chủ Ludy và `https://partner.example.com` cho ứng dụng của đối tác).

---

## 1. Kiến trúc và ranh giới bảo mật

1. **Gắn chặt một tổ chức (`orgId`) cho mỗi lần cấp quyền:** Mỗi `partner_grant` chỉ đại diện cho đúng một tổ chức Ludy và được chấp thuận bởi một thành viên có quyền `owner` hoặc `admin`.
2. **Cách ly tuyệt đối đối tượng nhận token (`aud`, RFC 8707):** Access token của đối tác mang `aud = {baseUrl}/partner/v1`. Token này bị từ chối ở `/mcp` và `/api`; ngược lại token MCP hay JWT phiên trình duyệt bị từ chối ở `/partner/v1/*`. Một yêu cầu cấp quyền không được trộn lẫn scope MCP và scope đối tác.
3. **Không ghi thẳng vào sổ cái:** Các scope ghi (`finance:partner:doc-request`, `finance:partner:propose`) chỉ chạy qua `Runtime.execute()` và chỉ tạo được yêu cầu bổ sung chứng từ (Wave 6A) hoặc đề xuất nháp (`status: pending_approval`) trong Hàng chờ phê duyệt. Con người có thẩm quyền trong tổ chức bắt buộc phải duyệt trước khi phát sinh bút toán hay đối chiếu ngân hàng.
4. **Kiểm tra trực tiếp và thu hồi tức thì:** Mỗi lời gọi `/partner/v1/*` đều kiểm tra chữ ký JWT ES256 và đối chiếu trực tiếp bản ghi `partner_grant` trong Postgres. Khi tổ chức bấm thu hồi, ngay cả access token chưa hết hạn 10 phút cũng bị từ chối ngay ở yêu cầu tiếp theo.
5. **Nhật ký kiểm toán đồng bộ (fail-closed):** Mọi lời gọi đã xác thực tới `/partner/v1/*` đều phải ghi xong một dòng chỉ-thêm (`append-only`) vào `ludy_finance.partner_access_audit` trước khi trả phản hồi HTTP. Nếu ghi nhật ký lỗi, API trả `500 audit_failed`.
6. **Số tiền là chuỗi thập phân:** Mọi trường tiền tệ đều dùng chuỗi thập phân (ví dụ `"15000000"` hoặc `"1250.50"`), tuyệt đối không dùng kiểu số dấu phẩy động JSON.

---

## 2. Luồng xác thực OAuth 2.1

### 2.1 Khám phá siêu dữ liệu (Discovery)

```bash
export LUDY_BASE_URL="https://api.example.com"

# 1. RFC 9728 Protected Resource Metadata
curl -sS "$LUDY_BASE_URL/.well-known/oauth-protected-resource/partner"

# 2. RFC 8414 Authorization Server Metadata
curl -sS "$LUDY_BASE_URL/.well-known/oauth-authorization-server"
```

Endpoint `/.well-known/oauth-protected-resource/partner` trả về `resource` (`{baseUrl}/partner/v1`), `authorization_servers`, và danh sách 4 scope hợp lệ (`finance:partner:read`, `finance:partner:dossier`, `finance:partner:doc-request`, `finance:partner:propose`).

### 2.2 Đăng ký ứng dụng (CIMD hoặc DCR)

Ludy chỉ nhận public client OAuth 2.1 (`token_endpoint_auth_method: "none"`, bắt buộc PKCE `S256`). `redirect_uri` phải là URL `https://` chính xác (không wildcard, không chứa userinfo; `http://` chỉ cho phép trên loopback đối với ứng dụng native).

- **Ưu tiên:** OAuth Client ID Metadata Documents (CIMD `draft-02`), trong đó `client_id` là URL `https://` công khai của đối tác (ví dụ `https://partner.example.com/oauth/client-metadata.json`). Máy chủ Ludy áp dụng bộ lọc chống SSRF, chặn địa chỉ loopback, link-local và dải IP nội bộ RFC 1918.
- **Dự phòng:** Dynamic Client Registration (`POST {baseUrl}/oauth/register`, RFC 7591):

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

### 2.3 Điều hướng cấp quyền (PKCE `S256` + `resource`)

Tạo `code_verifier` ngẫu nhiên (43 đến 128 ký tự URL-safe), tính `code_challenge = BASE64URL(SHA256(code_verifier))`, rồi chuyển trình duyệt người dùng tới `{baseUrl}/oauth/authorize` kèm tham số bắt buộc `resource={baseUrl}/partner/v1`, `code_challenge_method=S256`, `scope`, và `state`.

Trên màn hình xác nhận của Ludy, `owner` hoặc `admin` sẽ:
- chọn đúng 1 tổ chức để kết nối,
- duyệt các scope cần cấp (luôn bao gồm `finance:partner:read`), và
- chọn thời hạn cấp quyền:
  - **`30d` (rà soát 30 ngày):** tự động hết hạn sau 30 ngày (`expires_at` cố định theo UTC).
  - **`continuous` (liên tục):** không tự hết hạn (`expires_at = null`), duy trì cho tới khi bị thu hồi.

### 2.4 Đổi mã lấy token và xoay vòng refresh token

Đổi authorization code (sống 60 giây) tại `POST {baseUrl}/oauth/token` với `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`, `client_id`, và `resource={baseUrl}/partner/v1`.

- **Access token:** JWT chuẩn RFC 9068 (`typ: "at+jwt"`, `alg: "ES256"`, hạn `600` giây / 10 phút), `aud = "{baseUrl}/partner/v1"`, kèm claim `ludy_grant` và `ludy_org`.
- **Refresh token:** Hạn 30 ngày, **xoay vòng một lần dùng** (rotating). Mỗi lần làm mới đều trả về `refresh_token` mới. Nếu tái sử dụng refresh token cũ đã xoay vòng, hệ thống phát hiện tái sử dụng và vô hiệu hóa toàn bộ token của lần cấp quyền đó.

### 2.5 Thu hồi quyền truy cập

- **Phía tổ chức:** Bấm **Thu hồi** trong Ludy tại **Cài đặt -> Đối tác kế toán**. Quyền mất hiệu lực ngay lập tức ở lần gọi kế tiếp (`401 invalid_token`).
- **Phía đối tác:** Gọi RFC 7009 `POST {baseUrl}/oauth/revoke` kèm `token=<current_refresh_token>`, `token_type_hint=refresh_token`, và `client_id` (truyền refresh token thay vì JWT access token; thu hồi refresh token sẽ chấm dứt toàn bộ grant).

---

## 3. Danh sách 12 Endpoint `/partner/v1/*`

| Phương thức và đường dẫn | Scope bắt buộc | Mã thành công | Chống trùng lặp | Chức năng |
| --- | --- | --- | --- | --- |
| `GET /partner/v1/org` | `finance:partner:read` | `200` | Không | Hồ sơ tổ chức, mã số thuế, tiền tệ hạch toán và chế độ kế toán |
| `GET /partner/v1/ledger/trial-balance` | `finance:partner:read` | `200` | Không | Bảng cân đối tài khoản (đầu kỳ, phát sinh, cuối kỳ) theo khoảng ngày |
| `GET /partner/v1/vouchers` | `finance:partner:read` | `200` | Không | Danh sách hóa đơn bán/mua, phiếu thu/chi và chứng từ nghiệp vụ khác |
| `GET /partner/v1/bank-lines` | `finance:partner:read` | `200` | Không | Dòng sao kê ngân hàng kèm trạng thái đối chiếu và mã chứng từ đã khớp |
| `GET /partner/v1/tax/snapshots` | `finance:partner:read` | `200` | Không | Ảnh chụp tổng hợp thuế GTGT (`vat`) và TNDN (`cit`) đã xác nhận |
| `GET /partner/v1/sync/delta` | `finance:partner:read` | `200` | Không | Luồng thay đổi tăng dần theo con trỏ an toàn giao dịch |
| `GET /partner/v1/dossiers` | `finance:partner:dossier` | `200` | Không | Trạng thái sẵn sàng của hồ sơ thanh tra thuế và lưu trữ kỳ |
| `GET /partner/v1/document-requests` | `finance:partner:doc-request` | `200` | Không | Danh sách yêu cầu bổ sung chứng từ thiếu |
| `POST /partner/v1/document-requests` | `finance:partner:doc-request` | `201` | Trường `idempotencyKey` trong body | Tạo yêu cầu bổ sung chứng từ nháp cho 1 đến 50 dòng sao kê |
| `POST /partner/v1/proposals/journal` | `finance:partner:propose` | `201` | Trường `idempotencyKey` trong body | Gửi đề xuất bút toán cân đối vào Hàng chờ phê duyệt |
| `POST /partner/v1/proposals/reconciliation` | `finance:partner:propose` | `201` | Trường `idempotencyKey` trong body | Gửi đề xuất khớp sao kê ngân hàng vào Hàng chờ phê duyệt |
| `GET /partner/v1/proposals` | `finance:partner:propose` | `200` | Không | Xem trạng thái phê duyệt các đề xuất do `clientId` của đối tác gửi |

---

## 4. Đồng bộ tăng dần bằng con trỏ (`GET /partner/v1/sync/delta`)

- **Thứ tự an toàn theo giao dịch (commit-safe):** Sự kiện được sắp xếp tăng dần theo mã giao dịch Postgres (`row_xid ASC, entityType ASC, changeType ASC, entityId ASC`) và chỉ trả về các giao dịch đã hoàn tất trước `pg_snapshot_xmin`. Nhờ vậy, các giao dịch chạy dài đang mở lúc đồng bộ sẽ không bao giờ bị bỏ sót.
- **Loại thực thể:** `voucher`, `bank_line`, `document_request`, và `proposal_decision` (chỉ gồm đề xuất thuộc `clientId` đang gọi).
- **Cách lưu con trỏ:** Coi `cursor` và `nextCursor` là chuỗi base64url mờ (không tự giải mã hay tự ghép). Lặp với `nextCursor` khi `hasMore === true`. Khi `hasMore === false`, lưu lại `cursor` của phần tử cuối cùng trong mảng `events` làm mốc cho chu kỳ đồng bộ kế tiếp; nếu `events` rỗng, giữ nguyên con trỏ đã lưu trước đó.
- **Phân trang:** Tham số `limit` từ `1` đến `100` (mặc định `50`). Nếu gửi con trỏ lỗi định dạng, API trả về `400 INVALID_CURSOR`.

---

## 5. Chống trùng lặp, giới hạn tần suất và định dạng lỗi

### 5.1 Chống trùng lặp (`idempotencyKey`) trên các route `POST`

Cả 3 route `POST` đều bắt buộc truyền `idempotencyKey` (1 đến 128 ký tự) **ngay trong JSON body** (API `/partner/v1/*` không đọc header HTTP `Idempotency-Key`). Máy chủ tự gắn phạm vi `partner:${grantId}:${endpoint}:${idempotencyKey}` qua `Runtime.execute()`:
- Gửi lại đúng payload với cùng `idempotencyKey` khi rớt mạng sẽ trả lại kết quả cũ an toàn, không tạo bản ghi trùng.
- Dùng lại `idempotencyKey` với nội dung payload khác sẽ trả về lỗi `422 IDEMPOTENCY_MISMATCH`.

### 5.2 Giới hạn tần suất và kích thước body

| Giới hạn | Mức áp dụng | Mã HTTP | Mã lỗi |
| --- | --- | --- | --- |
| Kích thước JSON body tối đa (`POST`) | `64 KiB` (65.536 byte) | `413` | `payload_too_large` |
| Giới hạn theo địa chỉ IP | `120 yêu cầu / phút` | `429` | `too_many_requests` |
| Giới hạn theo mỗi `partner_grant` | `60 yêu cầu / phút` | `429` | `too_many_requests` |

Mọi phản hồi `429` đều kèm header `Retry-After` (tính bằng giây). Mọi phản hồi `/partner/v1/*` đều gắn header bảo mật `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, và `Referrer-Policy: no-referrer`.

### 5.3 Định dạng lỗi chuẩn

```json
{
  "error": "invalid_token",
  "error_description": "Partner grant is revoked, expired, or no longer valid"
}
```

Các mã HTTP thường gặp:
- `400`: `invalid_request` hoặc `INVALID_CURSOR`
- `401`: `invalid_token` (kèm header `WWW-Authenticate` trỏ tới `/.well-known/oauth-protected-resource/partner`)
- `403`: `insufficient_scope` (kèm header `WWW-Authenticate` nêu rõ scope bị thiếu), `finance_app_disabled`, hoặc `LEGAL_ENTITY_NOT_ALLOWED`
- `404`: `ORG_NOT_FOUND`, `BANK_LINE_NOT_FOUND`, `VOUCHER_NOT_FOUND`
- `409`: `DOCUMENT_REQUEST_CONFLICT`, `BANK_LINE_MATCHED`, `BANK_LINE_PROPOSED`, `VOUCHER_ALREADY_LINKED`, `CONFLICT`, `RETRY`
- `413`: `payload_too_large`
- `422`: `IDEMPOTENCY_MISMATCH`, `LEGAL_ENTITY_REQUIRED`, `CURRENCY_MISMATCH`, `PERIOD_LOCKED`, `JOURNAL_VOUCHER_INVALID`, `ACCOUNT_INACTIVE`, `AMOUNT_SCALE`, `VALIDATION`, `DOCUMENT_REQUEST_BANK_LINE_INVALID`, `VOUCHER_TYPE_MISMATCH`, `BANK_ACCOUNT_MISMATCH`, `VOUCHER_DATE_OUT_OF_WINDOW`, `AMOUNT_MISMATCH`, `INVALID_AMOUNT`
- `429`: `too_many_requests`
- `500`: `audit_failed` hoặc `INTERNAL`
- `503`: `temporarily_unavailable`

---

## 6. Ví dụ gọi nhanh bằng cURL

```bash
export LUDY_BASE_URL="https://api.example.com"
export PARTNER_ACCESS_TOKEN="replace_with_es256_access_token"

# 1. Lấy hồ sơ kế toán của tổ chức đã kết nối
curl -sS "$LUDY_BASE_URL/partner/v1/org" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 2. Lấy bảng cân đối tài khoản quý 1/2026
curl -sS "$LUDY_BASE_URL/partner/v1/ledger/trial-balance?fromDate=2026-01-01&toDate=2026-03-31" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 3. Kéo sự kiện thay đổi tăng dần
curl -sS "$LUDY_BASE_URL/partner/v1/sync/delta?limit=50" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN"

# 4. Tạo yêu cầu bổ sung chứng từ cho các dòng sao kê chưa khớp
curl -sS -X POST "$LUDY_BASE_URL/partner/v1/document-requests" \
  -H "Authorization: Bearer $PARTNER_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  --data-raw '{
    "idempotencyKey": "doc-req-2026-03-01",
    "legalEntityId": "00000000-0000-4000-8000-000000000001",
    "bankLineIds": ["00000000-0000-4000-8000-000000000002"],
    "recipientName": "Nguyen Van A",
    "dueDate": "2026-04-05",
    "note": "Bo sung hoa don cho giao dich chuyen khoan ngay 2026-03-28"
  }'
```
