<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: App Store and Google Play Release (Owner-Operated)

For [#4888](https://github.com/DOS/Ludy/issues/4888) and [#5661](https://github.com/DOS/Ludy/issues/5661) ([ADR-0059](../adr/0059-ludy-mobile-and-desktop-client-roadmap.md), [desktop-mobile-apps.md](../plan/desktop-mobile-apps.md)).

> **Owner-operated runbook only.** No agent executes App Store Connect, Google Play Console, or Expo/EAS submission steps, and no agent handles developer accounts, Apple certificates, provisioning profiles, Google Play upload keystores, APNs/FCM keys, or EAS project IDs. **Zero secrets, keys, project IDs, tokens, or real personal data belong in this repository.**

**What was verified when writing this document:** All app behavior, storage keys, permission strings, coworker names, and web routes cited below were verified directly against `apps/mobile/`, `apps/app/src/`, `apps/web/src/`, and `apps/kernel/` in this repository. External store dashboard form names and console button labels are based on standard App Store Connect, Google Play Console, and Expo EAS workflows and must be confirmed by the owner directly inside each dashboard before submitting.

Related docs:
- Internal testing (TestFlight and Play internal track): [testflight-play-runbook.md](./testflight-play-runbook.md)
- Bilingual store metadata (`vi` and `en`) for v0.1.0: [store-listings.md](./store-listings.md)
- Native push contract and Cloud relay hand-off: [push-runbook.md](./push-runbook.md)

---

## 1. Hard Pre-Submission Gate (#62)

Before submitting Ludy Mobile to the public Apple App Store or Google Play Store, **all** items below must be cleared:

1. **Legal clearance on AGPL-3.0-only store distribution ([#62](https://github.com/DOS/Ludy/issues/62)):**
   - **HARD BLOCKER:** Do not submit to public App Store or Google Play production tracks until legal counsel answers issue `#62` on distributing an `AGPL-3.0-only` app under Apple App Store and Google Play terms (and whether a store exception or copyright-holder licensing notice is required).
   - Until `#62` is cleared, store distribution stays restricted to owner-controlled internal testing (TestFlight and Google Play internal track; see [testflight-play-runbook.md](./testflight-play-runbook.md)).
   - **Authorship & dependency rule:** Until `#62` is answered, public store builds may contain **only owner-authored code** (no unreviewed third-party PR contributions while `CLA.md` is draft) and all `apps/mobile` npm dependencies must remain permissively licensed (MIT, Apache-2.0, or BSD; currently verified in `apps/mobile/package.json` and `apps/mobile/README.md`).
2. **Owner developer accounts & app records:**
   - Apple Developer Program organization account with App Store Connect record for bundle ID `vn.ludy.app`.
   - Google Play Console organization account with app record for package `vn.ludy.app`.
   - Expo / EAS account owned by the project owner (EAS project ID stays in the owner's EAS account/environment, never committed to `apps/mobile/app.config.ts`).
3. **Public URLs & publisher contact:**
   - **Privacy Policy URL:** `https://ludy.vn/privacy` (served by `apps/web` in Vietnamese and English from `apps/web/src/content/privacy-vi.ts` and `privacy-en.ts`). Must be reviewed by legal counsel (`#62`) before public store submission.
   - **Support & Marketing URL:** `https://ludy.vn`
   - **Publisher support mailbox:** Verified role mailbox owned by the operator (configured in App Store Connect and Google Play Console; not hardcoded with personal emails in repo).
4. **Binary release prerequisites in `apps/mobile`:**
   - App icon and splash screen assets added and verified.
   - Native camera/photo permission strings (`NSCameraUsageDescription`, `NSPhotoLibraryUsageDescription`) and `runtimeVersion` (`policy: 'appVersion'`) configured in `apps/mobile/app.config.ts`, plus `apps/mobile/eas.json` profiles (`development`, `preview`, `production`) present before running store binary builds.
5. **Verified demo workspace & reviewer credentials:**
   - Owner prepares a dedicated review account and sample organization in the owner's password manager / App Review Information console (never committed to Git). See Section 3 below.

---

## 2. Apple App Store & Google Play Compliance Checklist

### 2.1 Apple App Review Guideline 4.8 (Sign in with Apple Exemption)

- **How Ludy Mobile authenticates:** Ludy Mobile signs in solely via **DOS ID** (Ludy's first-party enterprise/organization OAuth 2.0 Authorization Code + PKCE S256 flow) opened in the system browser (`ASWebAuthenticationSession` on iOS, Chrome Custom Tabs on Android) with exact redirect URI `vn.ludy.app://oauth-login/callback` (`apps/mobile/app.config.ts`, `apps/mobile/src/auth/oauth.ts`).
- **Exemption basis under Guideline 4.8:** Ludy Mobile does **not** use any third-party or consumer social login service (no Google Sign-In, Facebook Login, GitHub consumer login, etc.). It strictly authenticates existing company/organization members using the organization's own first-party workspace identity system (DOS ID or the customer organization's self-hosted Ludy identity server). Under Apple App Review Guideline 4.8, apps that exclusively use the company's own account setup/sign-in system for business/enterprise workspaces are exempt from offering Sign in with Apple.
- **App Review Notes template (copy-paste into App Store Connect):**

```text
Authentication / Guideline 4.8 Exemption Note:
Ludy is a B2B companion workspace app for businesses and one-person companies using Ludy Business OS. Users sign in exclusively with their company's existing first-party Ludy / DOS ID organization workspace account via OAuth 2.0 + PKCE in ASWebAuthenticationSession (redirect URI: vn.ludy.app://oauth-login/callback). The app does not offer any third-party or consumer social login options (no Google, Facebook, or other social sign-in providers). Therefore, per App Review Guideline 4.8, Sign in with Apple is not required.
```

### 2.2 Apple App Review Guideline 3.1.1 (No In-App Purchases / B2B Companion App)

- **Business model in the iOS app:** Ludy Mobile is a companion client for organizations that already operate a Ludy workspace (either on Ludy Cloud `app.ludy.vn` or self-hosted).
- **Zero digital purchases:** The iOS app sells **zero** digital goods, subscriptions, AI credit top-ups, or feature unlocks inside the app.
- **Zero external payment or pricing links:** The iOS UI contains **no** in-app purchase SDKs, **no** pricing tables, **no** upgrade buttons, and **no** links to external checkout or subscription billing pages. External browser hand-offs (`"Mở trên web"` / `"Open on web"`) open only the user's authenticated workspace operational screens (such as multi-channel social posts, foreign-currency invoice exchange rates, or organization data settings).
- **App Review Notes template (copy-paste into App Store Connect):**

```text
Business Model / Guideline 3.1.1 Note:
Ludy Mobile is a companion enterprise/SME workspace client for existing Ludy organizations (similar to B2B workspace tools). Users cannot purchase subscriptions, plans, or digital content inside the iOS app, and the iOS UI contains no pricing pages, checkout flows, or external purchase links. All workspace provisioning and administration occur outside the app by organization owners on the web.
```

### 2.3 Apple Guideline 5.1.1(v) & Google Play Account Deletion Declaration

Apple Guideline 5.1.1(v) and Google Play's Account Deletion policy require clear user-initiated account/data deletion paths and transparent disclosure of any statutory retention.

1. **In-app local disconnect & device wipe (`Sign out` / `Đăng xuất`):**
   - Tapping `Sign out` (`Đăng xuất`) from the unlocked app sends a server session revocation (`me.get` followed by `sessions.revoke` when online) and wipes all local credentials and cached data on the device (`ludy.session.v1` and `ludy.capture.queue.*` in `expo-secure-store` via `apps/mobile/src/auth/vault.ts` and `apps/mobile/src/screens/capture/queue.ts`, plus TanStack Query / read caches).
   - Signing out from the lock screen wipes local secure storage and caches immediately; the session can also be revoked remotely from Ludy Web under connected devices.
2. **Direct authenticated web paths for PDPL erasure & org offboarding:**
   - **Personal-data finder & PDPL erasure:** `/o/<orgSlug>/personal-data` (`apps/app/src/routes/personal-data.tsx`, linked from `/o/<orgSlug>/settings/data`). Allows members/admins to locate and erase personal data (`handling: 'erase'`), conversation records, and meeting data under Vietnam's Personal Data Protection Law (PDPL).
   - **Full organization offboarding & deletion (Owner):** `/o/<orgSlug>/settings/data` (`SettingsDataPage` -> `Offboarding` in `apps/app/src/routes/settings/pages.tsx`). Deletes the organization workspace via `ludy_kernel.org_purge`, which cascades across tenant tables and native push registrations (`ludy_kernel.native_push_device`, `ludy_kernel.native_push_sent`).
   - **Google Play Console "Delete account URL":** Enter the public Cloud deletion guidance / entry URL (`https://ludy.vn/privacy` or the authenticated web workspace deletion path once published on `ludy.vn/privacy` with clear instructions for signed-in users and support fallback for users who cannot sign in).
3. **Statutory Vietnamese accounting retention (`keep_legal`) explanation for reviewers:**
   - Be transparent with both Apple and Google Play reviewers: under Vietnam's **Law on Accounting (`Luật Kế toán 88/2015/QH13`)** and **Circular `TT133/2016/TT-BTC`**, finalized accounting vouchers, general ledger entries, tax declarations, and e-invoice records belonging to a legal business entity are classified as `keep_legal` in Ludy's personal-data registry (`packages/kernel/src/personal-data.ts`). Those statutory accounting records cannot be erased by an individual user request during the mandatory retention window (up to 10 years), while personal contact details (`erase`), unsealed drafts, authentication sessions, and push device tokens are deleted immediately upon erasure or organization offboarding.
   - Include the explanation below in App Review Notes and the Google Play Account Deletion form:

```text
Account & Data Deletion Note (Guideline 5.1.1(v) & Google Play):
1. In-app disconnect & local wipe: Users can sign out at any time inside the app, which revokes the mobile device session on the server and wipes all locally stored tokens, receipt queues, and offline caches from Keychain/Keystore.
2. Personal data & workspace deletion: Authenticated users and workspace owners can trigger personal-data erasure (/o/<orgSlug>/personal-data) or full organization deletion (/o/<orgSlug>/settings/data) directly via Ludy Web, or request deletion through https://ludy.vn/privacy.
3. Statutory retention disclosure: Under Vietnamese Law on Accounting (88/2015/QH13) and Circular TT133/2016/TT-BTC, finalized corporate accounting vouchers and tax/e-invoice records are retained strictly as required by law (keep_legal), while personal user credentials, sessions, push device tokens, and non-statutory personal data are permanently erased.
```

### 2.4 Google Play Data Safety & Apple App Privacy Mapping

Declare **honestly and strictly in line with the mobile source code**. Never claim zero collection when session auth or user-initiated receipt uploads occur.

| Data / Device Capability | Code Implementation | Leaves Device? | Shared with 3rd Parties? | Store Declaration Notes |
| --- | --- | --- | --- | --- |
| **Authentication & Session Tokens** | `apps/mobile/src/auth/vault.ts` stores `refreshToken`, `serverUrl`, OAuth endpoints, `orgSlug`, and `userId` in `expo-secure-store` (iOS Keychain / Android Keystore, `allowBackup: false`). Access token stays in memory only. | Only bearer tokens over HTTPS to user's configured Ludy server (`api.ludy.vn` or self-hosted). | **No** | App functionality only. Encrypted at rest (Keychain/Keystore) and in transit (HTTPS/TLS). User can revoke/delete via sign-out or Settings. |
| **Biometric Authentication** | `apps/mobile/src/platform/local-auth.ts` (`expo-local-authentication`) and `NSFaceIDUsageDescription` in `app.config.ts`. | **Never** | **No** | OS handles Face ID / fingerprint / passcode locally; Ludy never reads or transmits biometric templates. Not collected by Ludy. |
| **Receipts / Invoice Files & Queue Metadata** | `apps/mobile/src/screens/capture/queue.ts` stores queue metadata (filename, MIME type, size, optional short note, optional decimal amount hint, idempotency key, safe local URI) chunked in `expo-secure-store` scoped by `(serverUrl, orgId, userId)`. Raw image bytes stay in memory only and upload solely to the user's org (`Chứng từ`). | Yes, user-initiated uploads go over HTTPS to the user's Ludy server. | **No** | User-initiated Photos/Files for app functionality (accounting document capture). Encrypted in transit; wiped locally on sign-out. |
| **Customer / Contact & Inbox Content** | Cached read-only on device per `(serverUrl, orgSlug, userId)` for offline viewing; replies and quick notes are user-initiated HTTPS calls to the user's Ludy server. | Only between device and the user's Ludy server. | **No** | Enterprise workspace data processed on behalf of the user's organization; never sold or used for ads. |
| **Push Notification Token (Cloud relay)** | `apps/mobile/src/push/registration.ts` registers APNs/FCM token with `notifications.nativePush.register`. Payloads are strictly content-free (`"Có 1 hội thoại mới"`, `"Có 1 đề xuất cần duyệt"`). | Sent to user's Ludy server (Cloud relay via APNs/FCM when enabled). | Only APNs/FCM transport delivery | Device identifier / push token used strictly for app notifications; classified `sensitive` and deleted on sign-out/session revoke. |
| **Analytics, Ads, Tracking SDKs** | None installed (`apps/mobile/package.json`). | **None** | **None** | **Zero** third-party ad SDKs, **zero** analytics/crash trackers, **zero** `IDFA` / `AD_ID`, **zero** cross-app tracking. |

### 2.5 Camera, Photo Library & Reviewer Demo Checklist

1. **iOS `Info.plist` usage descriptions (`apps/mobile/app.config.ts`):**
   - `NSFaceIDUsageDescription` (already configured): `'Ludy dùng Face ID để mở khóa ứng dụng và xác nhận các việc quan trọng. Dữ liệu khuôn mặt không rời khỏi điện thoại.'`
   - `NSCameraUsageDescription` (required before binary store build with native camera): `'Ludy cần quyền máy ảnh để bạn chụp hóa đơn, biên lai và gửi vào Chứng từ của công ty.'`
   - `NSPhotoLibraryUsageDescription` (required before binary store build with native photo picker): `'Ludy cần quyền thư viện ảnh để bạn chọn ảnh hóa đơn, biên lai đã lưu và tải lên Chứng từ.'`
2. **Android permissions (`apps/mobile/app.config.ts`):**
   - `allowBackup: false` is already set so encrypted Keystore ciphertext is never backed up to another device.
   - Keep camera/media picker permissions scoped strictly to user-initiated receipt capture (`expo-image-picker` / native media bridge, no broad `READ_MEDIA_IMAGES` background scanning if using Android system photo picker).
3. **Owner pre-submission reviewer demo checklist (credentials stay in App Review console only, never in Git):**
   - Create a dedicated review user in a clean demo organization on the review environment (with `DOS ID` login active and clear 2FA/step-up instructions if MFA is required on test approvals).
   - Seed at least:
     - 1 pending approval item in `Cần duyệt` (Approvals) that does not trigger destructive production effects.
     - 1 sample customer thread in `Hội thoại` (Engage Inbox).
     - 1 sample contact with an open deal in `Khách` (Contacts).
   - Provide step-by-step reviewer instructions explaining:
     1. Tap `Tiếp tục với DOS ID` (`Continue with DOS ID`) and sign in with the provided demo credentials.
     2. Observe biometric/passcode app lock prompt (`Face ID` / `Touch ID` / device passcode).
     3. Browse the 4 tabs (`Duyệt` / `Approvals`, `Hội thoại` / `Inbox`, `Chụp CT` / `Capture`, `Khách` / `Contacts`).
     4. Test Receipt Capture (`Chụp CT`) using camera or sample receipt image in Photo Library.

---

## 3. Owner EAS Build, EAS Update, and Rollback Procedures

### 3.1 Alignment with `apps/mobile/app.config.ts` and `eas.json`

Currently in `apps/mobile/app.config.ts`:
- `name`: `'Ludy'`
- `slug`: `'ludy'`
- `version`: `'0.1.0'`
- `scheme`: `'vn.ludy.app'`
- `ios.bundleIdentifier`: `'vn.ludy.app'`
- `ios.config.usesNonExemptEncryption`: `false`
- `android.package`: `'vn.ludy.app'`
- `android.allowBackup`: `false`

Before running store builds, ensure `apps/mobile/app.config.ts` includes `runtimeVersion: { policy: 'appVersion' }` and `apps/mobile/eas.json` defines these three non-secret build profiles (with zero tokens, passwords, or private keys committed):

| Profile | Distribution / Purpose | EAS Update Channel | Environment |
| --- | --- | --- | --- |
| `development` | Internal dev client for simulators/devices | `development` | Dev/sandbox server or `EXPO_PUBLIC_LUDY_CUSTOM_SERVER=1` |
| `preview` | Internal QA, TestFlight / Play internal validation | `preview` | `EXPO_PUBLIC_LUDY_URL=https://api.ludy.vn` (or staging API) |
| `production` | App Store Connect & Google Play release binaries | `production` | `EXPO_PUBLIC_LUDY_URL=https://api.ludy.vn` |

> **Self-hosted rule reminder:** Public App Store and Google Play builds set `EXPO_PUBLIC_LUDY_URL=https://api.ludy.vn` (Cloud-locked, no server URL input field). Self-hosting operators build from source with `EXPO_PUBLIC_LUDY_CUSTOM_SERVER=1` and register `vn.ludy.app://oauth-login/callback` on their own OAuth App (see [apps/mobile/README.md](../../apps/mobile/README.md) and [testflight-play-runbook.md](./testflight-play-runbook.md)).

### 3.2 Building and Submitting Store Binaries (Owner Terminal Only)

Run from a clean checkout of the approved release commit/tag (never with uncommitted edits or local secrets in tracked files):

1. Authenticate with Expo (owner account only):
   ```bash
   cd apps/mobile
   eas login
   ```
2. Build production binaries (Apple & Google signing credentials managed interactively in the owner's EAS account):
   ```bash
   eas build --platform ios --profile production
   eas build --platform android --profile production
   ```
3. Verify the internal build first on real devices (see Acceptance in [testflight-play-runbook.md](./testflight-play-runbook.md)).
4. Submit binaries manually (only after `#62` legal clearance for public stores):
   ```bash
   eas submit --platform ios --profile production
   eas submit --platform android --profile production
   ```
   - Note: For Google Play's very first upload of `vn.ludy.app`, upload the `.aab` manually in Google Play Console to initialize the app record before using `eas submit --platform android`.
   - Use staged rollout on Google Play (for example 10% -> 50% -> 100%) and phased release on App Store Connect for production releases.

### 3.3 EAS Update (OTA) Workflow (`preview` -> `production`)

Because `runtimeVersion` uses the `appVersion` policy (`0.1.0`), OTA updates target only binaries sharing that exact `version`.

1. **Publish to `preview` first** and test on an internal TestFlight / Play internal device running the matching `appVersion`:
   ```bash
   cd apps/mobile
   eas update --channel preview --message "v0.1.0 hotfix: <short description>"
   ```
2. **Verify on real iOS and Android preview builds** (cold-start twice, confirm updated bundle loads, test sign-in lock, approvals, inbox, capture, contacts).
3. **Publish or promote to `production`:**
   ```bash
   eas update --channel production --message "v0.1.0 hotfix: <short description>"
   ```
   (Or promote the verified update group directly from the `preview` branch/group to the `production` channel in EAS via `eas channel:edit` / `eas update:republish`.)

### 3.4 Rollback Procedures

- **OTA (JS/assets) rollback:**
  1. List recent update groups on the `production` channel:
     ```bash
     eas update:list --branch production
     ```
  2. Republish the last known-good update group immediately:
     ```bash
     eas update:republish --group <last-good-group-id> --destination-channel production
     ```
  3. Confirm on a production device after two app restarts that the previous JS bundle is restored.
- **Native binary rollback:**
  - If a regression is in native code, halt the staged rollout in Google Play Console and pause phased release in App Store Connect.
  - Apple and Google do not allow downgrading `version` / `buildNumber` / `versionCode` in-place; fix forward in code, increment the build number / patch version, and submit a new `production` binary build.

### 3.5 Strict Binary-vs-OTA Rule

**NEVER ship any of the following via EAS Update (OTA).** Any change below **requires a full new binary build** (`eas build ... --profile production`) and store submission:

- Bumping `version` (`appVersion`) in `apps/mobile/app.config.ts` or `apps/mobile/package.json`.
- Adding, removing, or modifying native Expo modules or native dependencies (for example `expo-local-authentication`, `expo-secure-store`, `expo-web-browser`, image/camera pickers, push notification native modules).
- Changing Expo SDK version or React Native version.
- Editing `ios.infoPlist` permission strings (`NSFaceIDUsageDescription`, `NSCameraUsageDescription`, `NSPhotoLibraryUsageDescription`), `ios.bundleIdentifier`, `android.package`, `android.permissions`, `android.allowBackup`, or `scheme` (`vn.ludy.app`).
- Changing app icons or native splash screens.

OTA (`eas update`) is strictly for pure JavaScript, TypeScript, i18n copy, and JS-bundled asset fixes compatible with the installed binary's native runtime.
