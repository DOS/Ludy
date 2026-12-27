# Tingee Supplier Batch Payout and Disbursement ("Chi ho") 3-Layer Security Specification

- Status: Approved specification (Wave 25-2, [#12902](https://github.com/DOS/Ludy/issues/12902))
- Date: 2026-12-25
- Owner decision: [#1210](https://github.com/DOS/Ludy/issues/1210) (2026-12-25)
- Amends: [ADR-0039](../adr/0039-bank-feed-connectors.md) (via 2026-12-25 Addendum)
- License: AGPL-3.0-only

## 1. Purpose, Scope, and Non-Negotiable Package Boundaries

Vietnamese one-person companies (OPCs) and SMEs pay supplier invoices every month. Today, Ludy supports R3-approved supplier payments (`modules/finance/src/supplier-payment.ts`) and manual bank-file export (`modules/finance/src/supplier-payment-bank-file.ts`), where an owner or admin downloads a bank transfer file and uploads it to their bank portal.

This specification defines an optional, **hard-off-by-default** outbound supplier batch payout ("Chi ho") subsystem for Tingee Open API inside a new, isolated package `packages/payment-disbursement` (`@ludy/payment-disbursement`). Self-hosters who do not enable it keep the zero-config manual bank-file workflow with zero external dependencies.

### Hard Package Isolation

| Package | Role | Credential Provider | Invariant Guard | Status |
| --- | --- | --- | --- | --- |
| `packages/bank-feed` | Strictly read-only bank statement & transaction feeds | `bank_tingee` | ADR-0039 read-only contract | **100% untouched** |
| `packages/payment-collection` | Strictly inbound VietQR, payment links, and Virtual Accounts | `tingee` / `sandbox` (hook secret in `payment-collection-hook.ts`) | `packages/payment-collection/test/invariant/collection-only.test.ts` | **100% untouched and unweakened** |
| `packages/payment-disbursement` | Optional outbound supplier batch payout ("Chi ho") | `disbursement_tingee` | `packages/payment-disbursement/test/invariant/disbursement-guards.test.ts` | **New isolated package** |

### Core Platform Invariants Preserved

1. **One write path:** Every disbursement state transition executes as a command through `Runtime.execute()` (`packages/kernel-runtime`). No worker handler, webhook route, or adapter writes tenant tables directly.
2. **ADR-0027 open-source core:** `docker compose up` runs with zero Tingee credentials and zero DOS services. A built-in offline `sandbox` provider in `packages/payment-disbursement` exercises the full approval, dispatch, webhook/poll reconciliation, and Inbox proposal flow locally and in CI.
3. **AI coworker boundary (DESIGN.md 1.1):** Vy (`gm`) remains the sole user-facing conversational Q&A and task-dispatch interface. Ly (Finance operational coworker) may surface disbursement status summaries or prepare draft batch proposals in domain screens, but **no AI coworker, agent, or MCP tool** may approve a payment, update VND caps, connect credentials, or trigger disbursement dispatch. Every approval and cap mutation requires a human actor (`ctx.actor.type === 'user'`) with fresh `aal2` MFA.
4. **Money precision:** All amounts are stored as `NUMERIC(19, 4) CHECK (amount > 0)` in PostgreSQL and manipulated exclusively as decimal strings via `decimal.js` (`@ludy/l10n-vn` `money()` helpers). Never use JavaScript `number` for currency amounts. Only `VND` supplier payments are eligible for Tingee disbursement.

## 2. Layer 1: Hard Off by Default, Credential Isolation, and Strict Egress

### 2.1 Deployment Kill Switch (`TINGEE_DISBURSEMENT_ENABLED`)

- Environment variable: `TINGEE_DISBURSEMENT_ENABLED`, defaulting to `false`.
- Strict parsing: live Tingee disbursement is active **only** when `process.env.TINGEE_DISBURSEMENT_ENABLED === 'true'`. Unset, empty, `'1'`, `'yes'`, or any other value keeps live disbursement hard-off.
- When hard-off:
  - Live Tingee disbursement commands (`finance.disbursement_batch.prepare`, `finance.disbursement_batch.approve_dispatch`) targeting `disbursement_tingee` fail closed with HTTP `403` (`DISBURSEMENT_DISABLED`).
  - The Finance UI hides the live Tingee dispatch action and continues offering manual bank-file export (`finance.supplier_payment.bank_file.get`).
  - The offline `sandbox` provider (`disbursement_sandbox`) is gated by an explicit flag (`TINGEE_DISBURSEMENT_SANDBOX_ENABLED=true`, defaulting to `false` in production deployments and pre-configured in `docker-compose.yml` and test suites, rather than relying on `NODE_ENV !== 'production'` because the root `Dockerfile` sets `NODE_ENV=production`), so `docker compose up` runs the full offline sandbox flow out of the box with zero live credentials.

### 2.2 Separate Sealed Credential (`provider = 'disbursement_tingee'`)

- Disbursement uses its own `ludy_kernel.channel_connection` row with `provider = 'disbursement_tingee'` (never reusing `bank_tingee` from `packages/bank-feed` or any `packages/payment-collection` Tingee webhook secret).
- The merchant's disbursement Client ID and Secret Token are sealed per org in `ludy_kernel.credential` under `CREDENTIAL_KEY` (ADR-0025).
- **Owner-only R3 lifecycle:** Connecting, rotating, or disconnecting `disbursement_tingee` requires an `owner` with fresh `aal2` MFA (R3). Admins, members, viewers, and agents cannot connect or rotate disbursement credentials.
- **Worker-only `broker.open` (ADR-0025):** Only the dedicated disbursement worker jobs (`finance-disbursement-dispatch`, `finance-disbursement-reconcile`, and webhook verification) may call `broker.open` on `provider = 'disbursement_tingee'`. HTTP API handlers, `modules/finance` commands, and queries never open disbursement credentials.
- **Revocation on departure:** Standard `channel_connection` rules apply; disconnecting the org's connection or removing the connecting member immediately refuses further `broker.open` calls.

### 2.3 Strict Host Allowlist and Request Signing

- Every outbound Tingee HTTP request from `packages/payment-disbursement` passes through a caller-supplied `allowlistedFetch` bound strictly to:
  - Production host: `open-api.tingee.vn`
  - UAT host (explicit UAT mode only): `uat-open-api.tingee.vn`
- Transport rules: HTTPS only, `maxRedirects: 0`, private-IP DNS pinning (via kernel egress guard), bounded response reader (`MAX_ANSWER_BYTES`), explicit request timeout via `AbortSignal`, and typed `PaymentDisbursementError` that never leaks credentials, account numbers, or raw payloads.
- Request authentication headers (matching [tingee-payment-collection.md](./tingee-payment-collection.md) and ADR-0039):
  - `x-client-id`: org's disbursement Client ID (from worker-opened `disbursement_tingee` credential)
  - `x-request-timestamp`: Vietnam time (`Asia/Ho_Chi_Minh`, `UTC+7`) formatted as `yyyyMMddHHmmssSSS`
  - `x-signature`: lowercase hex `HMAC-SHA512(timestamp + ":" + rawBody, secretToken)`

## 3. Layer 2: Human Gate and Financial Controls

Layer 2 builds directly on the database-enforced invariants of `ludy_finance.supplier_payment` (`modules/finance/src/supplier-payment.ts`, migrations `20270115130000`, `20270115160000`, `20270328130000`) and `ludy_finance.supplier_bank_account` (`modules/finance/src/supplier-bank-account.ts`). None of those existing rules may be bypassed or weakened.

### 3.1 Reused Supplier Payment and Bank Account Invariants

1. **R3 fresh `aal2` MFA and four-eyes approval:**
   - Every item in a disbursement batch must reference an existing `ludy_finance.supplier_payment` row with `status = 'approved'`, `currency = 'VND'`, `export_count = 0` (mutual exclusion with manual bank-file export), and the same `legal_entity_id` as the batch header (`disbursement_batch.legal_entity_id`, enforced in commands and by database trigger/composite FK). Each payment must originally have been created through an approved `finance.supplier_payment.record` R3 proposal (fresh `aal2` MFA, four-eyes policy).
   - Approving a disbursement batch for external dispatch (`finance.disbursement_batch.approve_dispatch`) is a separate R3 proposal command requiring a human actor (`ctx.actor.type === 'user'`) with fresh `aal2` MFA within the 5-minute P11 step-up window (`hasFreshMfa(ctx.actor)`), plus four-eyes approval whenever the org has multiple eligible approvers.
2. **Mandatory 24-hour new-bank-account hold (`payable_after` / `hold_until`):**
   - `ludy_finance.supplier_payment` already enforces a database-clock 24-hour hold (`payable_after`, `hold_reason = 'new_account'`) whenever a supplier bank account was created within the last 30 days and the payment was approved by a single manager or self-approved.
   - Disbursement enforces this hold fail-closed at both batch preparation and worker dispatch using the PostgreSQL database clock (`pg_catalog.now()`): any item with `payable_after IS NOT NULL AND pg_catalog.now() < payable_after` is refused (`SUPPLIER_PAYMENT_HELD`).
   - In addition, `ludy_finance.disbursement_batch` carries an explicit `hold_until timestamptz` column set by database trigger to `MAX(item.payable_after)` (or `NULL` when no item is held), and worker dispatch refuses any batch where `hold_until IS NOT NULL AND pg_catalog.now() < hold_until`.
   - `supplier_payment.confirmed_at` remains audit evidence only and never shortens any hold.
3. **Automatic `stale` invalidation and "approve what you saw" re-check:**
   - Any insert into `ludy_finance.supplier_bank_account_change` triggers `supplier_payment_stale_on_change`, moving the supplier's `approved` payments to `stale`.
   - Both `finance.disbursement_batch.approve_dispatch` and the worker's pre-dispatch database check re-verify for every item:
     - `supplier_payment.status = 'approved'`
     - pinned `bank_account_id` is still `status = 'active'` with identical `number_hash`, `hash_key_id`, and `party_id`
     - `purchase_document_id` has no row in `ludy_finance.purchase_document_void`
     - `supplier_payment.amount` equals the frozen `ludy_kernel.proposal.payload ->> 'amount'`
   - If any item fails this check before submission, the batch fails closed without calling Tingee.
4. **SubjectVault-sealed beneficiary bank numbers:**
   - Beneficiary account numbers (`NUMBER_PLACE = 'crove_finance.supplier_bank_account.number_sealed'`) and account holder names (`HOLDER_PLACE = 'crove_finance.supplier_bank_account.account_holder_sealed'`) remain sealed under the supplier's subject key (`supplier:<party_id>`, ADR-0017).
   - Plaintext bank account numbers and holder names are unsealed **only** in memory inside the `finance-disbursement-dispatch` worker immediately before signing the outbound Tingee API request.
   - Plaintext numbers and holder names are never written to pg-boss job payloads, `ludy_finance.disbursement_batch_item`, audit rows, error messages, or application logs.
   - If a supplier's subject key has been shredded (`finance.supplier_bank_account.erase`), unsealing fails closed and the item is marked `failed` without calling Tingee.

### 3.2 Owner-Only R3 Per-Batch and Daily VND Caps

- Every org has a disbursement limit policy in `ludy_finance.disbursement_limit_policy` (one row per org, `PRIMARY KEY (org_id, id)` with `UNIQUE (org_id)`, matching the tenant table PK rule in `AGENTS.md`):
  - `max_batch_amount_vnd NUMERIC(19, 4) NOT NULL CHECK (max_batch_amount_vnd > 0)`
  - `max_daily_amount_vnd NUMERIC(19, 4) NOT NULL CHECK (max_daily_amount_vnd > 0)`
- **Hard default ceilings (fail-closed when no custom policy row exists):**
  - Default `max_batch_amount_vnd`: `50000000.0000` (50,000,000 VND)
  - Default `max_daily_amount_vnd`: `100000000.0000` (100,000,000 VND per Vietnam calendar day in `Asia/Ho_Chi_Minh`)
  - Hard system upper ceiling (cannot be exceeded even by an owner without a code/deployment change): `500000000.0000` VND per batch and `1000000000.0000` VND per day, enforced by `CHECK` constraints in PostgreSQL.
- **Owner-only R3 updates:** Only `finance.disbursement_limit.update` (`risk: 'R3'`, `access: ['owner']`, `ctx.actor.type === 'user'`, fresh `aal2` MFA) may create or modify `disbursement_limit_policy`. Admins, members, viewers, and agents are refused (`403 FORBIDDEN`) both in the command and by a `RESTRICTIVE` RLS write policy on `ludy_finance.disbursement_limit_policy`.
- **Atomic cap enforcement:**
  - All totals are computed using `decimal.js` (`money()` from `@ludy/l10n-vn`) in TypeScript and re-verified in PostgreSQL (`NUMERIC(19, 4)`) inside a transaction holding a per-org advisory lock (`pg_advisory_xact_lock(hashtextextended('finance.disbursement_cap:' || org_id, 0))`).
  - **Dispatch-time Vietnam-day accounting (no midnight rollover bypass):** Daily spend is checked both as a preflight at `prepare` / `approve_dispatch` AND atomically re-verified and reserved inside the worker right when transitioning an item from `queued` to `submitting`, stamping `cap_date` (Vietnam date in `Asia/Ho_Chi_Minh`) and `dispatched_at` under the same per-org advisory lock. Daily spend sums `amount` across all `ludy_finance.disbursement_batch_item` rows for that `org_id` whose `cap_date = current_vietnam_date` (or `queued` items reserved for today) and whose status is in `('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')`, backed by partial index `disbursement_batch_item_daily_cap_idx ON ludy_finance.disbursement_batch_item (org_id, cap_date) WHERE status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')`. If a delayed carryover batch from the previous day would exceed today's `max_daily_amount_vnd`, the worker defers or refuses dispatch fail-closed rather than breaching the daily cap.
  - If `batchTotal > max_batch_amount_vnd` or `dailySpent + batchTotal > max_daily_amount_vnd`, the command refuses with HTTP `422` (`DISBURSEMENT_CAP_EXCEEDED`).

### 3.3 Per-Item Idempotency Key and Ambiguous-Outcome Safety

- **Composite idempotency key and invoice-level double-pay lock:** `(org_id, batch_id, supplier_payment_id)`:
  - Enforced by `UNIQUE (org_id, batch_id, supplier_payment_id)` on `ludy_finance.disbursement_batch_item`.
  - Cross-batch double-pay prevention: enforced by partial unique indexes `UNIQUE (org_id, supplier_payment_id) WHERE status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')` AND `UNIQUE (org_id, purchase_document_id) WHERE status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')` (denormalizing `purchase_document_id` onto `disbursement_batch_item`).
  - **Post-dispatch cancel / stale protection:** `finance.supplier_payment.cancel` refuses (`409 SUPPLIER_PAYMENT_IN_DISBURSEMENT`) any payment with a `disbursement_batch_item` in `('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')`. `refuseDuplicate` in `modules/finance/src/supplier-payment.ts` also checks `disbursement_batch_item` so even if a supplier's bank account changes after money was already transmitted (`submitting`/`submitted`/`ambiguous`/`succeeded`), no second `supplier_payment` or disbursement can be created for the same `purchase_document_id`; the already-transmitted item remains authoritative for reconciliation only and is never re-disbursed.
- **Serialized mutual exclusion with manual bank-file export (prevents concurrent dual payout):**
  - Both payout rails (`finance.supplier_payment.bank_file.get` / `bank_file.export` in `modules/finance/src/supplier-payment-bank-file.ts` and `finance.disbursement_batch.approve_dispatch` in `modules/finance/src/disbursement.ts`, plus `finance.supplier_payment.cancel`) must acquire the **same deterministic per-payment lock** in ascending `supplier_payment_id` order (`SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`) **before** evaluating both predicates in the same transaction.
  - Under that shared lock: `bank_file.get` and `bank_file.export` refuse (`409 SUPPLIER_PAYMENT_IN_DISBURSEMENT`) any payment with a `disbursement_batch_item` in `('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')`, and `disbursement_batch.prepare` / `approve_dispatch` refuse (`409 SUPPLIER_PAYMENT_ALREADY_EXPORTED`) any payment with `export_count > 0`. Wave 26-1 Slice 2 includes a concurrency DB test verifying two racing transactions across the two rails can never both succeed.
- **Deterministic provider reference:** Before calling Tingee, the worker computes `idempotencyKey = "LUDY-" + sha256(org_id + ":" + batch_id + ":" + supplier_payment_id).slice(0, 24)` (persisted on `disbursement_batch_item.idempotency_key` before any outbound HTTP call) and transmits it as Tingee's required client transaction / idempotency reference.
- **Timeout, crash, and network failure -> `ambiguous` (never blind retry):**
  - Before issuing the HTTP POST, the worker transitions the item from `queued` to `submitting` and stamps `submitting_at = pg_catalog.now()` (plus `dispatched_at` and `cap_date` under the daily-cap lock).
  - If Tingee returns a definitive synchronous refusal (e.g. validation error, insufficient balance, invalid beneficiary bank code), the item transitions to `failed` with a sanitized `provider_code`.
  - If the request times out, resets, or returns HTTP `5xx` after transmission, the item transitions to `ambiguous` (never re-submitted under a new key).
  - **Stale `submitting` crash recovery:** If the worker crashes after committing `submitting` and before recording the HTTP outcome, `finance-disbursement-reconcile` sweeps any `submitting` item whose `submitting_at < pg_catalog.now() - interval '2 minutes'`, transitions it to `ambiguous` (never blindly re-posting), and resolves it strictly via read-only `getDisbursementStatus(idempotencyKey)` or a verified Tingee status webhook.

## 4. Layer 3: Dedicated Worker Queue, Status Reconciliation, and CI Source Guards

### 4.1 Dedicated Worker Queues and Egress Isolation

- **Dispatch queue:** `finance-disbursement-dispatch` (`QUEUES.financeDisbursementDispatch` in `apps/kernel/src/jobs-schema.ts`), fed by the outbox relay from event `finance.disbursement_batch.queued` (emitted by `finance.disbursement_batch.approve_dispatch`).
  - `QUEUE_EGRESS[QUEUES.financeDisbursementDispatch] = ['provider:payment_disbursement']`.
  - Dead-letter queue: `kernel-job.dlq` (`'{"policy":"standard","deadLetter":"kernel-job.dlq"}'`).
  - Job payload contains **opaque IDs only**: `{ orgId, batchId }`. Never store bank account numbers, holder names, amounts, or credentials in `ludy_jobs`.
- **Reconciliation, webhook-claim, and status-poll queue:** `finance-disbursement-reconcile` (`QUEUES.financeDisbursementReconcile`).
  - `QUEUE_EGRESS[QUEUES.financeDisbursementReconcile] = ['provider:payment_disbursement']`.
  - Runs on a scheduled worker cadence to (a) claim, verify, and delete parked `ludy_finance.disbursement_webhook_notice` rows (plus sweep notices older than 10 minutes), (b) recover stale `submitting` items (`submitting_at < pg_catalog.now() - interval '2 minutes'`) by transitioning them to `ambiguous` without re-posting, and (c) poll `submitted` and `ambiguous` items via read-only `getDisbursementStatus` on a bounded backoff schedule so a missed webhook or worker crash never leaves a payout stuck.
- **Worker dependency classification (`apps/kernel/test/invariant/job-egress.ts`):**
  - `channels.paymentDisbursement`: `['provider:payment_disbursement']` (hosted Tingee adapter, reachable only by `finance-disbursement-dispatch` and `finance-disbursement-reconcile`).
  - `channels.paymentDisbursementSandbox`: `[]` (offline local sandbox adapter, reaches no external host, following the `channels.bankFeeds` / `channels.bankFeedHosted` split).

### 4.2 Webhook and Poll Status Reconciliation (Zero Auto-Posting)

- **Per-connection opaque webhook URL (ADR-0039 `#4203` pattern):**
  - Public route: `POST /api/payment-disbursement/:provider/webhook/:hookKey` (registered on the reasoned public route list per ADR-0028).
  - `:hookKey` is 128 random bits (22 base64url chars), shown once to the owner on set/rotate (`finance.disbursement.hook_set`, R3, owners only). Only its SHA-256 is stored in definer-only `ludy_finance.disbursement_webhook_hook`.
  - The API route has zero access to secrets: it enforces per-address rate limiting and a 16 KB body cap, rejects unknown keys with `404` and stale/malformed timestamps with `400`, deduplicates repeated `x-request-id`, and parks the raw notice into definer-only `ludy_finance.disbursement_webhook_notice`.
- **Worker-side cryptographic verification:**
  - The worker claims parked notices (deleting each notice on claim; a 10-minute sweep purges any unclaimed notices), opens the org's `disbursement_tingee` credential via `broker.open`, and verifies:
    1. Timestamp freshness within +/-5 minutes (`300_000 ms`) of server clock.
    2. Signature format pre-validation `/^[0-9a-fA-F]{128}$/` **before** `Buffer.from(sig, 'hex')` and `crypto.timingSafeEqual` (preventing `RangeError` / HTTP `500` on malformed signatures).
    3. HMAC-SHA512 over `timestamp + ":" + rawBody` (with minified-JSON fallback preserving numeric literals verbatim) and `clientId` matching the connection's own Client ID.
  - Ten refused notices in an hour automatically pause the hook until an owner rotates `:hookKey`.
  - Verified events are deduplicated in `ludy_finance.disbursement_webhook_event` via `UNIQUE (org_id, provider, external_tx_id)` storing only `signature_sha512` (never the raw signature).
- **Reconciliation creates ONLY pending proposals (never auto-posting) and respects `cash_voucher` / `supplier_payment` DB triggers:**
  - When a verified webhook or signed status poll confirms an item reached terminal `succeeded`:
    - The worker runs `finance.disbursement.reconcile_status` (`R1`, `system`, through `Runtime.execute()`).
    - The command marks `disbursement_batch_item.status = 'succeeded'` (storing `provider_tx_id` and `settled_at`), rolls up `disbursement_batch.status`, and inserts **only** a `pending` `finance.voucher.record` proposal into `ludy_kernel.proposal` (storing its id in `disbursement_batch_item.voucher_proposal_id`, Dr `331` supplier payable / Cr `112` bank account, carrying `provider_tx_id` and `supplier_payment_id` in the voucher description/reference while keeping `cash_voucher.supplier_payment_id IS NULL` so existing `cash_voucher_supplier_payment`, `b_cash_voucher_tag_command`, and `ledger_effect_recorded` invariants for `finance.supplier_payment.settle.record` remain 100% intact).
    - **Human-approved settlement to `paid` (including post-dispatch bank-account changes):** In Wave 26-1 Slice 2, an explicit forward migration updates `supplier_payment_stale_on_change()` and `ludy_finance.supplier_payment_guard()` so that: (1) `supplier_payment_stale_on_change()` continues marking every un-transmitted `approved` payment (including `queued` items) as `stale` immediately, but skips payments that already have a `disbursement_batch_item` in `('submitting', 'submitted', 'ambiguous', 'succeeded')` so a supplier bank account edit after money was already transmitted cannot strand an in-flight or settled payout in `stale`; and (2) when a human owner or admin approves and executes the linked `finance.voucher.record` proposal (`disbursement_batch_item.voucher_proposal_id`), the payment transitions from `'approved'` to `'paid'` atomically inside that approval transaction based on the verified `succeeded` `disbursement_batch_item`, its pre-dispatch pinned account snapshot, and the executed `cash_voucher` row (without requiring manual `export_count > 0`, `bank_line_id`, or post-settlement `active` status on the retired account, while preserving `export_count > 0`, `bank_line_id IS NOT NULL`, and live `active` account checks 100% unchanged for manual bank-file settlements and all pre-dispatch gates).
    - **Zero automatic ledger posting:** Reconciliation never writes to `ludy_finance.journal_entry` or `ludy_finance.journal_line` and never marks `supplier_payment.status = 'paid'` before human approval of the voucher proposal in the Inbox.
  - When an item reaches terminal `failed`, `disbursement_batch_item.status` becomes `'failed'` (with sanitized `provider_code`) and the underlying `supplier_payment` remains `'approved'` so an owner/admin can investigate, cancel, or include it in a later batch.

### 4.3 CI Source-Guard Invariant Suite

`packages/payment-disbursement/test/invariant/disbursement-guards.test.ts` scans every `.ts` file under `packages/payment-disbursement/src/**` on every PR and fails CI if any of the following invariants break:

1. **Credential isolation:** Zero references to `bank_tingee`, `payment_collection`, `CREDENTIAL_KEY`, or any `process.env` reads inside `packages/payment-disbursement/src/**`. Secrets and feature flags (`TINGEE_DISBURSEMENT_ENABLED`) stay in `apps/kernel` / `modules/finance`; secrets are passed explicitly per call by the worker after `broker.open`.
2. **Host allowlist and zero raw network:** Zero calls to global `fetch(`, `globalThis.fetch`, or imports of `node:http`, `node:https`, `node:http2`, `node:net`, `node:tls`, `node:dns`, or `undici`. The Tingee adapter must export `TINGEE_DISBURSEMENT_HOSTS` containing only `open-api.tingee.vn` and `uat-open-api.tingee.vn` and route every request through the injected `allowlistedFetch`.
3. **Mandatory idempotency key:** The disbursement submission contract requires a non-empty `idempotencyKey` on every item and unit/invariant tests verify that missing, blank, or whitespace-only keys throw `PaymentDisbursementError` with `kind: 'config'` before any fetch call.
4. **Zero database or ledger coupling:** Zero imports of `@ludy/db`, `kysely`, `pg`, `@ludy/kernel-runtime`, `journal_entry`, or `journal_line` anywhere under `packages/payment-disbursement/src/**`.
5. **Untouched sibling guards:** `packages/payment-collection/test/invariant/collection-only.test.ts` remains 100% unmodified.

## 5. Data Model, Tenancy, and Offboarding

All new tables live in `ludy_finance`, carry `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`, use `DEFAULT pg_catalog.now()`, and enforce RLS.

| Table | Primary Key | RLS / Access Model | Purpose |
| --- | --- | --- | --- |
| `ludy_finance.disbursement_limit_policy` | `(org_id, id)` + `UNIQUE (org_id)` | `apply_tenant_rls` + RESTRICTIVE owner-only write policy | Per-org R3 per-batch and daily VND caps (`NUMERIC(19, 4)`) |
| `ludy_finance.disbursement_batch` | `(org_id, id)` | `apply_tenant_rls` + RESTRICTIVE `le_scope` + owner/admin/system write | Approved payout batch header (`legal_entity_id`, `provider`, `proposal_id`, `approved_by`, `approver_step_up_at`, `total_amount`, `currency`, `hold_until`, `status`, `created_at`) |
| `ludy_finance.disbursement_batch_item` | `(org_id, id)` | `apply_tenant_rls` + RESTRICTIVE `le_scope` + owner/admin/system write | Per-invoice payout item (`legal_entity_id`, `batch_id`, `supplier_payment_id`, `purchase_document_id`, `idempotency_key`, `amount`, `status`, `cap_date`, `submitting_at`, `dispatched_at`, `provider_tx_id`, `provider_code`, `settled_at`, `voucher_proposal_id`, `created_at`) |
| `ludy_finance.disbursement_webhook_event` | `(org_id, id)` | `apply_tenant_rls` + system write | Idempotent verified webhook log (`UNIQUE (org_id, provider, external_tx_id)`, `signature_sha512`, `processing_status`, `proposal_id`) |
| `ludy_finance.disbursement_webhook_hook` | `(org_id, id)` | `MACHINERY` (RLS enabled, zero login role grants, definer-only) | Per-connection hashed webhook key (`hook_key_sha256`, refusal counter, pause state) |
| `ludy_finance.disbursement_webhook_notice` | `(org_id, id)` | `MACHINERY` (RLS enabled, zero login role grants, definer-only) | Transient raw webhook body buffer (deleted on claim and 10-minute sweep) |

### Offboarding and Personal Data Erasure

- All six tables are registered in `ludy_kernel.org_purge` in child-before-parent order (`disbursement_webhook_notice`, `disbursement_webhook_event`, `disbursement_webhook_hook`, `disbursement_batch_item`, `disbursement_batch`, `disbursement_limit_policy`).
- Non-secret tenant tables (`disbursement_limit_policy`, `disbursement_batch`, `disbursement_batch_item`, `disbursement_webhook_event`) are registered in `EXPORT_TABLES`.
- `finance.supplier_bank_account.erase` refuses erasure (`409 SUPPLIER_PAYMENT_WAITING`) while any `disbursement_batch_item` for that supplier is in `('queued', 'submitting', 'submitted', 'ambiguous')`.
- `disbursement_webhook_notice` is purged on worker claim, swept after 10 minutes, and included in personal data erasure routines (mirroring `personal_data_erase_bank_feed_notice` in ADR-0039 `#4203`).

## 6. Wave 26-0 Step 0 Invariant Pre-Registration Plan

Because CI's `Invariant suite (from base)` runs the base branch's copies of `job-egress.ts` and `rls-matrix.db.test.ts` against every protected-path PR, Wave 26-0 must land **first** in its own PR and merge to `dev` before Wave 26-1 migrations or worker handlers open.

### 6.1 `apps/kernel/test/invariant/job-egress.ts`

1. Add the worker dependency classifications to `DEPS_REACH` (nested under `channels`, following `channels.bankFeeds` / `channels.bankFeedHosted` and `channels.shippingCarriers`):
   - `'channels.paymentDisbursementSandbox': []`
   - `'channels.paymentDisbursement': ['provider:payment_disbursement']`
2. If any new top-level `WorkerDeps` field is introduced (avoid if nested under `channels`), register it in `PENDING_DEPS` with the Wave 26-1 issue number (`'#<issue>'`).
3. Pre-register any non-relay sends to `finance-disbursement-reconcile` (e.g., scheduled reconciliation/webhook-claim trigger in `worker.ts` -> `finance-disbursement-reconcile`) in `OTHER_SENDS` and `OTHER_SENDS_PENDING` with its Wave 26-1 issue number.

### 6.2 `apps/kernel/test/invariant/rls-matrix.db.test.ts`

1. Add the two definer-only webhook tables to `MACHINERY` and `PENDING_TABLES`:
   - `'ludy_finance.disbursement_webhook_hook'`
   - `'ludy_finance.disbursement_webhook_notice'`
2. Add the four tenant-RLS tables to `PENDING_TABLES` with their row factories and expected policies:
   - `'ludy_finance.disbursement_limit_policy'` (owner-only write control, `noInsertControl` for singleton `UNIQUE (org_id)` matching `ludy_ads.ad_style_profile`)
   - `'ludy_finance.disbursement_batch'` (RESTRICTIVE `le_scope` on `legal_entity_id`)
   - `'ludy_finance.disbursement_batch_item'` (RESTRICTIVE `le_scope` on `legal_entity_id`)
   - `'ludy_finance.disbursement_webhook_event'` (system write control)
3. Once Wave 26-1 Slice 2 and Slice 3 merge their migrations and worker code, remove the graduated entries from `PENDING_TABLES` (and any `PENDING_DEPS` / `OTHER_SENDS_PENDING` entries).

## 7. Wave 26-1 Implementation Slices

Wave 26-1 splits cleanly into three incremental PRs targeting `dev`, each independently verifiable in CI:

### Slice 1: `packages/payment-disbursement` Package, Offline Sandbox, and CI Source Guards

- Create `packages/payment-disbursement` (`@ludy/payment-disbursement`) with `SPDX-License-Identifier: AGPL-3.0-only` on every source file and erasable TypeScript only (`tsconfig.lib.json`).
- Implement:
  - `src/index.ts`: `PaymentDisbursementProvider` port (`submitBatch`, `getDisbursementStatus`, `isTimestampFresh`, `verifyWebhook`), `PaymentDisbursementError`, strict request/response types using decimal string amounts.
  - `src/tingee.ts`: Tingee Chi ho adapter with `TINGEE_DISBURSEMENT_HOSTS = ['open-api.tingee.vn', 'uat-open-api.tingee.vn']`, HMAC-SHA512 request signing, `allowlistedFetch`, bounded response reading, mandatory `idempotencyKey`, and constant-time webhook verification (pre-validated `/^[0-9a-fA-F]{128}$/`).
  - `src/sandbox.ts`: Deterministic offline `sandbox` adapter supporting `succeeded`, `failed`, and `ambiguous` test scenarios so `docker compose up` requires zero Tingee credentials.
  - `test/invariant/disbursement-guards.test.ts`: CI source-guard suite enforcing all 5 guards in Section 4.3.

### Slice 2: Database Migrations, Cap Policy, and Finance Commands

- Add idempotent SQL migrations in `supabase/migrations/` creating:
  - All 6 tables in Section 5 with `apply_tenant_rls`, `le_scope`, owner-only cap policy, `CHECK` constraints, `UNIQUE (org_id, batch_id, supplier_payment_id)`, partial live-payment unique indexes on both `(org_id, supplier_payment_id)` and `(org_id, purchase_document_id)`, and partial daily-cap index `disbursement_batch_item_daily_cap_idx` on `(org_id, cap_date)`.
  - Database triggers enforcing `payable_after` / `hold_until` on `pg_catalog.now()`, single-entity batch consistency (`legal_entity_id`), pinned bank account freshness, non-voided invoice check, human-approved disbursement voucher settlement in `supplier_payment_guard()`, and `org_purge` registration.
  - Serialized mutual-exclusion guards sharing the same deterministic `supplier_payment` row lock (`ORDER BY id FOR UPDATE`) across `modules/finance/src/supplier-payment-bank-file.ts` (`bank_file.get` / `bank_file.export`), `modules/finance/src/disbursement.ts` (`prepare` / `approve_dispatch`), and `modules/finance/src/supplier-payment.ts` (`supplierPaymentCancel` and `refuseDuplicate`), verified by a concurrency DB test.
  - `ludy_jobs` queue creation for `finance-disbursement-dispatch` and `finance-disbursement-reconcile` (with `deadLetter: 'kernel-job.dlq'`).
- Add Finance commands and queries in `modules/finance/src/disbursement.ts`:
  - `finance.disbursement_limit.update` (R3, `owner` only, fresh `aal2` MFA)
  - `finance.disbursement_batch.prepare` (R1, `owner`/`admin`, validates hold, stale status, caps, and builds R3 proposal)
  - `finance.disbursement_batch.approve_dispatch` (R3 proposal command, fresh `aal2` MFA, four-eyes, atomic cap check, emits outbox event for `finance-disbursement-dispatch`)
  - `finance.disbursement_batch.cancel` (R2, `owner`/`admin`, only before `submitting`)
  - `finance.disbursement.reconcile_status` (R1, `system`, updates item status and queues pending `finance.voucher.record` proposal only)
  - `finance.disbursement.hook_set` (R3, `owner` only, rotates opaque webhook key)
- Graduate the 6 tables out of `PENDING_TABLES` in `rls-matrix.db.test.ts` and add dedicated DB invariant tests.

### Slice 3: Worker Dispatch, Webhook Route, Reconciliation, and Finance UI

- Register `QUEUES.financeDisbursementDispatch` and `QUEUES.financeDisbursementReconcile` in `apps/kernel/src/jobs-schema.ts` with `QUEUE_EGRESS = ['provider:payment_disbursement']`.
- Wire worker handlers in `apps/kernel/src/worker.ts`:
  - Check `TINGEE_DISBURSEMENT_ENABLED === 'true'` before live Tingee dispatch.
  - Open `provider = 'disbursement_tingee'` strictly via `broker.open` inside the worker.
  - Re-verify `payable_after` / `hold_until`, pinned `number_hash`, and non-voided invoice on the database clock.
  - Unseal beneficiary bank account number and holder in memory from SubjectVault, transmit with `idempotencyKey`, and handle timeout/5xx as `ambiguous` (never blind retry).
- Add `POST /api/payment-disbursement/:provider/webhook/:hookKey` to `apps/kernel/src/http.ts` and the reasoned public route list (ADR-0028), plus the worker claim/verify/10-minute sweep loop.
- Build Finance UI screens in `apps/app`:
  - Owner-only R3 cap settings card and `disbursement_tingee` connection / webhook key rotation panel (hidden when `TINGEE_DISBURSEMENT_ENABLED=false` unless `sandbox` is active in dev).
  - Supplier payment batch selection, hold/cap preflight display, R3 MFA approval flow, per-item status badges (`queued`, `submitted`, `ambiguous`, `succeeded`, `failed`), and direct link to the pending `finance.voucher.record` proposal in the Inbox.

## 8. UAT and Security Verification Checklist (`uat-open-api.tingee.vn`)

- [ ] With `TINGEE_DISBURSEMENT_ENABLED` unset or `false`, verify live Tingee batch prepare/dispatch returns `403 DISBURSEMENT_DISABLED` and manual bank-file export works unchanged.
- [ ] Verify `docker compose up` completes a full `sandbox` disbursement batch -> status reconciliation -> pending `finance.voucher.record` proposal flow with zero external credentials.
- [ ] Provision isolated UAT `disbursement_tingee` credentials (distinct from `bank_tingee`); confirm `bank_tingee` credentials cannot be opened by `finance-disbursement-dispatch`.
- [ ] Confirm an admin (non-owner) is refused (`403`) on `finance.disbursement_limit.update`, and an owner without fresh `aal2` MFA is refused (`401`/`403`).
- [ ] Confirm a batch exceeding `max_batch_amount_vnd` or `max_daily_amount_vnd` is refused (`422 DISBURSEMENT_CAP_EXCEEDED`).
- [ ] Confirm an approved payment on 24-hour new-account hold (`payable_after > now()`) is refused (`409 SUPPLIER_PAYMENT_HELD`).
- [ ] Replace a supplier's bank account after payment approval; confirm the payment transitions to `stale` and batch dispatch fails closed (`409 SUPPLIER_PAYMENT_ACCOUNT_CHANGED`).
- [ ] Attempt to include the same `supplier_payment_id` in two batches; confirm database unique index refuses the duplicate.
- [ ] Simulate an upstream timeout during dispatch; confirm item moves to `ambiguous` (zero duplicate POST) and resolves cleanly via `getDisbursementStatus` poll.
- [ ] Send a tampered signature, a non-hex 128-char signature, and a >5-minute-old webhook; confirm `401`/`400` with zero `500`s and zero mutations.
- [ ] Confirm a `succeeded` disbursement queues exactly one `pending` `finance.voucher.record` proposal and writes zero rows to `ludy_finance.journal_entry` or `ludy_finance.journal_line` until human approval.
- [ ] Confirm `git diff origin/dev -- packages/bank-feed packages/payment-collection` is empty.
