<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: Dedicated Self-Hosted Ludy Beta Stack for DOS Claw Integration

Plan: [ludy-cloud-dos-claw.md](../plan/ludy-cloud-dos-claw.md) (owner decisions A1, A2, A3 of 2026-12-01).
Tracking: [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673), [#5681](https://github.com/DOS/Ludy/issues/5681), [#5682](https://github.com/DOS/Ludy/issues/5682), [#5683](https://github.com/DOS/Ludy/issues/5683), [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053), and [DOS/DOS.AI#8853](https://github.com/DOS/DOS.AI/pull/8853).
Related runbooks: [mcp-endpoint.md](mcp-endpoint.md), [mcp-wake-webhook.md](mcp-wake-webhook.md), [pilot-sign-in-remote-idp.md](pilot-sign-in-remote-idp.md).

## 1. Non-Negotiable Isolation & Security Rules

1. **Live `pilot` is completely untouched.** Never point DOS Beta, `AGENT_GATEWAY_*`, synthetic test orgs, or Beta test scripts at `pilot` (`app.ludy.vn`, `api.ludy.vn`, or the `pilot` host/database). This Beta stack runs on its own isolated host/container stack on DOS Beta infrastructure.
2. **Zero secrets or real data in git.** All `.env` values, ES256 private keys, OAuth JWKS, and cookie keys are generated and kept only on the Beta host (`chmod 600`) or secret manager. Never commit secrets, internal DOS URLs, or real customer/personal data.
3. **Synthetic test data only.** Create one synthetic Beta test org and synthetic test users (for example `@example.com` or DOS Beta sandbox test accounts). Never import real invoices, real bank records, or real customer contacts.
4. **Open-core default stays off.** When `AGENT_GATEWAY_URL` is unset, `DOS/Ludy` disables external agent chat and provisioning 100% and runs standalone with `docker compose up`.

---

## 2. Stack Topology & Single-Origin Rule

The Beta stack uses standard open-core `docker compose` (`docker-compose.yml`, optionally paired with `tools/deploy/caddy/compose.host.yml` or an external TLS reverse proxy) on a dedicated Beta HTTPS origin `PUBLIC_URL` (for example `https://ludy-beta.example.com`).

- **Single-origin requirement for `OAUTH_SERVER=on`:** As documented in [mcp-endpoint.md](mcp-endpoint.md) and `docker-compose.yml`, when `OAUTH_SERVER=on`, `APP_URL` must match `PUBLIC_URL`'s exact origin (or remain unset so it defaults to `PUBLIC_URL`). The web app, `/api`, `/mcp`, and `/oauth/interaction/<id>` are served from that single origin.
- **SSE proxy rule:** Any TLS reverse proxy in front of `127.0.0.1:8080` must pass `X-Forwarded-For` (`TRUSTED_PROXY_HOPS=1`), disable response buffering for `text/event-stream`, and allow idle SSE reads of at least 60 seconds.
- **Role mode on public Beta URL:** On a non-localhost `PUBLIC_URL`, either run split API/worker containers (per `tools/deploy/compose.pilot.yml` pattern) or set `LUDY_ALLOW_ALL_IN_ONE=true` for the single-instance Beta compose stack.

---

## 3. Prerequisites & Environment Variables (`.env`)

Wait until DOS Beta activates (expected in 2 to 3 days) and collect these Beta inputs from the DOS Beta operator (public origins/IDs only; generate all Ludy-side secrets locally on the Beta host):

### 3.1 Core Stack & Hardening (`docker-compose.yml`)

| Variable | Value / Source | Notes |
|---|---|---|
| `PUBLIC_URL` | `https://<beta-ludy-host>` | Exact HTTPS origin of the Beta Ludy stack |
| `APP_URL` | Unset (or identical to `PUBLIC_URL`) | Required when `OAUTH_SERVER=on` |
| `TRUSTED_PROXY_HOPS` | `1` (or proxy hop count) | Must match reverse proxy hops so rate limits work per client |
| `LUDY_ALLOW_ALL_IN_ONE` | `true` (if running single compose `ludy` service) | Omit when running separate API and worker roles |
| `POSTGRES_PASSWORD`, `LUDY_*_DB_PASSWORD`, `AUTH_DB_PASSWORD`, `AUTH_JWT_SECRET` | `openssl rand -hex 32` per key | Never leave `local-*` or sample values on a public URL |
| `EXPORT_ENCRYPTION_KEY` | `openssl rand -base64 32` | Required by kernel boot checks on public `PUBLIC_URL` |
| `LUDY_CONTEXT_TOKEN_KEY` | `openssl rand -hex 32` | Passed to both `migrate` and `ludy` |
| `AUTH_STEP_UP` | `required` | Keep default on public URL; enroll test TOTP MFA on Beta owner account |

### 3.2 Remote DOS Beta IdP (`AUTH_SIGN_IN=oauth`)

| Variable | Value / Source | Notes |
|---|---|---|
| `AUTH_SIGN_IN` | `oauth` | Shows only DOS Beta OAuth sign-in button |
| `AUTH_OAUTH_NAME` | `DOS Beta ID` | Display label on sign-in button |
| `AUTH_OAUTH_CLIENT_ID` | Beta OAuth App UUID from DOS Beta IdP | Public client with PKCE, exact redirect `<PUBLIC_URL>/oauth-login/callback` |
| `AUTH_ISSUER` | DOS Beta IdP `iss` | Verified JWT issuer |
| `AUTH_JWKS_URL` | `<AUTH_ISSUER>/.well-known/jwks.json` | Asymmetric ES256/RS256 JWKS |
| `PUBLIC_AUTH_URL` | DOS Beta Supabase Auth `/auth/v1` URL | Browser-reachable Auth origin |
| `PUBLIC_AUTH_ANON_KEY` | DOS Beta publishable (anon) key | Public key only; never service-role key |
| `AUTH_UPSTREAM_URL` | Empty (`AUTH_UPSTREAM_URL=`) | Disables bundled GoTrue proxy |
| `AUTH_ALLOWED_EMAILS` | Comma list of synthetic Beta test emails | Restricts sign-in strictly to synthetic test accounts (e.g. `beta-owner@example.com,beta-member@example.com`) |

### 3.3 Ludy MCP & OAuth 2.1 Server (`OAUTH_SERVER=on`)

| Variable | Value / Source | Notes |
|---|---|---|
| `OAUTH_SERVER` | `on` | Enables `PUBLIC_URL/mcp` and OAuth 2.1 consent/pairing |
| `OAUTH_JWKS` | Locally generated ES256 private JWK JSON (`{"keys":[...]}`) | Keep secret; never commit |
| `OAUTH_COOKIE_KEYS` | `openssl rand -base64 48` | Cookie signing secret(s) for consent interaction |

### 3.4 External Agent Gateway (`AGENT_GATEWAY_*`, A1 & `DOS/DOS.AI#8853`)

| Variable | Value / Source | Notes |
|---|---|---|
| `AGENT_GATEWAY_URL` | DOS Beta Gateway base URL | Leaving this unset keeps external agent chat 100% off |
| `AGENT_GATEWAY_CLIENT_ID` | Confidential client ID registered with DOS Beta | Used as `iss`/`sub` in RFC 7523 `private_key_jwt` |
| `AGENT_GATEWAY_KEY_ID` | ES256 `kid` registered with DOS Beta | Must match the public key in DOS Beta's client JWKS |
| `AGENT_GATEWAY_PRIVATE_KEY_PEM` or `AGENT_GATEWAY_PRIVATE_KEY_FILE` | Locally generated ES256 P-256 private key (PEM string or mounted file path) | Signs RFC 7523 assertions for `POST /v1/apps/oauth/token`; share only the corresponding **public** JWK with DOS Beta |

---

## 4. Deploy & Bootstrap Procedure

1. **Generate keys locally on the Beta host (never in git):**
   - Generate standard Ludy secrets (`POSTGRES_PASSWORD`, `LUDY_*_DB_PASSWORD`, `EXPORT_ENCRYPTION_KEY`, `LUDY_CONTEXT_TOKEN_KEY`, `OAUTH_JWKS`, `OAUTH_COOKIE_KEYS`) per [mcp-endpoint.md](mcp-endpoint.md) and [self-host/README.md](../self-host/README.md).
   - Generate a dedicated ES256 (P-256) keypair for `AGENT_GATEWAY_PRIVATE_KEY_FILE` (or `AGENT_GATEWAY_PRIVATE_KEY_PEM`) and export only the **public** JWK (`kid` = `AGENT_GATEWAY_KEY_ID`) to register with DOS Beta Gateway.
2. **Register Beta client endpoints with DOS Beta:**
   - Redirect URI in DOS Beta IdP: `<PUBLIC_URL>/oauth-login/callback` (exact match, no wildcard).
   - Confidential client ID + public JWK in DOS Beta Gateway (`AGENT_APP_CHAT_ENABLED=true`).
3. **Prepare `.env` (`chmod 600 .env`) and start the stack:**

   ```bash
   docker compose up -d --build
   ```

4. **Verify boot & discovery endpoints:**
   - `curl -fsS "$PUBLIC_URL/health"` returns 200.
   - `curl -fsS "$PUBLIC_URL/version"` matches the deployed commit SHA.
   - `curl -fsS "$PUBLIC_URL/.well-known/oauth-protected-resource/mcp"` and `curl -fsS "$PUBLIC_URL/.well-known/oauth-authorization-server"` return valid JSON.
5. **Create synthetic test org & connect MCP + wake webhook:**
   - Sign in as synthetic Member A (`owner` role, MFA enrolled) via DOS Beta ID (`AUTH_SIGN_IN=oauth`), create one synthetic test org, and invite synthetic Member B (`member` role with `vy.use` permission).
   - Connect DOS Beta Claw to `PUBLIC_URL/mcp` via OAuth 2.1 consent (or pairing code fallback per [mcp-endpoint.md](mcp-endpoint.md)) and configure the signed wake webhook receiver (`Ludy-Signature` HMAC-SHA256 per [mcp-wake-webhook.md](mcp-wake-webhook.md)).

---

## 5. Wire Contract Verification (`DOS/DOS.AI#8853`)

Confirm the Beta stack speaks the merged `DOS/DOS.AI#8853` contract (API first, SDK later) strictly server-to-server from `apps/kernel`:

- `POST /v1/apps/oauth/token`: exchanges RFC 7523 ES256 `private_key_jwt` + server-resolved verified DOS ID subject (`ludy_kernel.user_account`) for a short-lived `aud=agent-chat` token.
- `POST /v1/apps/agents/{agent_id}/sessions`: creates/resolves the member-sealed session (`dosclaw:app:<32 hex>`).
- `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/messages`: sends user message with `Idempotency-Key` and streams SSE events `session.status_running`, `agent.message_delta`, `agent.message_snapshot`, `agent.message`, `session.status_idle`, and `session.error`.
- `GET /v1/apps/agents/{agent_id}/sessions/{session_id}/events`: reads session event history.
- `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/interrupt`: interrupts an active turn when the user cancels or a kill-switch/budget check trips.

---

## 6. Five Beta Acceptance Checks

Run these 5 end-to-end checks once DOS Beta activates (expected in 2 to 3 days) and record pass/fail evidence on [#5673](https://github.com/DOS/Ludy/issues/5673):

| # | Check | Procedure | Expected Pass Criterion |
|---|---|---|---|
| **1** | **Auto-provisioned `vy`** | Create a new synthetic org in Ludy Beta as Member A, then open coworker chat ("Hỏi Vy") and send a prompt. | Org entitlement (`gm`) is active immediately with zero manual setup; DOS Beta provisions `vy` automatically; `apps/kernel` relays `session.status_running` -> `agent.message_delta` -> `agent.message` -> `session.status_idle` over Ludy SSE; browser makes zero calls to DOS Gateway. |
| **2** | **Add-on coworker lifecycle (`ly`, `dy`, `uy`)** | Enable an add-on coworker entitlement (e.g. `ly`), run a chat turn in the coworker switcher, then cancel/disable the entitlement. | Enabling triggers provisioning and exposes the coworker in Ludy UI; cancelling updates entitlement status, triggers deprovisioning, and blocks subsequent chat turns for that coworker. |
| **3** | **Per-member isolation (Member A vs Member B)** | Member A and Member B in the same synthetic org stream chat turns concurrently; attempt from Member B to read Member A's thread ID, recall Member A's private prompt in Honcho memory, or pass a forged subject ID in request payloads. | Member B sees zero rows from Member A's threads (RLS `member_user_id`), receives zero Honcho memory from Member A (`dosclaw:app:<32 hex>`), and forged client subject overrides are ignored/rejected server-side. |
| **4** | **Fail-closed security & AI-off checks** | Exercise each failure gate individually: (a) revoked `agent_grant`, (b) foreign `agent_id`, (c) expired gateway token, (d) active kill switch (global/org/module/agent), (e) exhausted AI budget, (f) AI switched off, (g) `AGENT_GATEWAY_URL` unset, (h) tampered wake webhook (`Ludy-Signature` bad MAC or timestamp > 5 min). | Every gate (a)-(e) and (h) fails closed with zero state mutation or execution; with AI off (f) or `AGENT_GATEWAY_URL` unset (g), core Ludy screens and deterministic Home signals continue working normally. |
| **5** | **MCP read + R2/R3 proposal + human approval round-trip** | Ask the Beta coworker agent to inspect synthetic org records via `PUBLIC_URL/mcp` and propose an R2/R3 action; open Ludy Inbox as approver and approve the proposal. | Agent reads only grant-allowed data through `PUBLIC_URL/mcp`, creates a pending proposal via `kernel.mcp.propose` (never mutating directly from chat), approver receives `kernel.approval_waiting`, and `kernel.proposal.approve` executes via `Runtime.execute()`. |

---

## 7. Post-Test Teardown & Cleanup

1. Confirm `pilot` was never referenced or modified during Beta testing.
2. When Beta verification is complete or keys rotate, revoke the Beta OAuth client and gateway keypair on DOS Beta and run `docker compose down -v` on the Beta host to purge synthetic volumes.
3. Post the 5 acceptance check results and any follow-up findings on [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673). Any `pilot` or Production rollout remains gated on explicit owner approval and a separate Production runbook.
