# Runbook: rotate passwords and secrets

How to replace the database login passwords, `INBOUND_SECRET`, the secrets in the alert and heartbeat URLs, the VAPID keys of browser push, and the Meta app secrets of a deployment that runs the `docker compose` stack (plan §7.10, "credential rotation", issue #1203, Meta data deletion rotation #2776). The other keys have their own runbooks: the context key in [context-key-rotation.md](context-key-rotation.md), the credential key in [credential-key.md](credential-key.md), and `AUTH_JWT_SECRET` in [incidents.md](incidents.md), section 5.

## When to rotate

- A value may have leaked: a copy of `.env` left the server, a value was pasted into a ticket or a chat, a laptop that held it was lost.
- Someone who knew a value loses that access (an operator leaves, a contractor's job ends).
- On a schedule, if your policy asks for one. Nothing in Ludy expires these values.

A leak is also a security incident: contain it with this runbook, then follow [incidents.md](incidents.md), section 9.

## Before you start

- Work on the server in the stack directory (`/opt/ludy`), as in [incidents.md](incidents.md). Service names are those of the all-in-one layout (`crove`); in the split layout, `api` and `worker` take the same settings, and `docker compose up -d` restarts both.
- Generate every new value on the server with `openssl rand -hex 32`: 64 characters with no `$`, which docker compose would expand, and no quote, which the SQL below would break on.
- Put the new value in `.env` with this shell function, so it never appears in a command's arguments (which other users of the server can list with `ps`) or in the shell history. It replaces the line `NAME=...` (which must exist, as it does in a `.env` made from `.env.example`) and keeps the file's owner and mode:

  ```bash
  rotate() ( umask 077; V="$(openssl rand -hex 32)" awk -v k="$1" -F= '$1 == k { print k "=" ENVIRON["V"]; next } { print }' .env > .env.new && cat .env.new > .env && rm .env.new )
  ```

  Then copy the new value from `.env` into the owner's secret store. The commands below that read a value back from `.env` (`grep ... | cut -d= -f2-`) expect it unquoted, as `rotate` writes it. Keep the old value in the secret store until the last step of the procedure, so you can go back.
- `docker compose up -d` applies `.env`: it runs `migrate` first, then recreates every service whose settings changed. The app is unavailable while it restarts (about 15 s on the test stack below), so rotate at a quiet time and tell the design partner beforehand when it is planned.

## 1. Database login passwords

| Setting | Login role | Used by |
|---|---|---|
| `LUDY_APP_DB_PASSWORD` | `ludy_app` | the app (`crove`, or `api` and `worker`), `migrate`, `auth-grants` |
| `LUDY_WORKER_DB_PASSWORD` | `ludy_worker` | the worker (`crove`, or `worker`) |
| `LUDY_PROBER_DB_PASSWORD` | `ludy_prober` | the prober |
| `LUDY_REPORTER_DB_PASSWORD` | `ludy_reporter` | the weekly usage report (`usage`) |
| `AUTH_DB_PASSWORD` | `supabase_auth_admin` | Supabase Auth (`auth`) |
| `POSTGRES_PASSWORD` | `postgres` | `migrate` and `auth-grants` (`ADMIN_DATABASE_URL`), `pnpm ops:kill-switch` |

How it works: `migrate` sets the password of the first five roles from `.env` on every run (`ALTER ROLE ... PASSWORD`, the value never logged). PostgreSQL keeps one password per role: a connection already open stays open, and every new connection with the old password is refused with `password authentication failed`. So the rotation is one `docker compose up -d`, which sets the new passwords and restarts every service that uses them. `POSTGRES_PASSWORD` is different: the database image reads it only when it creates an empty database, so you change it in the database yourself (section 1.2).

Connections from inside the `db` container over its socket or `127.0.0.1` need no password (the image's `pg_hba.conf` trusts them). The `psql` commands in [incidents.md](incidents.md) and the backup script use them, so they keep working whatever you change here.

### 1.1 The `ludy_*` roles and Supabase Auth

1. Replace the values you rotate (one, several or all five) in `.env`, for example:

   ```bash
   rotate LUDY_APP_DB_PASSWORD
   rotate LUDY_WORKER_DB_PASSWORD
   rotate LUDY_PROBER_DB_PASSWORD
   rotate LUDY_REPORTER_DB_PASSWORD
   rotate AUTH_DB_PASSWORD
   ```

   Copy the new values into the secret store.
2. Apply them:

   ```bash
   docker compose up -d
   ```

   `migrate` sets the passwords, then `auth`, `crove` and the prober (when `COMPOSE_PROFILES` has `prober`) restart with them. `docker compose run` jobs (the usage report, the backup's heartbeat) read `.env` on each run and need nothing.
3. Update every copy outside this `.env`: a prober run from cron with its own `PROBER_DATABASE_URL`, a `REPORTER_DATABASE_URL` in a checkout's `.env` for `pnpm usage:report`, a monitoring tool that logs in as one of these roles.
4. Check:

   ```bash
   curl -s http://127.0.0.1:${PORT:-8080}/readyz            # {"ready":true}: ludy_app works
   docker compose run --rm prober prober                     # exit 0, "[prober] ok: ...": ludy_prober works, and the worker's heartbeat is recent
   docker compose run --rm usage usage-report > /dev/null && echo ok   # ludy_reporter works
   curl -s http://127.0.0.1:${PORT:-8080}/auth/v1/health     # Supabase Auth is back; then sign in once in the app
   docker compose logs --since 10m | grep -c 'password authentication failed'   # 0
   ```

   To test one role's new password by hand, over the network (`-h db`) so the password is checked, with the value read from `.env` on stdin:

   ```bash
   grep '^LUDY_APP_DB_PASSWORD=' .env | cut -d= -f2- | docker compose exec -T db sh -c 'read -r PGPASSWORD; export PGPASSWORD; psql -h db -U ludy_app -d postgres -Atc "SELECT current_user"'
   ```

   It prints `ludy_app`; with the old value it fails with `password authentication failed for user "ludy_app"`.
5. Remove the old values from the secret store.

**Going back.** Put the old values back in `.env` and run `docker compose up -d` again: `migrate` sets them like any other.

### 1.2 The `postgres` role (the migration runner)

1. Replace the value in `.env`:

   ```bash
   rotate POSTGRES_PASSWORD
   ```

2. Set it in the database, over the trusted socket, with the value read from `.env` on stdin:

   ```bash
   grep '^POSTGRES_PASSWORD=' .env | cut -d= -f2- | sed "s/.*/ALTER ROLE postgres PASSWORD '&';/" | docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 -q
   ```

   From here, `ADMIN_DATABASE_URL` with the old password is refused.
3. Apply it, so `migrate` and `auth-grants` use the new password:

   ```bash
   docker compose up -d
   ```

   The `db` service's settings changed, so Docker recreates the database container (the data stays on its volume). The app's connections drop and reconnect by themselves; on the test stack `/readyz` failed for about one second.
4. Check that both one-shot services succeeded, and update `ADMIN_DATABASE_URL` wherever an operator keeps it (for `pnpm ops:kill-switch` or `pnpm db:migrate` from a checkout):

   ```bash
   docker compose ps -a migrate auth-grants        # both "Exited (0)"
   curl -s http://127.0.0.1:${PORT:-8080}/readyz   # {"ready":true}
   ```

5. Remove the old value from the secret store.

The `postgres` password unlocks everything, the context key included ([context-key-rotation.md](context-key-rotation.md)): when it leaked, rotate the context key too.

## 2. `INBOUND_SECRET`

The mail worker (`tools/inbound-mail/worker.js` on Cloudflare Email Routing, [provision-pilot.md](provision-pilot.md), "Inbound email") sends `INBOUND_SECRET` with every message. During a rotation the kernel also accepts the old value, set as `INBOUND_SECRET_PREVIOUS` (#1214), so the worker and the kernel switch at different times and no message is refused for its secret. The two kernel restarts (steps 2 and 6) are the only windows: during each (about 10 s on the test stack) the worker gets no answer, throws, and the senders retry later, as for any restart. In the split layout, give `INBOUND_SECRET_PREVIOUS` to `api` too (`docker-compose.split.yml` or your own file), or step 2 changes nothing and step 4 brings 401s. The secret only guards `POST /api/inbound/email`: messages already accepted are stored and filed by the worker whatever the secret is, and nothing stored is derived from it.

The kernel refuses a previous value that is shorter than 32 characters, equal to the new one or a sample value, and one set without `INBOUND_SECRET`. Both values are compared in constant time, and neither is ever logged.

1. Keep the old value as the previous one, then generate the new value into `.env`:

   ```bash
   # The old value as the previous one: any INBOUND_SECRET_PREVIOUS line (the empty one .env.example ships) is replaced
   # by one holding the current INBOUND_SECRET, written like rotate() writes, and nothing is printed.
   ( umask 077; awk -F= '$1 == "INBOUND_SECRET" { v = substr($0, length($1) + 2) } $1 != "INBOUND_SECRET_PREVIOUS" { print } END { print "INBOUND_SECRET_PREVIOUS=" v }' .env > .env.new && cat .env.new > .env && rm .env.new )
   rotate INBOUND_SECRET
   grep -c '^INBOUND_SECRET_PREVIOUS=.' .env   # 1: one line, holding the old value
   grep '^INBOUND_SECRET=' .env                # copy the new value into the secret store, next to the old one
   ```
2. Apply it: `docker compose up -d`. The kernel now accepts both values, and the worker still sends the old one.
3. Check: `curl -s http://127.0.0.1:${PORT:-8080}/readyz` answers `{"ready":true}`. `pnpm pilot:check` lists `INBOUND_SECRET_PREVIOUS is set` as a manual item: that is expected until step 6.
4. In the Cloudflare dashboard, **Workers & Pages**, `ludy-inbound-mail`, **Settings**, **Variables and Secrets**: edit `INBOUND_SECRET` (type Secret), paste the new value and **Deploy**. With wrangler: `wrangler secret put INBOUND_SECRET`. Both values are accepted, so no message is refused, whenever the deploy takes effect.
5. Check:
   - Send a message with an e-invoice XML attached to an org's "Địa chỉ nhận hóa đơn qua email" (its **Settings**): it shows in that org's **Inbox** within a minute, and `docker compose logs --since 5m crove | grep '\[inbound\]'` shows it.
   - The worker's **Logs** show no `Ludy did not accept the message: 401 UNAUTHENTICATED`.
6. Retire the old value: remove its line from `.env`, run `docker compose up -d`, and remove the old value from the secret store:

   ```bash
   ( umask 077; awk -F= '$1 != "INBOUND_SECRET_PREVIOUS"' .env > .env.new && cat .env.new > .env && rm .env.new )
   grep -c '^INBOUND_SECRET_PREVIOUS=' .env    # 0
   docker compose up -d
   ```

   From then on the old value gets 401. Do it once step 5 passed: a worker still sending the old value has its messages refused and retried by their senders, but they are delayed until the worker is fixed.

**Going back.** Before step 6, put the old value back on the worker (step 4 with the old value): the kernel still accepts it. After step 6, set it again as `INBOUND_SECRET_PREVIOUS` and restart, or fix the worker.

**Without a previous value.** A deployment that cannot restart twice can still rotate in one restart: switch the worker first and run `docker compose up -d` at once with the new `INBOUND_SECRET` and no previous value. The kernel then refuses the worker's messages during the restart (about 10 s on the test stack). The worker throws on a 401 instead of rejecting the message, so Email Routing does not accept it and the sending server tries again later: mail is delayed, not lost and not bounced.

**Another mail relay.** The same order holds for any relay that calls `/api/inbound/email`. With a previous value set, nothing is refused during the switch. Without one, the relay must treat a 401 as a temporary failure, like `worker.js` does; one that bounces on 401 loses the mail of the window, so stop its inbound route during the switch instead.

## 3. Alert and heartbeat URLs

The secret is part of the URL:

| Setting | The secret | Used by |
|---|---|---|
| `ALERT_WEBHOOK_URL` | the Telegram bot token, or the Slack or Discord webhook | the prober, the worker's security and back-pressure alerts (`crove`, or `worker`), `usage-report --post`, the backup's failure alert |
| `PROBER_HEARTBEAT_URL` | the heartbeat check's ping URL | the prober |
| `BACKUP_HEARTBEAT_URL` | the backup heartbeat check's ping URL | the backup script, through `docker compose run prober prober --backup-ok` |

Whoever holds the webhook can post into the alert chat (or, for Telegram, act as the bot); whoever holds a ping URL can keep its check green while the deployment is down. Create the new secret before revoking the old one, so alerts never stop, except for Telegram, where revoking is what issues the new token.

1. Get the new value:
   - **Telegram:** in `@BotFather`, `/revoke`, pick the bot. It answers with a new token, and the old one stops working at once, so go straight on to step 2: an alert sent before step 3 fails, that probe skips its heartbeat ping, and the heartbeat monitor may page. `ALERT_TELEGRAM_CHAT_ID` does not change.
   - **Slack:** add a new incoming webhook for the same channel (the Slack app's **Incoming Webhooks** page). Keep the old one until step 5.
   - **Discord:** in the channel's **Settings**, **Integrations**, **Webhooks**, create a new webhook and copy its URL. Keep the old one until step 5.
   - **A heartbeat check** (Healthchecks.io, Uptime Kuma, Better Stack): create a new check with the same period, grace and alerts ([alerts.md](alerts.md), section 3) and copy its ping URL.
2. Replace the value in `.env` with an editor (`nano .env`; the vendor issues the URL, so `rotate` does not apply), and copy it into the secret store.
3. Apply it:

   ```bash
   docker compose up -d
   ```

   It recreates `crove` and the prober with the new value; `docker compose run` jobs read it on their next run.
4. Check:

   ```bash
   docker compose run --rm prober prober --test-alert   # exit 0; the phone shows "[Ludy] Test alert from <instance>"
   docker compose run --rm prober prober                # "[prober] heartbeat sent to heartbeat monitor at <host>"; the new check shows the ping
   # the worker has the new webhook too: the two hashes match
   grep '^ALERT_WEBHOOK_URL=' .env | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//" | tr -d '\n' | sha256sum | cut -c1-12
   docker compose exec -T crove sh -c 'printf %s "$ALERT_WEBHOOK_URL" | sha256sum | cut -c1-12'
   ```

   For `BACKUP_HEARTBEAT_URL`, run `tools/backup/backup.sh` once, or wait for the night's run, and check that the new check got its ping.
5. Revoke the old value: delete the old Slack or Discord webhook, and delete (or pause) the old heartbeat check, which pages once its pings stop. Then remove the old value from the secret store.

## 4. VAPID keys (browser push)

`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` turn on browser push for the notifications someone must act on, Social's (#1238) and the kernel's, such as the minutes draft that is ready (#3736). Set all three or none: a partial or mismatched set stops `crove` (or `api` and `worker`) at start with a message naming the problem, and with none the app offers no push and the worker sends nothing. Whoever holds the private key can send notifications to every subscribed browser of the deployment (the push services still need each browser's endpoint and keys, which only the database holds), so keep it with the other secrets.

1. Make a new pair (it is printed, never stored):

   ```bash
   docker compose run --rm --no-deps crove vapid-keys
   ```

   Put both lines in `.env` with an editor (`nano .env`; `rotate` makes a random hex value, not a key pair), set `VAPID_SUBJECT` to a contact the push services may write to (`mailto:ops@example.com` or an https: URL), and copy the three values into the secret store.
2. Apply it: `docker compose up -d`.
3. Check: `crove` (or `api` and `worker`) is up (`docker compose ps`; a bad key set stops it with a message in `docker compose logs`), and on **Social, Thông báo** the **Thông báo đẩy trên thiết bị này** switch shows.

A browser subscribes with the public key, so a new pair ends every subscription: the push services refuse the old ones (the worker counts the failures and deletes each subscription after 10 in a row, or at once on 404 or 410), and members turn push on again on each device. There is no overlap period; rotate only when the private key may have leaked, and tell the members.

## 5. Meta app secrets (Pages, Instagram, Threads, and Ads)

Each Meta app secret signs OAuth token exchanges, Graph API `appsecret_proof` calls, webhooks (Pages, Instagram, and Threads), and Meta's data deletion callback (`POST /api/ads/meta/data-deletion`), and keys the stored `granted_by_hash` / `write_granted_by_hash` values on connections made while that secret was active (#2776):

| Current secret | Previous secret (`*_PREVIOUS`) | Per-app signature cutover & expiry (`#6020`) | App |
|---|---|---|---|
| `CHANNEL_META_APP_SECRET` | `CHANNEL_META_APP_SECRET_PREVIOUS` | `CHANNEL_META_APP_PREVIOUS_SIGNATURES`, `CHANNEL_META_APP_PREVIOUS_SIGNATURES_UNTIL` | Facebook Pages (and default Instagram) |
| `CHANNEL_INSTAGRAM_APP_SECRET` | `CHANNEL_INSTAGRAM_APP_SECRET_PREVIOUS` | `CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES`, `CHANNEL_INSTAGRAM_APP_PREVIOUS_SIGNATURES_UNTIL` | Separate Instagram app (#2212) |
| `CHANNEL_THREADS_APP_SECRET` | `CHANNEL_THREADS_APP_SECRET_PREVIOUS` | `CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES`, `CHANNEL_THREADS_APP_PREVIOUS_SIGNATURES_UNTIL` | Threads app (#3138) |
| `CHANNEL_META_ADS_APP_SECRET` | `CHANNEL_META_ADS_APP_SECRET_PREVIOUS` | `CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES`, `CHANNEL_META_ADS_APP_PREVIOUS_SIGNATURES_UNTIL` | Meta Ads read app (#2218) |
| `CHANNEL_META_ADS_WRITE_APP_SECRET` | `CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS` | `CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES`, `CHANNEL_META_ADS_WRITE_APP_PREVIOUS_SIGNATURES_UNTIL` | Meta Ads write app (#2294, #2366) |
| `CHANNEL_WHATSAPP_APP_SECRET` | `CHANNEL_WHATSAPP_APP_SECRET_PREVIOUS` | `CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES`, `CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES_UNTIL` | WhatsApp Business app (#3131) |

### 5.1 Planned rotation order (no leak)

Meta issues the new secret itself in the Meta App Dashboard (`rotate()` from "Before you start" generates local hex and does not apply here). Keep the old secret in `*_PREVIOUS` so in-flight webhooks still verify and post-rotation data deletion requests still match and erase connections granted before the rotation:

1. **Before resetting in Meta (or immediately together):** note which `CHANNEL_*_APP_ID` settings share the same Meta app ID. `loadConfig` refuses a startup where two settings share the same Meta app ID with different secrets, different `*_PREVIOUS` values, or conflicting `*_PREVIOUS_SIGNATURES[_UNTIL]` values; update every shared pair together (and if `CHANNEL_WHATSAPP_APP_SECRET` reuses the Pages app secret, update `CHANNEL_WHATSAPP_APP_PREVIOUS_SIGNATURES[_UNTIL]` alongside `CHANNEL_META_APP_PREVIOUS_SIGNATURES[_UNTIL]` as well).
2. **Reset the App Secret in Meta App Dashboard:** open **App Settings > Basic > App Secret > Reset** (for each Meta app being rotated) and copy the new App Secret into your secret store alongside the old one. Meta switches OAuth exchanges, `appsecret_proof`, and newly signed webhooks/deletion callbacks to the new secret immediately.
3. **Update `.env` in exact order (`*_PREVIOUS` first, then current secret):** move the old `CHANNEL_*_APP_SECRET` value into `CHANNEL_*_APP_SECRET_PREVIOUS` and write the new secret into `CHANNEL_*_APP_SECRET` (edit `.env` with `umask 077`, e.g. `nano .env`, never in command arguments).
   - **Recommended timed auto-expiry window:** alongside `*_PREVIOUS`, set that app's `CHANNEL_*_APP_PREVIOUS_SIGNATURES=true` and `CHANNEL_*_APP_PREVIOUS_SIGNATURES_UNTIL` to an ISO 8601 timestamp with timezone offset (for example `2026-12-06T00:00:00Z`, 24 to 48 hours ahead). Once the deadline passes, previous-secret signature verification stops automatically without a restart (and fails closed if expired or malformed), even if global `CHANNEL_META_PREVIOUS_SIGNATURES` is unset or `false`.
4. **Apply and restart immediately:**
   ```bash
   docker compose up -d
   ```
   In the split layout, both `api` and `worker` read `.env` and restart together (`api` uses the current secret for OAuth and accepts both current and `*_PREVIOUS` on webhooks and data deletion callbacks; `worker` uses the current secret for Graph API `appsecret_proof` calls).
5. **Check health and preflight:**
   ```bash
   curl -s http://127.0.0.1:${PORT:-8080}/readyz   # {"ready":true}
   pnpm pilot:check                                 # passes; lists "Meta app secret rotation" as manual reminder
   ```
   Confirm outgoing Graph API / channel sync calls succeed without signature errors (`appsecret_proof`), and test a Page/IG/Threads webhook or Meta's Data Deletion Request test button if needed.
6. **Cut over signature verification once Meta's retry window closes (manual or timed):** keeping `CHANNEL_*_APP_SECRET_PREVIOUS` for pre-rotation deletion hashes does not require trusting the old secret for incoming signatures forever. Once Meta finishes switching deliveries and retries to the new secret (typically 24 to 48 hours after step 4), either let the per-app `*_PREVIOUS_SIGNATURES_UNTIL` window expire or set that app's `CHANNEL_*_APP_PREVIOUS_SIGNATURES=false` in `.env` and apply:
   ```bash
   docker compose up -d
   ```
   - **Precedence:** per-app `CHANNEL_*_APP_PREVIOUS_SIGNATURES` and `CHANNEL_*_APP_PREVIOUS_SIGNATURES_UNTIL` override global `CHANNEL_META_PREVIOUS_SIGNATURES` (default `true` when unset) and `CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL` for that app alone. Explicit `false` cuts over immediately regardless of `*_UNTIL`; when `*_UNTIL` is set (and not overridden by `false`), previous-secret signatures are accepted only while `now < until` (malformed or past values fail closed).
   - With previous-secret signatures disabled for an app, its webhook HMAC and deletion `signed_request` verification accept only the current secret, while `*_PREVIOUS` remains active for `platformUserHash` lookup so post-rotation deletion requests (signed with the current secret) still match and erase pre-rotation connections.
   - **Rotating another Meta app while keeping earlier apps cut over:** leave earlier apps cut over (`CHANNEL_<EARLIER>_APP_PREVIOUS_SIGNATURES=false`, an expired `*_UNTIL`, or global `CHANNEL_META_PREVIOUS_SIGNATURES=false`) and configure only the newly rotated app's `CHANNEL_<NEW>_APP_PREVIOUS_SIGNATURES=true` and/or `CHANNEL_<NEW>_APP_PREVIOUS_SIGNATURES_UNTIL=<ISO8601>`. Do **not** flip global `CHANNEL_META_PREVIOUS_SIGNATURES=true` if an earlier cut-over app lacks its own `false` / expired `*_UNTIL` override, as that would reopen previous-secret signature acceptance for that app.
7. **Retire `*_PREVIOUS` only after pre-rotation connections are gone:** unlike webhook-only rotation (which finishes within hours), keep `CHANNEL_*_APP_SECRET_PREVIOUS` set **until every connection granted before the rotation has either been reconnected** (which overwrites `granted_by_hash` / `write_granted_by_hash` using the current secret) **or erased**. Removing `*_PREVIOUS` earlier leaves pre-rotation connections unmatched by Meta's data deletion callback (those connections would then need to be reconnected or erased manually). Once all pre-rotation connections for an app have been reconnected or erased, delete its `*_PREVIOUS` line and its per-app `*_PREVIOUS_SIGNATURES` / `*_PREVIOUS_SIGNATURES_UNTIL` lines from `.env`, and remove that old secret from the secret store. Keep global `CHANNEL_META_PREVIOUS_SIGNATURES=false` (if used) in place while any other `CHANNEL_*_APP_SECRET_PREVIOUS` variable remains set for deletion lookup; remove global `CHANNEL_META_PREVIOUS_SIGNATURES=false` (or set it back to `true`) and clear `CHANNEL_META_PREVIOUS_SIGNATURES_UNTIL` only once no `*_PREVIOUS` secret remains set, then run `docker compose up -d`.

**Going back.** If Meta's reset was not completed or you reverted in Meta, restore the old secret into `CHANNEL_*_APP_SECRET`, remove `CHANNEL_*_APP_SECRET_PREVIOUS`, and run `docker compose up -d`.

### 5.2 Leaked Meta app secret

**Never put a leaked secret in `*_PREVIOUS`.** Keeping a leaked secret in `*_PREVIOUS` lets anyone who holds it forge webhook deliveries and data deletion requests.

1. Immediately reset the App Secret in Meta App Dashboard (**App Settings > Basic > App Secret > Reset**).
2. Replace `CHANNEL_*_APP_SECRET` directly in `.env` with the new secret and **remove** (do not populate) `CHANNEL_*_APP_SECRET_PREVIOUS`.
3. Run `docker compose up -d` right away, then follow [incidents.md](incidents.md), section 9.
4. Let hourly comment/reply reconciliation (`CHANNEL_FACEBOOK_HISTORY=true`, `CHANNEL_THREADS_HISTORY=true`) recover any notices missed during the brief cutover, and have affected org owners reconnect pre-rotation channels/ad accounts (or handle deletion requests manually per [conversations-data-rights.md](conversations-data-rights.md)) so their `granted_by_hash` is re-keyed with the new secret.

## What was verified

Tried on 2026-10-23 on a local compose stack of `main` (commit `8d5ca026`), in its own compose project with throwaway values, `INBOUND_DOMAIN` set, the prober profile on, and a small HTTP receiver standing in for the alert webhook and the heartbeat monitor (`ALERT_WEBHOOK_FORMAT=generic`). The stack and its volumes were removed afterwards.

- **Login passwords (1.1):** all five rotated in one `docker compose up -d`. Afterwards each old password was refused over the network (`password authentication failed`) and each new one accepted; `/readyz` was ready, the worker's heartbeat was recent, `prober` and `usage-report` exited 0, a sign-up and a password sign-in through `/auth/v1` worked, and the logs had no authentication failure. `/readyz` and `/auth/v1/health` were unavailable for about 14 s while the services restarted.
- **`postgres` (1.2):** after the `ALTER ROLE`, the old password was refused and the new one accepted; `docker compose up -d` recreated `db`, `migrate` and `auth-grants` exited 0 with the new `ADMIN_DATABASE_URL`, and `/readyz` failed for about 1 s. The stdin form of the check in 1.1, step 4, and the `ALTER ROLE` pipe were tried again on a separate throwaway PostgreSQL 17: no password appeared in the server log or in `pg_stat_activity`. The `rotate` function was tried on a copy of a `.env`: it replaced only the named lines with 64 hex characters and left every other line as it was.
- **`INBOUND_SECRET` (2):** messages were relayed with `relay()` from `tools/inbound-mail/worker.js` itself, one per second, from switching the worker's value until well after the restart. Between the switch and the kernel's restart, each one got 401 and the worker threw (the retry path); during the restart, a connection error (the same path); from the restart on (about 11 s after the switch), each one was accepted. Relaying the 8 refused messages again, as their senders would, got all 8 accepted: 41 messages accepted in all, and 41 `kernel-inbound-email` jobs queued. The old value then got 401.
- **Webhook and heartbeat URLs (3):** after `docker compose up -d`, the `crove` and prober containers held the new `ALERT_WEBHOOK_URL` (hashes matched), and the test alert, a probe's heartbeat ping and `usage-report --post` all reached only the new URLs.

Not verified here: Cloudflare Email Routing itself (that a thrown worker makes the sender retry is how `worker.js` is designed and tested, `tools/test/inbound-mail-worker.test.ts`, not something this test observed at Cloudflare: check the Activity log the first time), the Telegram, Slack, Discord and heartbeat vendors' own screens, the backup heartbeat, and the split layout.
