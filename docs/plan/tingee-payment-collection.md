# Tingee Payment Collection and Virtual Accounts (VA) Foundation

Status: Slice 1 (Issue #9532)
License: AGPL-3.0-only

## 1. Purpose and Scope

Vietnamese SMEs collect customer payments via VietQR, hosted payment links, and dedicated Virtual Accounts (VA) per customer or invoice. This foundation adds a clean-room, pluggable, **strictly collection-only** payment collection subsystem to Ludy (`packages/payment-collection`, `modules/finance`, and `apps/kernel`).

### Hard Boundaries

1. **Collection-only (inbound money only):** Zero disbursement, payout, transfer, direct-debit, or refund endpoints exist anywhere in `packages/payment-collection`. A source-inspection invariant test scans every file under `packages/payment-collection/src/**` and fails CI if any forbidden term appears.
2. **Read-only bank feed stays untouched:** `packages/bank-feed/src/tingee.ts` (ADR-0039) remains strictly read-only and unmodified. `packages/payment-collection` is a separate package with its own adapter, host allowlist, and error types.
3. **Zero DOS-only dependencies:** Runs locally with `docker compose up` using the built-in offline `sandbox` provider with zero external accounts or credentials.
4. **Human-in-the-loop ledger posting:** Incoming verified webhooks update payment collection intent tracking status and create a `pending` receipt-voucher **proposal** (`ludy_kernel.proposal`). Webhooks never post rows to `ludy_finance.journal_entry` or `ludy_finance.journal_line` without human approval.
5. **Money precision:** All amounts are stored as `NUMERIC(19, 4) CHECK (amount > 0)` in PostgreSQL and manipulated exclusively as decimal strings via `decimal.js` (`@ludy/l10n-vn`), never JS floating-point numbers.

## 2. Tingee Open API Contracts

All outbound Tingee HTTP calls pass through a caller-supplied `allowlistedFetch` bound strictly to:

- Production host: `open-api.tingee.vn`
- UAT host (explicit UAT mode only): `uat-open-api.tingee.vn`

### Request Authentication

Every outbound POST request includes:

- `x-client-id`: org's Tingee Client ID (from sealed credential opened only by the worker)
- `x-request-timestamp`: Vietnam time (`UTC+7`) formatted as `yyyyMMddHHmmssSSS`
- `x-signature`: lowercase hex `HMAC-SHA512(timestamp + ":" + rawBody, secretToken)`

### Endpoints

1. **Create Dynamic QR / Payment Link (`POST /v1/payment-gateway/create-link`)**
   - Request payload: `orderCode`, `amount` (decimal string parsed/serialized without float drift), `currency` (`VND`), `description`, optional `bankCode`, optional `expiredAt` (`yyyyMMddHHmmss` in UTC+7).
   - Response (`code === "00"`): `paymentLinkId`, `paymentUrl`, `qrCode` (VietQR string), optional `accountNumber`, optional `bankCode`, optional `expiredAt`.
2. **Create Virtual Account (`POST /v1/va/create`)**
   - Request payload: `accountName`, `bankCode`, `referenceId`, `scopeKind` (`partner` or `invoice`), optional `expectedAmount`, optional `currency`.
   - Response (`code === "00"`): `vaId`, `accountNumber`, `accountName`, `bankCode`.
3. **Close Virtual Account (`POST /v1/va/close`)**
   - Request payload: `vaId`, `accountNumber`, `bankCode`.
   - Response (`code === "00"`): acknowledgement that the VA is closed for future collections.

### Webhook Verification (`POST /api/payment-collection/:provider/webhook/:orgId`)

1. **Headers:** `x-request-timestamp` (`yyyyMMddHHmmssSSS` in UTC+7) and `x-signature` (128 hex characters).
2. **Timestamp replay window:** Strictly within +/-5 minutes (`300_000 ms`) of the server clock. Stale or future-skewed timestamps are rejected with HTTP `400` before touching the database.
3. **Constant-time HMAC-SHA512 verification:**
   - Pre-validate signature format with `/^[0-9a-fA-F]{128}$/` **before** calling `Buffer.from(sig, 'hex')` and `crypto.timingSafeEqual`. Non-hex 128-character strings are rejected cleanly with HTTP `401` and never throw `RangeError` or return HTTP `500`.
   - Verify against the exact raw wire bytes first, with minified-JSON fallback (preserving numeric literals verbatim).
4. **Idempotent deduplication:** Enforced at the database level via `UNIQUE (org_id, provider, external_tx_id)` on `ludy_finance.payment_collection_webhook_event`. Replayed deliveries return HTTP `200` (idempotent acknowledgement) without duplicating proposals or mutating intents twice.
5. **No raw signature storage:** Only the SHA-512 hash of the verified signature is stored in `ludy_finance.payment_collection_webhook_event.signature_sha512`.

## 3. Data Model and Tenancy

Three tenant-scoped tables in `ludy_finance`, all carrying `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`, `PRIMARY KEY (org_id, id)`, `DEFAULT pg_catalog.now()`, and tenant RLS via `ludy_kernel.apply_tenant_rls(...)`:

- `ludy_finance.payment_collection_intent`: tracks dynamic QR / hosted payment link / VA collection intents (`provider`, `reference_kind`, `reference_id`, `amount`, `currency`, `status`, `payment_url`, `qr_data`, `virtual_account_number`).
- `ludy_finance.virtual_account_assignment`: tracks per-partner or per-invoice VA assignments (`provider`, `scope_kind`, `reference_id`, `account_number`, `account_name`, `bank_code`, `status`).
- `ludy_finance.payment_collection_webhook_event`: idempotent inbound webhook log (`provider`, `external_tx_id`, `amount`, `currency`, `paid_at`, `signature_sha512`, `processing_status`, `proposal_id`).

All three tables are registered in `ludy_kernel.org_purge(integer)` (child-before-parent order) and `EXPORT_TABLES` for org offboarding.

## 4. Commands (`Runtime.execute()`)

All state mutations go through `Runtime.execute()` on the Finance module (`modules/finance/src/payment-collection.ts`):

- `finance.payment_collection.create_intent` (`R1`): persists a new pending collection intent.
- `finance.payment_collection.cancel_intent` (`R1`): cancels a pending intent.
- `finance.payment_collection.assign_va` (`R1`): persists a new active Virtual Account assignment.
- `finance.payment_collection.close_va` (`R1`): marks an active Virtual Account assignment as closed.
- `finance.payment_collection.record_webhook_payment` (`R1`, `system`): deduplicates by `(org_id, provider, external_tx_id)`, deterministically matches an active VA or pending intent by `account_number` / `reference_id`, marks matched intent `paid`, and inserts a `pending` receipt-voucher proposal into `ludy_kernel.proposal`.

## 5. Failure Modes and Mitigations

| Failure mode | Mitigation |
| --- | --- |
| Non-hex 128-char `x-signature` header | Pre-checked with `/^[0-9a-fA-F]{128}$/` before `Buffer.from(sig, 'hex')`; returns `401` with zero `RangeError`. |
| Replayed webhook (>5 min old or duplicate `external_tx_id`) | Timestamp outside +/-5 min returns `400`; duplicate `(org_id, provider, external_tx_id)` is ignored idempotently with zero duplicate proposals. |
| Cross-tenant webhook or DB access | Every table enforces `apply_tenant_rls`; webhook route resolves org scope explicitly and executes inside `Runtime.execute()` for that single org. |
| Upstream Tingee timeout / 5xx / rate limit (`code 1001`) | Bounded response reader (`MAX_ANSWER_BYTES`), typed `PaymentCollectionError` without leaking credentials or payloads, retryable upstream error codes. |
| Accidental disbursement / payout code | Source-guard invariant test fails CI if any payout, disbursement, transfer, direct-debit, or refund keyword appears under `packages/payment-collection/src/**`. |

## 6. UAT Checklist (`uat-open-api.tingee.vn`)

- [ ] Provision UAT Client ID and Secret Token in sealed org credentials (never committed to repo).
- [ ] Run `createLink` against `uat-open-api.tingee.vn` and verify `paymentUrl` + `qrCode` render scannable VietQR.
- [ ] Run `createVirtualAccount` and `closeVirtualAccount` for a test partner and test invoice.
- [ ] Trigger a UAT inbound payment webhook; verify `x-signature` validates against raw bytes, timestamp passes +/-5 min window, intent transitions to `paid`, and exactly one `pending` receipt-voucher proposal appears in the approval queue with zero posted journal entries.
- [ ] Replay the exact same UAT webhook payload and verify idempotent HTTP `200` with zero duplicate proposals.
- [ ] Send a tampered signature and a non-hex 128-char signature and verify HTTP `401` (never `500`).
- [ ] Confirm `packages/bank-feed/src/tingee.ts` diff is empty.

## 7. Slice 3: Cross-App Integration (CRM Public Quotes `#6822` + eSign Deposits & Installments, Issue #9534)

- **CRM Public Quotes (`apps/kernel/src/quote-link.ts`, `apps/app/src/routes/quote-document.tsx`):** `ludy_crm.quote_link_payment_collection(token)` resolves active or paid `reference_kind = 'quote'` intents for the quote's org only, enforces `https://`-only `paymentUrl`, exposes ONLY minimal safe checkout fields (`provider`, `status`, `amount`, `currency`, `paymentUrl`, `qrData`, `virtualAccountNumber`, `bankCode`, `expiresAt`, `paidAt`), and falls back cleanly to the seller's bank note when Tingee Collection is inactive.
- **eSign Deposits & Installments (`apps/kernel/src/sign-link.ts`, `apps/app/src/components/sign/`):** `ludy_sign.public_deposit_payment_collection(token_hash, reference_ids)` resolves `reference_kind = 'deposit'` intents strictly intersected with the token's own envelope `memo_token` values (blocking cross-envelope, cross-tenant, and confidential `hr_contract`/`meeting_minutes` reads), attaches live Payment Links / Dynamic QR / VA to public ceremony deposit & installment cards, and falls back cleanly to local EMVCo VietQR when inactive.
- **Automatic Webhook Tracking & Outbox Sync (`modules/finance/src/payment-collection.ts`):** Verified inbound webhooks atomically transition matched intents to `paid` (immediately reflected on CRM public quotes and eSign deposit/installment views), emit `finance.payment_collection.received` to `ludy_kernel.outbox_pending` for downstream subscribers (Dy CRM & Ly Finance proposals; Vy remains the sole conversational interface per DESIGN.md 1.1), and queue ONLY a `pending` `finance.voucher.record` proposal awaiting human approval (zero automatic ledger posting).
