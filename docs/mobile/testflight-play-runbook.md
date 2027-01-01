# Runbook: TestFlight and Play internal track (owner steps, not run by agents)

For [#4880](https://github.com/DOS/Ludy/issues/4880). These steps use the owner's Apple, Google Play and Expo accounts. No agent runs them, and no key, certificate or token goes into this repository.

## 1. Register the redirect URI on the OAuth App

In the identity provider's OAuth App of the deployment (the one whose client id is `AUTH_OAUTH_CLIENT_ID`), add the redirect URI `vn.ludy.app://oauth-login/callback`, exactly. The deployment runs `AUTH_SIGN_IN=oauth`. Check: opening the app's sign-in must reach the DOS ID page, not an "invalid redirect" error.

## 2. Build settings

- Cloud build: set `EXPO_PUBLIC_LUDY_URL=https://api.ludy.vn` in the EAS build profile (a public address). A build for one self-hosting operator sets `EXPO_PUBLIC_LUDY_CUSTOM_SERVER=1` instead (the app then asks for the server address) and registers its redirect URI on that operator's OAuth App only, never on Cloud's. With neither variable the app refuses to sign in.
- Bundle id and Android package: `vn.ludy.app` (`apps/mobile/app.config.ts`).
- Add the app icon and splash before a store submission (not in this slice).

## 2a. GitHub Actions cloud build workflow (optional, no local Mac needed)

`.github/workflows/mobile-eas-build.yml` (`workflow_dispatch` only) runs secret-free validation and can queue Expo EAS Cloud builds without local Xcode or Android Studio. It never calls `eas submit` or `--auto-submit`.

One-time owner setup uses two **protected GitHub Environments** (do **not** store `EXPO_TOKEN` as an unprotected repository-level secret) in GitHub Settings -> Environments:

- `mobile-preview`: required reviewers enabled; deployment branches restricted to `dev` and `main`.
- `mobile-release`: required reviewers enabled; deployment branch restricted to `main` only.

Configure these secrets inside **each** environment you enable (`mobile-preview` for `profile=preview`, `mobile-release` for `profile=production`):

1. `EXPO_TOKEN` (required for `mode=build`): Expo Robot / Personal Access Token with build permission on the owner's Expo organization.
2. `EXPO_PUBLIC_EAS_PROJECT_ID` (required for `mode=build`): the EAS project UUID from Expo dashboard (`apps/mobile/eas.json` and `apps/mobile/app.config.ts` intentionally omit it).
3. `EXPO_PUBLIC_EAS_UPDATES_URL` (optional): HTTPS EAS Updates endpoint URL (without credentials) if OTA updates are configured.

Important Expo EAS setup before the first `mode=build` run:

- **Remote EAS Environment Variables:** `eas build` reads GitHub Actions env vars only locally when resolving the project to upload; the remote EAS builder re-evaluates `apps/mobile/app.config.ts` using only `eas.json` `env` and Expo EAS Environment Variables. Mirror `EXPO_PUBLIC_EAS_PROJECT_ID` and (if using OTA updates) `EXPO_PUBLIC_EAS_UPDATES_URL` in the matching Expo EAS `preview` and `production` environments so `extra.eas.projectId` and `updates.url` are kept on remote builds. Never copy `EXPO_TOKEN` into EAS Environment Variables.
- **iOS signing prerequisites for `--non-interactive`:** Because `profile=preview` uses `distribution: internal` and `profile=production` uses `distribution: store`, running `platform=all` or `platform=ios` requires Apple signing credentials and the matching provisioning profile (ad-hoc with registered test device UDIDs for `preview`, App Store distribution for `production`) to already exist in the owner's EAS account. Before iOS credentials are configured, trigger Android only with `-f platform=android`.

Manual workflow commands:

```bash
# Secret-free validation on any branch (typecheck, unit tests, eas.json and app.config.ts checks)
gh workflow run mobile-eas-build.yml --ref dev -f mode=validate -f platform=all -f profile=preview

# Internal preview Android build only (before iOS ad-hoc credentials are configured on EAS)
gh workflow run mobile-eas-build.yml --ref dev -f mode=build -f platform=android -f profile=preview

# Internal preview cloud build for iOS and Android (enforced: dev or main, mobile-preview approval)
gh workflow run mobile-eas-build.yml --ref dev -f mode=build -f platform=all -f profile=preview

# Production cloud build (enforced: refs/heads/main only, mobile-release approval)
gh workflow run mobile-eas-build.yml --ref main -f mode=build -f platform=all -f profile=production
```

If `EXPO_TOKEN` or `EXPO_PUBLIC_EAS_PROJECT_ID` is missing or blank, the `eas-build` job fails closed immediately with an error message instead of hanging or retrying.

## 3. iPhone (TestFlight)

1. Apple Developer Program account, an App Store Connect record for `vn.ludy.app`.
2. `eas login`, `eas build:configure`, then `eas build --platform ios --profile production`; `eas submit --platform ios`.
3. Add internal testers in TestFlight.
4. Apple guideline 4.8 (Sign in with Apple): the app signs in only with the company's own account system (DOS ID), which the guideline exempts; say so in the review notes.

## 4. Android (Play internal track)

1. Google Play Console account and an app record for `vn.ludy.app`.
2. `eas build --platform android --profile production`; upload the AAB to the internal testing track (the first upload is manual in the Console), then submit subsequent builds via the keyless GitHub Actions workflow below or `eas submit --platform android`.

### 4a. Keyless GitHub Actions submit workflow (Google Play Internal Testing only)

After the first manual `.aab` upload establishes `vn.ludy.app` in Google Play Console, `.github/workflows/mobile-play-internal-submit.yml` (`workflow_dispatch` only) uploads a finished EAS Cloud Android `.aab` to the **internal** testing track via Google Cloud OIDC Workload Identity Federation (WIF), with zero static service-account `.json` keys and zero edits to `apps/mobile/eas.json` (`submit.production` remains `{}`).

Prerequisites inside the protected `mobile-release` GitHub Environment (`main` branch only, required reviewers enabled):

1. `GCP_WORKLOAD_IDENTITY_PROVIDER`: full WIF provider resource path configured for this repository.
2. `GCP_PLAY_SERVICE_ACCOUNT`: service-account identifier granted Play Console release permission for `vn.ludy.app`.
3. `EXPO_TOKEN` and `EXPO_PUBLIC_EAS_PROJECT_ID` (already shared with `mobile-eas-build.yml`).

Manual workflow commands (enforced on `refs/heads/main` and hard-restricted to the `internal` track):

```bash
# Dry-run: validate inputs, EAS build metadata, and AAB package name without WIF auth or Play API calls
gh workflow run mobile-play-internal-submit.yml --ref main \
  -f eas_build_id=<EAS_BUILD_UUID> \
  -f release_status=draft \
  -f dry_run=true

# Upload to Google Play Internal Testing as a draft release (recommended first check)
gh workflow run mobile-play-internal-submit.yml --ref main \
  -f eas_build_id=<EAS_BUILD_UUID> \
  -f release_status=draft \
  -f release_name="0.1.0 internal"
```

The workflow isolates `eas-cli` in a `fetch-aab` job without `id-token: write`, verifies the build (`app.id`, `buildProfile: production`, `distribution: STORE`) and `.aab` (`BundleConfig.pb` and `<manifest package="vn.ludy.app">`), hands the artifact to a separate `submit` job with a SHA-256 digest check, requests a short-lived WIF access token (`create_credentials_file: false`), and removes temporary files when each job finishes.

**Version code prerequisite before every subsequent build:** `apps/mobile/eas.json` sets `appVersionSource: "local"` and `autoIncrement: false`, and `apps/mobile/app.config.ts` does not yet set `android.versionCode` (so Expo defaults to `1`). Before building a follow-up `.aab` to upload after the first manual Console upload, increment `android.versionCode` (strictly greater than the highest uploaded `versionCode` in Google Play Console) and verify it in the built manifest or Play Console before running the workflow; Google Play rejects duplicate version codes.

## 5. Acceptance on real phones

On an iPhone and an Android phone: sign in once; kill and reopen the app and unlock with the biometric; see the home screen; in Settings, "thiết bị đã kết nối" or the org's sessions, revoke the session and see the phone sign out within 5 minutes (or on the next tap). A phone with no screen lock must refuse to sign in.

## Not decided here

The AGPL question for store distribution is with the lawyer ([#62](https://github.com/DOS/Ludy/issues/62)); do not submit to the public stores before it is answered.

## Public Store Release & Compliance

When preparing for public Apple App Store and Google Play submissions (Phase 2c, [#5661](https://github.com/DOS/Ludy/issues/5661)), see:
- [Store release runbook and Apple/Google compliance checklist](./store-runbook.md) (owner-operated release, `#62` legal gate, Guideline 4.8 / 3.1.1 / 5.1.1(v), Google Play Data Safety & Account Deletion, EAS Build / Update & rollback).
- [Bilingual store listings (`vi` and `en`) for v0.1.0](./store-listings.md) (App Store Connect and Google Play Console metadata matching shipped Phase 2a + 2b features).
