# Live Preflight Healthcheck Runbook (#12771)

Run `tools/deploy/live-preflight.mjs` after every `beta` or `pilot` deploy to verify real `.env` settings and live external handshakes without relying on mocks.

## What It Checks

The script is strictly read-only (writes no files, mutates no state) and never prints secrets, private keys, client assertions, or bearer tokens.

1. **Kernel readiness (`readyz`)**: `GET <PUBLIC_URL>/readyz` returns HTTP 200 with `{"ready":true}`.
2. **Migration ledger (`version`)**: `GET <PUBLIC_URL>/version` returns HTTP 200 with `migrationsMissing: []`.
3. **Frontend origins (`app_url`, `web_url`)**: `GET <APP_URL>` and `GET <WEB_URL>` (when configured) return HTTP 200.
4. **External agent gateway (`agent_gateway_provision`, `agent_gateway_company_grant`)**: When `AGENT_GATEWAY_URL` is configured, signs an ES256 RFC 7523 client assertion with `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, and `AGENT_GATEWAY_PRIVATE_KEY_PEM` (or `AGENT_GATEWAY_PRIVATE_KEY_FILE`), and verifies:
   - `POST /v1/apps/oauth/token` with `scope=agents:provision` returns HTTP 200 and an `access_token`.
   - When `--sample-grant-id` or `PREFLIGHT_SAMPLE_GRANT_ID` is provided, company-mode token exchange (`grant_id` without `member`) returns HTTP 200 and an `access_token`.
5. **OAuth Hub consistency (`oauth_hub_consistency`)**: Validates `CHANNEL_OAUTH_HUB_URL`, `CHANNEL_OAUTH_HUB_API_KEY`, and `CHANNEL_OAUTH_HUB_PROVIDERS` against enabled `CHANNEL_*_APP_ID` / `CLIENT_ID` / `CLIENT_KEY` variables. Fails if an enabled channel falls back to direct OAuth without an explicit allowlist (`PREFLIGHT_ALLOW_DIRECT_OAUTH` or `--allow-direct-oauth`).
6. **Post-logout URL (`auth_post_logout_url`)**: When `AUTH_POST_LOGOUT_URL` is set, validates HTTPS URL safety (no credentials, control characters/CRLF, fragment, or non-HTTPS scheme) and verifies HTTP 200, 301, or 302 with `redirect: 'manual'` and a bounded timeout.

## Execution

Run from the repository root against a deployment `.env` file:

```sh
node tools/deploy/live-preflight.mjs \
  --env-file /path/to/deployment.env \
  --sample-grant-id "<active-company-grant-id>"
```

Or using environment variables already loaded into the shell:

```sh
PUBLIC_URL=https://api.example.com \
APP_URL=https://app.example.com \
WEB_URL=https://www.example.com \
node tools/deploy/live-preflight.mjs
```

### Options

| Flag | Env Var | Purpose |
| --- | --- | --- |
| `--env-file <path>` | (none) | Read variables from a `.env` file without mutating `process.env` |
| `--public-url <url>` | `PUBLIC_URL` | Kernel API base URL for `/readyz` and `/version` |
| `--app-url <url>` | `APP_URL` | App frontend URL (expects HTTP 200) |
| `--web-url <url>` | `WEB_URL` | Marketing/web frontend URL (expects HTTP 200) |
| `--sample-grant-id <id>` | `PREFLIGHT_SAMPLE_GRANT_ID` | Active grant ID for company-mode token exchange (no `member`) |
| `--allow-direct-oauth <list>` | `PREFLIGHT_ALLOW_DIRECT_OAUTH` | Comma-separated provider IDs or env var names (or `*`) intentionally using direct OAuth |
| `--timeout-ms <ms>` | (none) | Per-request timeout in ms (`500` to `60000`, default `10000`) |

## Interpreting Output

The script prints a structured `PASS` / `WARN` / `FAIL` table and exits:

- `0`: All checks passed or warned (zero `FAIL`).
- `1`: One or more checks reported `FAIL`. Do not mark the deploy verified until every `FAIL` is resolved.
- `2`: Invalid CLI arguments or unreadable `--env-file`.

## Troubleshooting Common Failures

- **`readyz` fails with `reason=schema` or `version` reports missing migrations**: Run the migration step for the target environment and re-run preflight.
- **`agent_gateway_provision` returns HTTP 401**: Confirm `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, and the P-256 private key match the registered key on the gateway.
- **`agent_gateway_company_grant` fails while `agent_gateway_provision` passes**: Confirm the grant ID is active and configured for company-mode exchange without `member`.
- **`oauth_hub_consistency` fails on direct OAuth fallback**: Either add the missing provider ID to `CHANNEL_OAUTH_HUB_PROVIDERS`, remove the unused direct `CHANNEL_*` credential, or pass `--allow-direct-oauth <provider>` if direct OAuth is intentional.
- **`auth_post_logout_url` fails**: Ensure `AUTH_POST_LOGOUT_URL` is a clean `https://` URL with no credentials, fragments, or line breaks, and that the target responds with HTTP 200, 301, or 302.
