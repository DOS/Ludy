<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: Live MISA eSign Remote Signing Verification (`developer.misa.vn/apis`)

Issue #11874 (Wave 38E, Slice 111). Step-by-step verification procedure for testing live MISA eSign / WeSign remote PDF digital signing (PAdES) through the official MISA Developer Open API Gateway (`https://developer.misa.vn/apis`) once legal sign-off (#62) and the worker-only 2FA OTP execution boundary (#11585) are complete.

This runbook is a Production / live-CA credential procedure ([contributing.md](../contributing.md#production-secret-and-credential-steps)): run it only after the owner explicitly approves the step list in the running Product Owner chat.

Public repository rule: NEVER commit real `ClientID`, `ClientSecret`, `AuthorizationRM` tokens, MISA account passwords, OTP codes, internal hosts, or customer data to this file, an issue, a PR, or chat.

---

## Tóm tắt dành cho chủ sở hữu (Tiếng Việt)

- **Mục đích:** Hướng dẫn từng bước kiểm thử ký số từ xa thật qua cổng **MISA Open API** (`https://developer.misa.vn/apis`) bằng tài khoản Developer của DOS, sau khi mở khóa pháp lý **#62** và hoàn tất luồng worker cho OTP 2FA **#11585**.
- **Ludy không phải CA/CeCA:** Ludy chỉ kết nối vào dịch vụ ký số từ xa (Remote Signing) hợp pháp do MISA cung cấp; mọi khóa bí mật của chứng thư số vẫn nằm trên HSM của MISA và người ký vẫn phải xác nhận trên ứng dụng MISA eSign (hoặc OTP 2FA mã lỗi `122`).
- **Điều kiện bắt buộc trước khi chạy:**
  1. Hồ sơ pháp lý **#62** đã được duyệt và bật cờ cho phép CA thật (`signLiveCaEnabled`).
  2. Hạng mục **#11585** đã hoàn tất (xác thực OTP 2FA MISA chạy qua tiến trình `worker` giữ khóa bí mật riêng, không gọi trực tiếp từ `api` / `ludy_app`).
  3. Tài khoản MISA eSign có **chứng thư ký số từ xa (Remote Signing / Cloud)** đang hoạt động (không hỗ trợ USB Token thuần).
- **Quy tắc an toàn:** Không bao giờ dán `ClientID`, `ClientSecret`, mật khẩu tài khoản MISA hay mã OTP vào chat, issue hay GitHub. Chỉ nhập trực tiếp trên giao diện Cài đặt eSign (hoặc kho bí mật được duyệt).

---

## Who does what

- **[OWNER]** approves the live-CA test run in the PO chat, holds DOS's MISA Developer credentials (`ClientID`, `ClientSecret`, MISA eSign username/password, tax code), and enters the 2FA OTP (`122`) or approves the push signing request on the MISA eSign mobile app.
- **[OPERATOR]** verifies `#62` and `#11585` prerequisites, checks deployment readiness and logs (redacted, zero secrets), and records pass/fail evidence on the tracking issue.
- **[CHECK]** must pass before proceeding to the next step. If any check fails, stop and follow [Rollback and Disable](#5-rollback-and-disable).

---

## 0. Prerequisites and Unlock Checklist

1. **[CHECK] Legal sign-off (#62):**
   - Confirm issue #62 legal review is signed off and recorded.
   - Confirm the target environment has live public CA activation enabled (`liveCaEnabled: true` in `sign.ca.settings`) and the credential broker available (`brokerAvailable: true`).
   - While `#62` is closed/unapproved, Ludy returns `422 SIGN_LIVE_CA_GATED` (`Live public CA providers require legal sign-off (#62) before activation`).
2. **[CHECK] Worker-only secret boundary (#11585):**
   - Confirm `#11585` is merged and deployed on the target environment.
   - Background: `apps/kernel/src/rpc.ts` (`sign.ca.verify_misa_otp`) enforces the worker-only secret boundary (#11552): `ludy_app` (the API process) must never call worker-only `ca_connection_secret_get` or perform live MISA OTP calls directly. Until `#11585` moves live MISA 2FA OTP execution into the background worker, `sign.ca.verify_misa_otp` intentionally returns `503 SIGN_CA_PROVIDER_NOT_READY`.
3. **[CHECK] MISA Developer account & Remote Signing certificate:**
   - DOS's app is registered and active on `https://developer.misa.vn` with eSign Open API access enabled (if inactive, MISA returns `InActiveAppID` -> `api_not_enabled`).
   - The MISA eSign user holds at least one **active Remote Signing (cloud)** certificate. USB-token-only certificates are refused (`usb_token_unsupported`).
   - If MISA IP allowlisting is enabled on the Developer portal, confirm the target worker egress IP is allowlisted (otherwise MISA returns `IpNotAllowed` -> `ip_not_allowed`).
4. **[CHECK] Target environment health:**

   ```bash
   curl -s <PUBLIC_URL>/version
   curl -s <PUBLIC_URL>/readyz
   curl -s <PUBLIC_URL>/api/config
   ```

   Verify `/readyz` returns `{"ready":true}` and `/api/config` includes `"sign"` in `"modules"`.

---

## 1. Gateway Protocol Reference (`packages/sign/src/misa-wesign.ts`)

When the endpoint URL is set to `https://developer.misa.vn/apis` (the official MISA Developer Open API Gateway), Ludy's `misa_wesign` adapter automatically selects gateway mode with strict HTTPS, host allowlist (`developer.misa.vn`), and `redirect: 'error'`:

| Step | Method & Path (under `https://developer.misa.vn/apis`) | Required Headers | Notes |
| --- | --- | --- | --- |
| 1. Login | `POST /esign/v1/auth/login-api` | `ClientID`, `ClientSecret` | Returns `remoteSigningAccessToken` (or `errorCode: 122` when 2FA OTP is required) |
| 2. 2FA OTP (when `122`) | `POST /esign/v1/auth/two-factor-auth` | `ClientID`, `ClientSecret` | Sends `userName`, `otp`, optional `taxCode` / `id`; returns `remoteSigningAccessToken` |
| 3. List certificates | `GET /esign/v1/certificates/by-userId` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Must use `remoteSigningAccessToken` (never generic MISAID `accessToken`); rejects USB-only certs |
| 4. Submit PDF hash | `POST /esign/v1/signing/hash` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Submits SHA-256 document digest for remote signing |
| 5. Poll signing status | `GET /esign/v1/signing/status/<externalTxId>` | `ClientID`, `ClientSecret`, `AuthorizationRM: Bearer <remoteSigningAccessToken>` | Polls until signer approves on MISA eSign app and returns CMS/signature bytes |

---

## 2. Configure MISA eSign Connection in Ludy

1. **[OWNER]** Sign in as workspace `owner` or `admin` at `<APP_URL>/<org-slug>/sign/settings`.
2. **[OWNER]** Open the **Digital Signature (CA)** section and locate the **MISA WeSign** card (`sign-ca-provider-misa_wesign`).
3. **[CHECK]** Confirm the `#62` legal-gate banner (`sign-ca-legal-gate-banner`) is gone and the broker-missing banner (`sign-ca-broker-missing-banner`) is not shown.
4. **[OWNER]** Enter the MISA Developer Open API credentials (placeholders below; enter real values only in the browser UI):
   - **Label:** `MISA eSign Live Test`
   - **Certificate ref:** `misa-default` (or the specific remote certificate serial/ref)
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

1. **[OWNER]** Trigger **Test connection** for the MISA WeSign connection.
2. **[CHECK]** Observe the returned `lastTestState`:
   - **`works`:** Login succeeded without 2FA challenge and at least one active Remote Signing certificate was returned via `AuthorizationRM`. Proceed to [Section 4](#4-live-end-to-end-pdf-signing-smoke-test).
   - **`signing_needs_person` (MISA error code `122`):** MISA requires 2FA OTP verification for this account/device. Continue with step 3 below.
   - **`wrong_credentials`:** Re-check `ClientID`, `ClientSecret`, `username`, `password`, and `taxCode`.
   - **`api_not_enabled` (`InActiveAppID`):** Enable eSign API on the MISA Developer portal.
   - **`ip_not_allowed` (`IpNotAllowed`):** Allowlist the worker's outbound IP on MISA Developer portal.
   - **`usb_token_unsupported`:** Account only has USB-token certs; provision a Remote Signing (cloud) cert.
   - **`unreachable`:** Transient 429/5xx or network timeout; check worker egress logs.
3. **[OWNER]** When `lastTestState` is `signing_needs_person`:
   - Retrieve the 4-16 character OTP code sent by MISA (SMS / email / MISA eSign authenticator).
   - In the **MISA eSign 2FA OTP (122)** panel (`sign-ca-misa-otp-section`), enter `<OTP_CODE>` into `sign-ca-misa-otp-input` and click **Verify OTP** (`sign-ca-misa-otp-submit`).
4. **[CHECK]** Confirm the worker completes `POST /esign/v1/auth/two-factor-auth`, caches the `remoteSigningAccessToken`, lists active Remote Signing certificates with `AuthorizationRM`, and transitions `lastTestState` to **`works`**.

---

## 4. Live End-to-End PDF Signing Smoke Test

1. **[OWNER]** In `<APP_URL>/<org-slug>/sign/envelopes`, create a non-production test envelope using a 1-page sample PDF (zero real customer data).
2. **[OWNER]** Add a single test signer (your own email), place one signature field, and send the envelope.
3. **[OWNER]** Open the signing link (`/-/sign#<token>`), complete the ceremony, and trigger CA PAdES sealing via the active `misa_wesign` connection.
4. **[OWNER]** Approve the remote signing push notification on the MISA eSign mobile app when prompted.
5. **[CHECK]** Verify all of the following:
   - The envelope transitions to `completed` and the sealed PDF downloads cleanly.
   - Opening the sealed PDF in Adobe Acrobat Reader shows a valid PAdES signature chained to the MISA CA certificate (green checkmark / valid signature panel, no byte-range tamper error).
   - `<APP_URL>/-/sign/verify` validates the sealed PDF SHA-256 hash and audit trail.
   - Worker and API logs contain **zero** occurrences of `ClientSecret`, `password`, `otp`, or `AuthorizationRM` bearer values.

---

## 5. Rollback and Disable

If any check fails or after the live verification smoke test is complete:

1. **[OWNER]** In `<APP_URL>/<org-slug>/sign/settings`, click **Disable** on the MISA WeSign card to immediately stop new live CA requests for the org (existing completed/sealed envelopes remain intact and verifiable).
2. **[OPERATOR]** If the issue affects all orgs on the environment, disable the live CA gate flag (`signLiveCaEnabled = false`) and redeploy using [pilot-enable-sign.md](pilot-enable-sign.md).
3. **[OWNER]** If any test credential was suspected of exposure, rotate `ClientSecret` on `https://developer.misa.vn` and update or revoke the connection in Ludy immediately.
