# Installing Ludy Desktop (Windows & macOS)

Ludy Desktop is a small tray / menu bar app: sign in once in your browser and it stays ready in the notification area (Windows) or menu bar (macOS). Vietnamese: [install.vi.md](install.vi.md).

> **Signed & notarized release vs development build:**
> - **Signed release:** downloaded from an official `desktop-v*` release or your deployment's download page. Windows builds are Authenticode-signed ([signing-runbook.md](signing-runbook.md)); macOS builds are Developer ID signed and Apple notarized ([mac-signing-runbook.md](mac-signing-runbook.md)), so SmartScreen and Gatekeeper accept the verified publisher without "Unknown publisher" or unidentified-developer blocks.
> - **Unsigned CI development build:** downloaded from the `desktop-build` workflow artifacts (`ludy-desktop-unsigned-win32-x64` or `ludy-desktop-unsigned-darwin`) for internal testing only. Windows SmartScreen and macOS Gatekeeper will warn or block unsigned builds.

## 1. Download and verify the installer

### Windows (x64)

1. Download `LudyDesktop-Setup.exe` (and `SHA256SUMS.txt` if published) from the official release page.
2. Verify the SHA-256 hash in PowerShell:

```powershell
Get-FileHash .\LudyDesktop-Setup.exe -Algorithm SHA256
```

3. Verify the Authenticode signature (`Properties -> Digital Signatures`, or `Get-AuthenticodeSignature .\LudyDesktop-Setup.exe` reports `Status: Valid`).

### macOS (Apple Silicon `arm64` and Intel `x64`)

1. Pick the `.dmg` for your Mac:
   - Apple Silicon (M1, M2, M3, M4 or newer): `LudyDesktop-<version>-darwin-arm64.dmg`
   - Intel Mac: `LudyDesktop-<version>-darwin-x64.dmg`
2. Verify the SHA-256 checksum and Apple Gatekeeper notarization in Terminal before opening:

```bash
shasum -a 256 LudyDesktop-<version>-darwin-arm64.dmg
spctl -a -t open --context context:primary-signature -vv LudyDesktop-<version>-darwin-arm64.dmg
```

Confirm `spctl` reports `accepted` and `source=Notarized Developer ID`.

### Unsigned CI builds (testing only)

1. Open the **desktop-build** workflow in GitHub Actions and pick a green run.
2. Download `ludy-desktop-unsigned-win32-x64` or `ludy-desktop-unsigned-darwin` (kept 7 days) and extract it. Install only on a machine you trust.

## 2. Install and run

### Windows

1. Double-click `LudyDesktop-Setup.exe`.
2. On a signed release, SmartScreen shows the verified publisher with no "Unknown publisher" block. (On an unsigned CI build, choose **More info**, then **Run anyway**.)
3. The app installs for your user only (no administrator rights) under `%LOCALAPPDATA%\LudyDesktop` and starts in the notification area (`Win+B`, arrow keys, `Enter`).

### macOS

1. Open `LudyDesktop-<version>-darwin-<arch>.dmg` and drag **Ludy Desktop.app** into **Applications**.
2. Launch **Ludy Desktop** from `/Applications`. On a signed and notarized release, Gatekeeper opens it cleanly after the standard downloaded-app prompt with zero unidentified-developer warnings.
3. Optional verification after copying to `/Applications`:

```bash
codesign --verify --deep --strict --verbose=2 "/Applications/Ludy Desktop.app"
spctl -a -t exec -vv "/Applications/Ludy Desktop.app"
```

4. Find Ludy Desktop's status dot in the top-right macOS menu bar.

## 3. Point it at your Ludy

Official Ludy Desktop installers default to Ludy Cloud (`https://app.ludy.vn`), so you can sign in right after installing with zero setup. To point the app at a self-hosted deployment or local test stack, configure it using environment variables or `config.json` (precedence: `LUDY_URL` env -> `config.json` -> build-time default):

- Environment variable: `LUDY_URL=https://ludy.your-company.example` (`https` only; `http://localhost:8080` works for a local test stack)
- Configuration file `config.json`:
  - **Windows:** `%APPDATA%\ludy-desktop\config.json`
  - **macOS:** `~/Library/Application Support/ludy-desktop/config.json`

```json
{
  "ludyUrl": "https://ludy.your-company.example",
  "updateUrl": "https://updates.your-company.example/ludy-desktop/darwin-arm64"
}
```

Use `.../win32-x64` on Windows, `.../darwin-arm64` on Apple Silicon Macs, or `.../darwin-x64` on Intel Macs.

Optional auto-update settings:

- `LUDY_DESKTOP_UPDATE_URL` (or `"updateUrl"` in `config.json`): `https` folder holding the deployment's update feed (or a relative `/...` path on `LUDY_URL`). Without it, updates are off and the tray says so.
- `LUDY_DESKTOP_UPDATE_ORIGIN` (or `"updateOrigin"`): pins the update feed origin.
- **Windows:** `LUDY_DESKTOP_UPDATE_PUBLISHER_SHA1` (or `"updatePublisherThumbprint"`): pins the 40-hex SHA-1 thumbprint of the Windows signing certificate.
- **macOS:** `LUDY_DESKTOP_UPDATE_TEAM_ID` (or `"updateTeamId"`): pins the 10-character Apple Developer Team ID.
- Restart the app after changing configuration.

## 4. Sign in, permissions, and tray status

- Menu **Đăng nhập** opens your browser at your Ludy. Sign in, pick the organization and press **Cho phép**. The browser returns to the app and the icon turns green.
- Menu **Đăng xuất** forgets the sign-in on this computer.
- **macOS meeting capture permissions (when enabled by server):** on macOS 14.2+, recording calls requires allowing **Microphone** and **System Audio Recording Only** (or Screen & System Audio Recording) under **System Settings -> Privacy & Security** when prompted. Recording starts only after you confirm the meeting notice and click start.

Icon colors: grey is signed out, green signed in, red with dot recording, blue an update is ready, solid red a problem (misconfiguration, refused sign-in, shortcut conflict, or failed update check).

## 5. Settings, Desktop Notifications, and Quick Add

Open **Cài đặt...** from the tray / menu bar menu after signing in. Preferences are stored per account and organization in `prefs.json` inside the user data folder; both Desktop Notifications and the global Quick Add shortcut default to **off** until you turn them on.

- **Desktop Notifications:** when enabled, the app checks every 45 seconds while running in the tray and shows an OS notification for new customer messages, pending approvals, or new meeting minutes. Notifications omit client names and sensitive details; click a notification to open the target page in your browser, or use **Mở cài đặt thông báo trên web** to adjust web notification rules.
- **Quick Add:** open **Lưu nhanh...** from the tray menu or press the global shortcut (`Ctrl+Shift+L` on Windows, `Cmd+Shift+L` on macOS by default; customizable in **Cài đặt...**). You can capture a private note (**Ghi chú riêng tư**) or to-do (**Việc cần làm**); drafts stay in memory only while the window is open and are sent only when you click **Lưu vào Ludy**.
- **Reconnecting older sessions:** if your sign-in predates `notifications` or `notes` scopes, Settings and the tray show a reconnect button so you can grant those scopes once in your browser.

## Where the token lives

The sign-in token is stored only as a blob encrypted by the OS (`safeStorage`: Windows DPAPI or macOS Keychain) in `session.bin` inside the user data folder (`%APPDATA%\ludy-desktop\session.bin` on Windows, `~/Library/Application Support/ludy-desktop/session.bin` on macOS). It is never plain text and never in logs. If the OS key store is unavailable, nothing is written to disk and you sign in again after a restart.

## Where a recording is kept while it is made

While a meeting is recorded, the audio is kept in pieces under `recordings/<id>/` in the same user data folder. Each piece, and the small record that says which meeting it belongs to, is sealed (AES-256-GCM) with a random key made for that recording, and the key is stored only wrapped by the OS key store (`safeStorage`), like the sign-in token, so no piece is readable without your OS account. If the OS key store is unavailable, nothing is written to disk: the audio stays in memory (up to about six hours) and is lost if the app quits before the upload.

When an upload fails (or the app is cut short by a crash), the recording stays on your computer only until it is sent or deleted: when the app starts and each time you sign in, it sends what you recorded again (three tries, only while you are signed in to the same Ludy address, org and user that recorded it), and deletes a recording that is older than seven days, whose meeting the server no longer has or refuses, or that cannot be read any more. The tray shows "N bản ghi chưa tải lên" with **Tải lại bản ghi chưa tải lên** and **Xóa bản ghi chưa tải lên...** while any waits; nothing is sent to another org or account. Plain audio files left by an older version of the app (no key, no record of a meeting) are deleted the first time the new version starts. If the OS key store is unavailable and an upload fails, the recording in memory is wiped and released at once (nothing could send it again later).

### Smoke test channel control

Packaged releases keep the local smoke control module (`apps/desktop/src/smoke.ts`) rather than stripping it at build time, so the Windows smoke harness (including `--expect-signed`) verifies the exact same signed binary that ships to members. In normal operation it stays off under a strict double gate: it activates only when **both** `LUDY_DESKTOP_SMOKE_DIR` is set to a local non-UNC absolute folder **and** `LUDY_URL` uses a literal loopback hostname (`localhost`, `127.0.0.1`, or `[::1]`). Even when active, `state.json` never writes tokens or secrets.

## Revoking a device

In Ludy open **Cài đặt -> Thiết bị đã kết nối**: the desktop appears next to your browser extensions with its last use. **Ngắt kết nối** revokes it; the app signs itself out at its next check (at most 15 minutes, or at the next start).

## Updates

With `LUDY_DESKTOP_UPDATE_URL` set, the app checks at start and every 6 hours. Before installing, it verifies HTTPS (no SSRF private IPs, no redirects, no plain HTTP outside loopback test hosts), verifies `release-manifest.json` against the platform signature pin (Authenticode + RFC 3161 on Windows; SHA-256 + ZIP safety + `codesign --verify --deep --strict` + Hardened Runtime + Apple Team ID + Gatekeeper `spctl` on macOS). A newer build downloads in the background and the tray offers **Khởi động lại để cập nhật**; a failed or tampered feed leaves the running version untouched.

## Uninstall

- **Windows:** Settings -> Apps -> **Ludy Desktop** -> Uninstall (`Update.exe --uninstall` removes the shortcuts, the Apps and features entry, and schedules `%LOCALAPPDATA%\LudyDesktop` for removal). Like macOS, uninstalling **keeps** `%APPDATA%\ludy-desktop` (`config.json`, DPAPI-encrypted `session.bin`, and Chromium `Local State`) so reinstalling preserves your server configuration and encrypted sign-in. Delete `%APPDATA%\ludy-desktop` manually if you want to remove local data (for example, before handing over a PC).
- **macOS:** Quit Ludy Desktop from the menu bar, drag **Ludy Desktop.app** from `/Applications` to Trash, and optionally remove `~/Library/Application Support/ludy-desktop`.
- **Always revoke the device in Ludy Web (`Cài đặt -> Thiết bị đã kết nối`) either way**, because uninstalling (whether local files are kept or manually deleted) does not notify the server.
