# Runbook: the credential key

The credential key seals the tokens of connected channels (Facebook Page, Instagram, Zalo OA and the others; ADR-0025) in `ludy_kernel.credential`, the tokens of connected outside calendars (Google Calendar, Microsoft 365, CalDAV; #2123, #2134) in `ludy_kernel.calendar_credential`, and the targets of team chat alerts (the Telegram bot token or Discord webhook, #863) in `ludy_social.chat_alert_target`. Each token is encrypted with its own random data key, and the data key is wrapped with the credential key. Both layers are bound to the org, the provider and the account, so an envelope moved to another row does not open. It also seals the tax portal session a browser holds while it reads the portal (never stored): retiring a key only asks for a new portal sign-in.

## Where the key lives

- **Never in the database.** A dump, a backup, a replica or a point-in-time restore holds only ciphertext. This is the difference from the context key (`context-key-rotation.md`), which is table data.
- `CREDENTIAL_KEY`: 32 bytes as base64 (`openssl rand -base64 32`) or 64 hex characters. Ludy Cloud keeps it in its secret manager (later: wrapped with KMS).
- Else `CREDENTIAL_KEY_FILE`: a file holding the key. When the file is missing, the process creates it with a fresh key (mode 0600). `docker compose` uses `/data/keys/credential.key` on the `keys` volume.
- The API seals with it and the worker opens with it, so **both must have the same key**. With api and worker in separate containers, set `CREDENTIAL_KEY` (or share the file) in both; a key file created by each container on its own gives two different keys.
- Each envelope records the id of the key that sealed it (`k1-` and 16 hex characters, derived from the key). The id reveals nothing about the key.

## Back it up

Back up the key apart from database backups: a thief with both has every token. The key file on the `keys` volume is a secret; `docker compose down -v` deletes it.

## Losing the key

When the key file is missing at start, a new key is created and the process logs a warning: if channels were connected before, the file was lost (for example a deleted `keys` volume) and their tokens no longer open.

Nothing opens without it. Every connection keeps its row, but no job can use its token: owners or admins reconnect each channel, which seals a new token on the same connection. Posts and history keep pointing at the same connections.

## Rotating the key

Rotate when someone who could read the key loses that access, when the key may have leaked, or on your schedule.

1. Generate a new key: `openssl rand -base64 32`.
2. Set `CREDENTIAL_KEY` to the new key and `CREDENTIAL_KEY_PREVIOUS` to the old one, on the API and the worker, and restart both. New tokens are sealed with the new key; tokens sealed before still open with the previous key.
3. Wait for the worker to reseal the old envelopes. Every 10 minutes it opens each credential of an active connection still sealed with the previous key and seals it again with the new one (a batch of up to 200 per pass, #776), does the same for outside calendar credentials (`ludy_kernel.calendar_credential`, #2134: active connections of non-disabled editors and disconnecting connections awaiting provider revoke), and does the same for the sealed targets of team chat alerts (the Telegram bot token or Discord webhook an org's Social alerts go to, #863, `ludy_social.chat_alert_target`) when the Social module is on. It logs:

   ```text
   [credential-reseal] resealed 12, failed 0; left under an older key: 0 active, 3 to reconnect
   ```

   The counts include shared module credentials (Social team chat alerts, Meetings media keys and minutes channels, and Email DKIM keys), whether or not their modules are on. When any of those modules is left out (`LUDY_MODULES`), its credentials cannot be resealed, so the log counts them apart as waiting for disabled modules and says to keep the previous key:

   ```text
   [credential-reseal] resealed 0, failed 0; left under an older key: 0 active, 0 to reconnect, 2 waiting for disabled modules (keep CREDENTIAL_KEY_PREVIOUS)
   ```

   Turn those disabled modules back on (or finish the rotation before turning them off) and they reseal on the next pass. Module credentials "to reconnect" while their module is off can only be re-saved or re-created once that module is on. "Active" counts what the next passes will reseal. "To reconnect" counts credentials of channel connections that are expired, in error or revoked, or whose connecting member left, outside calendar connections that are expired or whose owning member left, was demoted to viewer or was disabled, and chat alert targets or Meetings minutes channels whose saver is no longer an owner or admin: their tokens are not used anyway, and they are sealed with the new key when an owner or admin reconnects the channel, the member reconnects the calendar, or an owner or admin saves the team chat or minutes channel again. A token refresh and a reconnect also seal with the new key. To check by hand (as the database owner; no `ludy_*` role can read the tables):

   ```sql
   SELECT key_id, count(*) FROM ludy_kernel.credential GROUP BY key_id;
   SELECT key_id, count(*) FROM ludy_kernel.calendar_credential GROUP BY key_id;
   SELECT key_id, count(*) FROM ludy_social.chat_alert_target GROUP BY key_id;
   ```
   The same 10-minute sweep also re-registers live Telegram bot webhooks (`#3150`) under the new `CREDENTIAL_KEY` when `CHANNEL_TELEGRAM=true` and `PUBLIC_URL` uses `https://`. Restart and roll all API and worker containers onto the new `CREDENTIAL_KEY` (with `CREDENTIAL_KEY_PREVIOUS` retained) before running or relying on the sweep, so no worker still holding only the old key can register or rekey webhooks back under the retired key. Each webhook's `secret_token` is derived via HKDF from the credential key, so keeping `CREDENTIAL_KEY_PREVIOUS` lets both the previous and current secrets verify while the sweep calls `setWebhook` with the new secret (keeping each connection's hook id unchanged and recording its current `chat_hook_key_id`). It logs:

   ```text
   [telegram-webhook-rekey] rekeyed 4, failed 0; left under an older key: 0 active, 1 to reconnect
   ```

   To run that webhook sweep immediately without waiting for the next 10-minute pass, run `node apps/kernel/src/main.ts telegram-webhook-rekey` in the worker container (confirm exit status `0` and `left under an older key: 0 active`, not `skipped`, before removing `CREDENTIAL_KEY_PREVIOUS`). To check the remaining Telegram webhooks by hand (as the database owner):

   ```sql
   SELECT COALESCE(chat_hook_key_id, 'legacy') AS key_id, count(*)
   FROM ludy_kernel.channel_connection
   WHERE provider = 'telegram' AND chat_hook IS NOT NULL
   GROUP BY 1;
   ```
4. **Subject keys (#2640, #2643):** the wrapped data keys of people (`ludy_kernel.subject_key`, the payroll identity numbers and bank accounts) are wrapped under a key derived from the credential key. The same sweep reseals them: each wrapped data key is unwrapped under the previous-derived key and wrapped again under the current one, in the worker's memory, with a fresh nonce, up to 200 rows a page and 5 pages a pass. **Only wrapped data keys move**: no sealed value is read or changed, and the database never sees a data key. The worker logs the counts apart from the credentials (ids and counts only, never a subject or a key):

   ```text
   [subject-key-reseal] resealed 40, failed 0; left under an older key: 0
   ```

   A subject key the worker cannot unwrap is counted as failed and left as it is, never dropped. One under a key id the worker does not open is also reported by an `[subject-key-reseal] ERROR` line with that key id and its count: set that key again as `CREDENTIAL_KEY_PREVIOUS` on the API and the worker, and the next pass reseals it. `pnpm pilot:check` asks you to confirm the log has no such line. As the database owner, the count query answers whether the pass is done: `SELECT key_id, count(*) FROM ludy_kernel.subject_key GROUP BY 1` names only the current key id (or nothing). The pass covers orgs that are active or being offboarded, like the credentials; a closed org's purge deletes its subject keys, and one closed by hand without the purge keeps them under the old key until it is purged. Restart the API and the worker together (step 2): a worker on the new key wraps keys the API can open only once it also has the new key. Until it does, keep `CREDENTIAL_KEY_PREVIOUS`: removing it makes the values sealed under those subjects unreadable. **A second rotation**, which replaces `CREDENTIAL_KEY_PREVIOUS` with the key just retired, permanently loses every subject key still wrapped under the first key, so finish this step first. **After a compromise of the credential key**, rotating protects the subject keys once the pass has run: until then the old key still unwraps them.
   The addresses of minutes channels (a Slack or Teams webhook an owner or admin pasted under Meetings, B4, #3168, `ludy_meetings.chat_channel_target`) go through the same pass when the meetings module is on: those whose saver is still an owner or admin are resealed, the others when pasted again, and both are in the counts. With the meetings module left out they are counted apart and wait for it. To count them by hand (as the database owner): `SELECT key_id, count(*) FROM ludy_meetings.chat_channel_target GROUP BY key_id;`.
   The DKIM private keys of sender domains (the Email module, `ludy_email.dkim_key`, #540) go through the same pass when the email module is on, and are counted in the same totals whatever is installed: with the email module left out they wait for it, so keep `CREDENTIAL_KEY_PREVIOUS` until it is on again. A key the worker cannot open is reported by the `[credential-reseal] ERROR` line when Email is on, or the `[credential-reseal] module credentials waiting for disabled modules` warning line when Email is left out (its key id and count). To count them by hand (as the database owner): `SELECT key_id, count(*) FROM ludy_email.dkim_key GROUP BY key_id;`. A domain whose key was lost is removed and added again (a new key and a new DKIM record to publish).
   CRM BYO external enrichment connector API keys (`ludy_crm.enrichment_connector_secret`, #9548) follow the same pass when the CRM module is installed and are counted in the same totals whenever not installed (`SELECT key_id, count(*) FROM ludy_crm.enrichment_connector_secret GROUP BY key_id;`). If lost, an owner or admin saves a new API key on that connector.
   Social BYO listening webhook signing secrets (`ludy_social.listening_source_secret`, #9894) follow the same pass when the Social module is installed and are counted in the same totals whenever not installed (`SELECT key_id, count(*) FROM ludy_social.listening_source_secret GROUP BY key_id;`). If lost, an owner or admin rotates the webhook secret on that listening source.
5. When the subject-key count query of step 4 names no old key id, all API/worker processes are running on the new `CREDENTIAL_KEY`, `[telegram-webhook-rekey]` shows `0 active` left under older keys (or the `chat_hook_key_id` query shows only active webhooks on the current key id), and the credential log shows 0 active left and no credentials waiting for disabled modules, or shows no `[credential-reseal]` line at all (the worker logs nothing once nothing is left; the SQL above says the same), and the channels and module credentials left to reconnect are ones you are ready to reconnect or re-save, remove `CREDENTIAL_KEY_PREVIOUS` and restart. A credential still under the old key after that no longer opens: its channel shows as needing a reconnect. A Telegram bot webhook still registered under the old key gets `401` from Telegram's webhook deliveries; turning chats off and on does not fix it while the bot token remains sealed under the removed key (`CREDENTIAL_ERROR`). Restore `CREDENTIAL_KEY_PREVIOUS` first (then run `telegram-webhook-rekey` or toggle chats off and on), or reconnect the channel with a valid bot token. A team chat alert target still under the old key no longer opens either: its alerts stop, and a test line from the Channels page says the chat must be saved again.

The audit rows of sensitive reads (`QueryDef.sensitive`, #2639, the payroll reads) carry an HMAC of the read's input under a key derived from `CREDENTIAL_KEY` (`h1:` hashes; `none` when no key is set). A new key hashes new rows only: once `CREDENTIAL_KEY_PREVIOUS` is dropped, the hashes of the rows written under the old key can no longer be recomputed, so they cannot be matched to a guessed input. The rows themselves, their actor, time, query and record stay as they were.

The token of a closed ads connection is held sealed for seven days at most, only to remove the person's permissions at the platform (#2296, `ludy_ads.ad_token_seal`, ADR-0025's amendment of 2026-11-03). The passes do not reseal these copies, so keep `CREDENTIAL_KEY_PREVIOUS` until none is left under the old key: as the database owner, `SELECT count(*) FROM ludy_ads.ad_token_seal WHERE key_id = '<the old key id>'` answers 0, at most seven days after the rotation. A copy whose key was removed too early cannot be opened: the revoke gives it up at once with the code `OPEN_FAILED`, the copy is wiped, and the Ads screen tells the owner to remove the app in the platform's settings by hand.

The passes reseal the envelopes of orgs being offboarded as well (#1889): staff can reopen such an org before its purge (`org-offboarding.md`), so its tokens must outlive the previous key. A closed org has none left: its purge deletes its credentials and chat alert targets. An org closed by hand without the purge keeps them, and they stay counted as active until it is purged.

If the previous key was removed too early, or a key was lost, every pass logs an error naming the key ids the worker cannot open and how many envelopes still need them (key ids and counts only, never a token or an envelope; #1888):

```text
[credential-reseal] ERROR sealed under a key this worker cannot open: k1-0123456789abcdef (3 active, 2 waiting for disabled modules). The key was lost, or CREDENTIAL_KEY_PREVIOUS removed before they were resealed: set that key again as CREDENTIAL_KEY_PREVIOUS on the API and the worker, or reconnect or re-save the affected credentials (docs/runbooks/credential-key.md)
```

"Active" counts credentials of active connections and enabled modules' targets or keys (Social team chat alerts, Meetings media keys and minutes channels, Email DKIM keys); "waiting" counts module credentials waiting for their disabled module (Social, Meetings, or Email). Envelopes left to reconnect anyway are not counted here. If the removed key is still at hand (its id is the one named), set it again as `CREDENTIAL_KEY_PREVIOUS` on both and restart: the next passes reseal them and the error stops. Otherwise follow "Losing the key" for those channels and module credentials. The worker keeps running either way: everything else works. `pnpm pilot:check` lists the key ids the deployment's `.env` gives the worker and asks you to confirm this error is absent from its log.

When only module credentials waiting for disabled modules are left under such a key, the line is a warning instead: nothing clears it before their modules are on again and each credential is re-saved or re-created (or the key is set again), and a second rotation that could not wait loses them on purpose (below). It does not block the pilot preflight.

```text
[credential-reseal] module credentials waiting for disabled modules are sealed under a key this worker cannot open: k1-0123456789abcdef (2). Set that key again as CREDENTIAL_KEY_PREVIOUS, or re-save or re-create the affected credentials once their modules are on (docs/runbooks/credential-key.md)
```

Only one previous key is kept: finish one rotation (step 4) before starting the next, or envelopes sealed with the oldest key stop opening. A second rotation that cannot wait (a leak) while module credentials still wait for disabled modules loses them: once those modules are on, an owner or admin re-saves or re-creates each affected target or DKIM key (existing recorded meeting media keys cannot be re-created if the wrapping key is gone).

A leaked key and a leaked database together expose every token sealed with that key: rotate, then reconnect the channels so the platforms issue new tokens, and revoke the old ones on each platform where it offers that.
