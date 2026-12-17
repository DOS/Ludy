# Tingee Payment Collection Architecture Plan

> Plan for #9532. Clean-room AGPL design that runs with `docker compose up` and zero DOS-only dependencies.

## 1. Problem and Architecture
Vietnamese SMEs need dynamic QR codes and payment links for invoices, along with real-time webhook tracking. This plan introduces a collection-only payment foundation using Tingee's Open API. 

**STRICT INVARIANTS:**
- **Collection-only**: Only inbound payments. ZERO disbursement (Chi hộ), payout, direct debit, or refund endpoints.
- **Read-only `bank-feed`**: `packages/bank-feed/src/tingee.ts` remains strictly untouched.
- **Sandbox Provider**: Runs locally without external accounts.

## 2. Tingee Open API Contracts
- **`POST /v1/payment-gateway/create-link`**: Creates a dynamic payment link/QR code.
- **Virtual Accounts (VA)**: Endpoints to create and close VAs assigned to partners/invoices.
- **Webhook Verification**: Webhooks are verified using HMAC-SHA512 over `timestamp:body` with the Secret Token, alongside a constant-time comparison and timestamp/replay guard.

## 3. Implementation Plan
1. **`packages/payment-collection`**: A pluggable provider package exporting `PaymentCollectionProvider` with `tingee` and `sandbox` adapters.
2. **Database Migration**: Forward migration creating `ludy_finance.payment_collection_intent` and `ludy_finance.virtual_account_assignment`. Uses `NUMERIC`, tenant RLS, and `search_path = pg_catalog, pg_temp`.
3. **Kernel Contracts**: Commands for intent creation/cancellation, VA assignments, and handling signed webhooks. Uses `Runtime.execute()`. Webhooks propose receipt vouchers but human approval is required for ledger posting.

## 4. Failure Modes
- Invalid Webhook Signature: Rejected with 400.
- Webhook Replay: Deduplicated by transaction code; rejected.
- Outbound Call Failure: Wrapped in `TingeeError`, rate limiting and credential failures handled gracefully.

## 5. UAT Checklist
- [ ] `packages/payment-collection` unit and invariant tests pass.
- [ ] Migration passes `migration-lint`, hardening, and pgTAP isolation tests.
- [ ] Offline `sandbox` provider works end-to-end under `docker compose up`.
- [ ] Webhook replay and invalid-signature rejection verified in DB tests.
- [ ] Human approval flow verified for receipt vouchers.
