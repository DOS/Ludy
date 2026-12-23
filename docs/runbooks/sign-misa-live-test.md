<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: Live MISA eSign Remote Signing Verification (`developer.misa.vn/apis`)

Issue #11874 (Wave 38E, Slice 111). Step-by-step verification procedure for testing live MISA eSign / WeSign remote PDF digital signing (PAdES) through the official MISA Developer Open API Gateway (`https://developer.misa.vn/apis`) once legal sign-off (#62) and the worker-backed live CA execution & 2FA OTP boundary (#11585) are complete.

This runbook is a Production / live-CA credential procedure ([contributing.md](../contributing.md#production-secret-and-credential-steps)): run it only after the owner explicitly approves the step list in the running Product Owner chat.

Public repository rule: NEVER commit real `ClientID`, `ClientSecret`, `AuthorizationRM` tokens, MISA account passwords, OTP codes, internal hosts, or customer data to this file, an issue, a PR, or chat.

---

## Tóm tắt dành cho chủ sở hữu (Tiếng Việt)

- **Mục đích:** Hướng dẫn từng bước kiểm thử ký số từ xa thật qua cổng **MISA Open API** (`https://developer.misa.vn/apis`) bằng tài khoản Developer của DOS, sau khi hoàn tất mở khóa pháp lý **#62** và hạ tầng worker cho CA thật + OTP 2FA **#11585**.
- **Ludy không phải CA/CeCA:** Ludy chỉ kết nối vào dịch vụ ký số từ xa (Remote Signing) hợp pháp do MISA cung cấp; khóa bí mật của chứng thư số luôn nằm trên HSM của MISA và người ký phải xác nhận trên ứng dụng MISA eSign (hoặc OTP 2FA mã lỗi `122`).
- **Điều kiện bắt buộc trước khi chạy (phải xong cả 4 mục):**
  1. Hồ sơ pháp lý **#62** đã được duyệt **và** PR mở khóa đã gỡ chốt chặn khởi động của biến môi trường `SIGN_LIVE_CA_ENABLED=true` trong kernel (`apps/kernel/src/config.ts`).
  2. Hạng mục **#11585** đã hoàn tất: worker đã gắn adapter `misa_wesign` thật cùng egress tới `developer.misa.vn`, hỗ trợ kiểm tra kết nối + xác thực OTP 2FA MISA qua `worker` (thay cho trạng thái `503 SIGN_CA_PROVIDER_NOT_READY` hiện tại ở `apps/kernel/src/rpc.ts`), và nút **Test connection** đã hiển thị trên thẻ MISA WeSign ở màn hình Cài đặt.
  3. Tài khoản MISA eSign có **chứng thư ký số từ xa (Remote Signing / Cloud)** đang hoạt động (không hỗ trợ USB Token thuần) và bạn có đúng mã **`keyAlias` / `CertAlias`** thật của chứng thư (không dùng giá trị mẫu `misa-default`).
  4. Không bao giờ dán `ClientID`, `ClientSecret`, mật khẩu tài khoản MISA hay mã OTP vào chat, issue hay GitHub. Chỉ nhập trực tiếp trên giao diện Cài đặt eSign.

---

## Who does what

- **[OWNER]** approves the live-CA test run in the PO chat, holds DOS's MISA Developer credentials (`ClientID`, `ClientSecret`, MISA eSign username/password, tax code, exact remote certificate `CertAlias`), and enters the 2FA OTP (`122`) or approves the push signing request on the MISA eSign mobile app.
- **[OPERATOR]** verifies `#62` and `#11585` code and deployment prerequisites, toggles `SIGN_LIVE_CA_ENABLED` only when approved, checks redacted logs (zero secrets), and records pass/fail evidence on the tracking issue.
- **[CHECK]** must pass before proceeding to the next step. If any check fails, stop and follow [Rollback and Disable](#5-rollback-and-disable).

---

## 0. Prerequisites and Unlock Checklist

All four blocking prerequisites below must be verified before enabling `SIGN_LIVE_CA_ENABLED=true`:

1. **[CHECK] Legal sign-off (#62), kernel boot-refusal removal, and compose env passthrough:**
   - Confirm issue #62 legal review is signed off and recorded.
   - Confirm the `#62` unlock PR has removed the hard startup refusal on `SIGN_LIVE_CA_ENABLED=true` in `apps/kernel/src/config.ts` (before that PR lands, setting `SIGN_LIVE_CA_ENABLED=true` intentionally throws at kernel startup so live CA cannot be turned on prematurely).
   - Confirm the `#62` / `#11585` unlock PR passes `SIGN_LIVE_CA_ENABLED: ${SIGN_LIVE_CA_ENABLED:-false}` through the deployment compose/environment manifests (`docker-compose*.yml` and `tools/deploy/**`) to both `api` and `worker` services (compose files list environment variables explicitly rather than using `env_file`).
   - While `#62` is unapproved / gate closed, Ludy returns `422 SIGN_LIVE_CA_GATED` (`Live public CA providers require legal sign-off (#62) before activation`).
2. **[CHECK] Worker live MISA adapter, egress, and 2FA OTP boundary (#11585):**
   - Confirm `#11585` is merged and deployed on the target environment with all three wiring pieces:
     - `resolveCaAdapter` in `apps/kernel/src/sign-worker.ts` supplies the live `misa_wesign` adapter via `caAdapters` (without it, `resolveCaAdapter` throws `SIGN_LIVE_CA_GATED` for every non-sandbox provider) and worker egress allows `https://developer.misa.vn`.
     - Worker-backed execution is wired for both live connection testing (`sign.ca.test_connection`) and MISA 2FA OTP verification (`sign.ca.verify_misa_otp`). Background: `apps/kernel/src/rpc.ts` enforces the worker-only secret boundary (#11552) so `ludy_app` (API process) never reads worker-only CA secrets or calls live MISA endpoints directly, returning `503 SIGN_CA_PROVIDER_NOT_READY` until `#11585` routes both operations through the background worker.
     - The MISA WeSign provider card in `apps/app/src/routes/sign-settings.tsx` exposes the live **Test connection** button alongside Save, Disable, and the MISA 2FA OTP form.
3. **[CHECK] MISA Developer account & exact Remote Signing `CertAlias`:**
   - DOS's app is registered and active on `https://developer.misa.vn` with eSign Open API access enabled (if inactive, MISA returns `InActiveAppID` -> `api_not_enabled`).
   - The MISA eSign user holds at least one **active Remote Signing (cloud)** certificate. USB-token-only certificates are refused (`usb_token_unsupported`).
   - Obtain the exact **`keyAlias` / `CertAlias`** of the active remote certificate from the MISA eSign management portal (or from the `GET /esign/v1/certificates/by-userId` response once connected). **Do NOT use `misa-default` for live signing**: `misa-default` is only a UI placeholder that is copied verbatim as `CertAlias` into `POST /esign/v1/signing/hash` (`modules/sign/src/ca.ts`, `packages/sign/src/misa-wesign.ts`) and will fail against MISA if no certificate has that alias.
   - If MISA IP allowlisting is enabled on the Developer portal, confirm the target worker egress IP is allowlisted (otherwise MISA returns `IpNotAllowed` -> `ip_not_allowed`).
4. **[CHECK] Target environment health:**

   ```bash
   curl -s <PUBLIC_URL>/version
   curl -s <PUBLIC_URL>/readyz
   curl -s <PUBLIC_URL>/api/config
   ```

   Verify `/readyz` returns `{"ready":true}` and `/api/config` includes `"sign"` in `"modules"`.

### Enable `SIGN_LIVE_CA_ENABLED` and redeploy

5. **[OPERATOR]** After prerequisites 1-4 pass and the owner approves in the PO chat, set `SIGN_LIVE_CA_ENABLED=true` in the target deployment environment and restart/redeploy both `api` and `worker`.
6. **[CHECK]** Confirm `sign.ca.settings` now reports `liveCaEnabled: true` and `brokerAvailable: true` (the `#62` legal-gate banner is gone and the broker-missing banner is not shown).

---

## 1. Gateway Protocol Reference (`packages/sign/src/misa-wesign.ts`)

When the endpoint URL is set to `https://developer.misa.vn/apis` (the official MISA Developer Open API Gateway), Ludy's `misa_wesign` adapter automatically selects gateway mode with strict HTTPS, host allowlist (`developer.misa.vn`), and `redirect: 'error'`:

| Step | Method & Path (under `https://developer.misa.vn/apis`) | Required Headers | Notes |
| --- | --- | --- | --- |
| 1. Login | `POST /esign/v1/auth/login-api` | `ClientID`, `ClientSecret` | Returns `remoteSigningAccessToken` (or `errorCode: 122` when 2FA OTP is required) |
| 2. 2FA OTP (when `122`) | `POST /esign/v1/auth/two-factor-auth` | `ClientID`, `ClientSecret` | Sends `userName`, `otp`, optional `taxCode` / `id`; returns `remoteSigningAccessToken` |
| 3. List certificates | `GET /esign/v1/certificates/by-userId` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Must use `remoteSigningAccessToken` (never generic MISAID `accessToken`); rejects USB-only certs |
| 4. Submit PDF hash | `POST /esign/v1/signing/hash` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Submits SHA-256 document digest and exact `CertAlias` for remote signing |
| 5. Poll signing status | `GET /esign/v1/signing/status/<externalTxId>` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Polls until signer approves on MISA eSign app and returns CMS/signature bytes |

---

## 2. Configure MISA eSign Connection in Ludy

1. **[OWNER]** Sign in as workspace `owner` or `admin` at `<APP_URL>/<org-slug>/sign/settings`.
2. **[OWNER]** Open the **Digital Signature (CA)** section and locate the **MISA WeSign** card (`sign-ca-provider-misa_wesign`).
3. **[CHECK]** Confirm the `#62` legal-gate banner (`sign-ca-legal-gate-banner`) is gone and the broker-missing banner (`sign-ca-broker-missing-banner`) is not shown.
4. **[OWNER]** Enter the MISA Developer Open API credentials (placeholders below; enter real values only in the browser UI):
   - **Label:** `MISA eSign Live Test`
   - **Certificate ref:** `<MISA_CERT_KEY_ALIAS>` (exact active remote certificate `keyAlias` / `CertAlias` from MISA eSign; NEVER leave `misa-default`)
   - **Client ID:** `<MISA_CLIENT_ID>`
   - **Client Key / Secret:** `<MISA_CLIENT_SECRET>`
   - **Username:** `<MISA_USERNAME>`
   - **Password:** `<MISA_PASSWORD>`
   - **Tax Code (MST):** `<MISA_TAX_CODE>`
   - **Endpoint URL:** `https://developer.misa.vn/apis`
5. **[OWNER]** Click **Save** (`sign-ca-save-misa_wesign`). Complete MFA step-up if prompted.
6. **[CHECK]** Confirm the connection status badge shows **Active** and credentials are sealed in the broker (no plaintext secret is returned to the browser).

---

## 3. Connection Test and 2FA OTP (`122`) Verification

Requires prerequisite #2 (`#11585` worker-backed live test + MISA card Test button).

1. **[OWNER]** Click **Test connection** on the MISA WeSign card (`sign-ca-provider-misa_wesign`).
2. **[CHECK]** Observe the returned `lastTestState`:
   - **`works`:** Login succeeded without 2FA challenge and at least one active Remote Signing certificate was returned via `AuthorizationRM`. Confirm the configured **Certificate ref** matches an active remote certificate's `keyAlias`/`CertAlias`, then proceed to [Section 4](#4-live-end-to-end-pdf-signing-smoke-test).
   - **`signing_needs_person`:** Returned either when MISA requires 2FA OTP verification (error code `122`) OR after a successful login when the account has no certificates or only inactive non-USB certificates (`packages/sign/src/misa-wesign.ts`). Continue with step 3 below.
   - **`wrong_credentials`:** Re-check `ClientID`, `ClientSecret`, `username`, `password`, and `taxCode`.
   - **`api_not_enabled` (`InActiveAppID`):** Enable eSign API on the MISA Developer portal.
   - **`ip_not_allowed` (`IpNotAllowed`):** Allowlist the worker's outbound IP on MISA Developer portal.
   - **`usb_token_unsupported`:** Account only has USB-token certs; provision a Remote Signing (cloud) cert.
   - **`unreachable`:** Transient 429/5xx or network timeout; check worker egress logs.
3. **[OWNER]** When `lastTestState` is `signing_needs_person`:
   - Retrieve the 4-16 character OTP code sent by MISA (SMS / email / MISA eSign authenticator).
   - In the **MISA eSign 2FA OTP (122)** panel (`sign-ca-misa-otp-section`), enter `<OTP_CODE>` into `sign-ca-misa-otp-input` and click **Verify OTP** (`sign-ca-misa-otp-submit`).
   - If no OTP arrives, or `lastTestState` remains `signing_needs_person` after submitting a valid OTP, check in the MISA eSign portal that an **active** Remote Signing (cloud) certificate exists for this user. If not, stop and follow [Rollback and Disable](#5-rollback-and-disable).
4. **[CHECK]** Confirm the worker completes `POST /esign/v1/auth/two-factor-auth`, caches the `remoteSigningAccessToken`, lists active Remote Signing certificates with `AuthorizationRM`, and transitions `lastTestState` to **`works`**.

---

## 4. Live End-to-End PDF Signing Smoke Test

CA PAdES digital signing is triggered by a workspace `owner`/`admin` from the **envelope detail page** *after* the envelope finishes normal signer completion and base sealing (`modules/sign/src/ca.ts`, `apps/app/src/routes/sign-envelope-detail.tsx`).

1. **[OWNER]** In `<APP_URL>/<org-slug>/sign/envelopes`, create a non-production test envelope using a 1-page sample PDF (zero real customer data).
2. **[OWNER]** Add a single test signer (your own email), place one signature field, and send the envelope.
3. **[OWNER]** Open the signing link (`/-/sign#<token>`) and complete the signer ceremony so the envelope transitions to **`completed`** with its base sealed PDF.
4. **[OWNER]** Return to the envelope detail page (`<APP_URL>/<org-slug>/sign/envelopes/<envelopeId>`) as `owner`/`admin`. Note that the envelope page automatically targets the first active non-sandbox CA connection (there is no per-envelope CA selector), so disable any other active live CA connections (VNPT/Viettel) first and confirm the **Apply CA PAdES digital signature** button (`sign-apply-pades-btn`) names MISA before clicking it.
5. **[OWNER]** Approve the remote signing push notification on the MISA eSign mobile app when prompted.
6. **[CHECK]** Verify all of the following:
   - The CA signing request status (`sign-ca-request-status`) transitions from `pending` to **`signed`**.
   - Download the **CA PAdES-sealed PDF** specifically via **`sign-download-pades-btn`** (do not confuse it with the base sealed PDF downloaded before CA signing).
   - Opening the PAdES-sealed PDF from `sign-download-pades-btn` in Adobe Acrobat Reader shows a valid PAdES signature chained to the MISA CA certificate (valid signature panel, no byte-range tamper error).
   - Compute the local SHA-256 of the downloaded PAdES PDF (`shasum -a 256 <pades-file.pdf>`) and confirm it matches the **PAdES PDF SHA-256** (`pades_sha256`) shown on the envelope detail page. (Note: `<APP_URL>/-/sign/verify` currently matches only the base sealed PDF hash `sealed_sha256`; verify the base sealed PDF `-sealed.pdf` on `/-/sign/verify` separately, as `pades_sha256` lookup in the public verifier is a separate follow-up.)
   - Worker and API logs contain **zero** occurrences of `ClientSecret`, `password`, `otp`, or `AuthorizationRM` bearer values.

---

## 5. Rollback and Disable

If any check fails or after the live verification smoke test is complete:

1. **[OWNER]** Per-org immediate stop: in `<APP_URL>/<org-slug>/sign/settings`, click **Disable** on the MISA WeSign card to immediately stop new live CA requests for the org (existing completed and PAdES-sealed envelopes remain intact and verifiable).
2. **[OPERATOR]** Environment-wide rollback: set `SIGN_LIVE_CA_ENABLED=false` (or remove `SIGN_LIVE_CA_ENABLED`) in the target deployment environment's `api` and `worker` configuration, then restart/redeploy both `api` and `worker` so `sign.ca.settings` reports `liveCaEnabled: false` and non-sandbox providers return `422 SIGN_LIVE_CA_GATED` again.
3. **[OWNER]** If any test credential was suspected of exposure, rotate `ClientSecret` on `https://developer.misa.vn` and update or revoke the connection in Ludy immediately.
