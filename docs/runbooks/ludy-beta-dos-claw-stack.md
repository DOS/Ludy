<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: Dedicated Self-Hosted Ludy Beta Stack for DOS Claw Integration

Plan: [ludy-cloud-dos-claw.md](../plan/ludy-cloud-dos-claw.md) (owner decisions A1, A2, A3 of 2026-12-01 and Beta stack decisions of 2026-12-02).
Tracking: [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673), [#5681](https://github.com/DOS/Ludy/issues/5681), [#5682](https://github.com/DOS/Ludy/issues/5682), [#5683](https://github.com/DOS/Ludy/issues/5683), [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053), [DOS/DOS.AI#8853](https://github.com/DOS/DOS.AI/pull/8853), and [DOS/DOS.Me#2113](https://github.com/DOS/DOS.Me/pull/2113).
Related runbooks: [mcp-endpoint.md](mcp-endpoint.md), [mcp-wake-webhook.md](mcp-wake-webhook.md), [pilot-sign-in-remote-idp.md](pilot-sign-in-remote-idp.md).

## 1. Non-Negotiable Isolation & Security Rules

1. **Live `pilot` is completely untouched.** Never point DOS Beta, `AGENT_GATEWAY_*`, synthetic test orgs, or Beta test scripts at `pilot` (`app.ludy.vn`, `api.ludy.vn`, or the `pilot` host/database). This Beta stack runs in its own isolated Docker Compose containers and volumes on a shared DOS Beta host.
2. **Zero secrets or real data in git.** All `.env` values, ES256 private keys, OAuth JWKS, and cookie keys are generated and kept only on the Beta host (`chmod 600`) or secret manager. Never commit secrets, internal DOS URLs, or real customer/personal data.
3. **Synthetic test data only.** Create one synthetic Beta test org and synthetic test users (for example `@example.com` or DOS Beta sandbox test accounts). Never import real invoices, real bank records, or real customer contacts.
4. **Open-core default stays off.** When `AGENT_GATEWAY_URL` is unset, `DOS/Ludy` disables external agent chat and provisioning 100% and runs standalone with `docker compose up`.

---

## 2. Stack Topology & Single-Origin Rule

Per JOY's `2026-12-02` decisions on `#5673`:

1. **Deploy Ludy Beta first (with HTTPS domain):** Deploy the dedicated self-hosted Ludy Beta stack before registering Beta app credentials with DOS Claw, so all 5 acceptance checks (including `PUBLIC_URL/mcp` and signed wake webhooks) run end-to-end.
2. **Isolated containers and volumes on a shared DOS Beta host:** Run Ludy Beta using standard open-core `docker compose` (`docker-compose.yml` with an isolated Compose project name, containers, and volumes, optionally paired with `tools/deploy/caddy/compose.host.yml` or the host's TLS reverse proxy) on an existing DOS Beta server, leaving live `pilot` completely untouched.
3. **Canonical Beta origin and redirect:** Use `PUBLIC_URL=https://beta.ludy.vn` as the single HTTPS origin for the SPA, `/api`, `/mcp`, and `/oauth/interaction/<id>`, and register `https://beta.ludy.vn/oauth-login/callback` as the exact DOS Beta IdP redirect URI (no wildcards).

- **Single-origin requirement for `OAUTH_SERVER=on`:** As documented in [mcp-endpoint.md](mcp-endpoint.md) and `docker-compose.yml`, when `OAUTH_SERVER=on`, `APP_URL` must match `PUBLIC_URL`'s exact origin (`https://beta.ludy.vn`) or remain unset so it defaults to `PUBLIC_URL`.
- **SSE proxy rule:** The TLS reverse proxy fronting `https://beta.ludy.vn` -> local Ludy Beta container (`127.0.0.1:8080`) must pass `X-Forwarded-For` (`TRUSTED_PROXY_HOPS=1`), disable response buffering for `text/event-stream`, and allow idle SSE reads of at least 60 seconds.
- **Role mode on public Beta URL:** On `https://beta.ludy.vn`, either run split API/worker containers (per `tools/deploy/compose.pilot.yml` pattern) or set `LUDY_ALLOW_ALL_IN_ONE=true` for the single-instance Beta compose stack.

---

## 3. Prerequisites & Environment Variables (`.env`)

DOS Beta chat API is live in **company mode** (`DOS/DOS.AI#7053`). Collect these Beta inputs from the DOS Beta operator (public origins/IDs only; generate all Ludy-side secrets locally on the Beta host):

### 3.1 Core Stack & Hardening (`docker-compose.yml`)

| Variable | Value / Source | Notes |
|---|---|---|
| `PUBLIC_URL` | `https://beta.ludy.vn` | Exact single HTTPS origin of the Beta Ludy stack |
| `APP_URL` | Unset (or `https://beta.ludy.vn`) | Must match `PUBLIC_URL` when `OAUTH_SERVER=on` |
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
| `AUTH_OAUTH_CLIENT_ID` | Beta OAuth App UUID from DOS Beta IdP | Public client with PKCE, exact redirect `https://beta.ludy.vn/oauth-login/callback` |
| `AUTH_ISSUER` | DOS Beta IdP `iss` | Verified JWT issuer |
| `AUTH_JWKS_URL` | `<AUTH_ISSUER>/.well-known/jwks.json` | Asymmetric ES256/RS256 JWKS |
| `PUBLIC_AUTH_URL` | DOS Beta Supabase Auth `/auth/v1` URL | Browser-reachable Auth origin |
| `PUBLIC_AUTH_ANON_KEY` | DOS Beta publishable (anon) key | Public key only; never service-role key |
| `AUTH_UPSTREAM_URL` | Empty (`AUTH_UPSTREAM_URL=`) | Disables bundled GoTrue proxy |
| `AUTH_ALLOWED_EMAILS` | Comma list of synthetic Beta test emails | Restricts sign-in strictly to synthetic test accounts (e.g. `beta-owner@example.com,beta-member@example.com`) |

### 3.3 Ludy MCP & OAuth 2.1 Server (`OAUTH_SERVER=on`)

| Variable | Value / Source | Notes |
|---|---|---|
| `OAUTH_SERVER` | `on` | Enables `https://beta.ludy.vn/mcp` and OAuth 2.1 consent/pairing |
| `OAUTH_JWKS` | Locally generated ES256 private JWK JSON (`{"keys":[...]}`) | Keep secret; never commit |
| `OAUTH_COOKIE_KEYS` | `openssl rand -base64 48` | Cookie signing secret(s) for consent interaction |

### 3.4 External Agent Gateway (`AGENT_GATEWAY_*`, A1 & `DOS/DOS.AI#8853`)

| Variable | Value / Source | Notes |
|---|---|---|
| `AGENT_GATEWAY_URL` | `<DOS Beta Gateway base URL>` | Keep generic in docs (zero internal DOS URLs in git); leaving this unset keeps external agent chat 100% off |
| `AGENT_GATEWAY_CLIENT_ID` | Confidential client ID (`app_id`, e.g. `ludy-cloud-beta`) | Used as `iss`/`sub` in RFC 7523 `private_key_jwt` |
| `AGENT_GATEWAY_KEY_ID` | ES256 `kid` registered with DOS Beta | Must match the public key in DOS Beta's client JWKS |
| `AGENT_GATEWAY_PRIVATE_KEY_PEM` or `AGENT_GATEWAY_PRIVATE_KEY_FILE` | Locally generated ES256 named-curve P-256 private key (PEM string or mounted file path) | Signs RFC 7523 assertions for `POST /v1/apps/oauth/token`; share only the corresponding **public** JWK with DOS Beta |

---

## 4. Deploy & Bootstrap Procedure

1. **Generate keys locally on the Beta host (never share or commit private keys):**
   - Generate standard Ludy secrets (`POSTGRES_PASSWORD`, `LUDY_*_DB_PASSWORD`, `EXPORT_ENCRYPTION_KEY`, `LUDY_CONTEXT_TOKEN_KEY`, `OAUTH_JWKS`, `OAUTH_COOKIE_KEYS`) per [mcp-endpoint.md](mcp-endpoint.md) and [self-host/README.md](../self-host/README.md).
   - Generate a dedicated **named-curve** P-256 (ES256) keypair for `AGENT_GATEWAY_PRIVATE_KEY_FILE` (or `AGENT_GATEWAY_PRIVATE_KEY_PEM`). **Explicit curve parameters are refused** by DOS Beta Gateway, so `-param_enc named_curve` is mandatory:

     ```bash
     openssl ecparam -name prime256v1 -genkey -noout -param_enc named_curve -out ludy-beta-dosclaw.pem
     chmod 600 ludy-beta-dosclaw.pem
     node -e '
     const fs = require("node:fs"), crypto = require("node:crypto");
     const jwk = crypto.createPublicKey(fs.readFileSync("ludy-beta-dosclaw.pem", "utf8")).export({ format: "jwk" });
     console.log(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }));
     '
     ```

   - Keep `ludy-beta-dosclaw.pem` strictly on the Beta host (`chmod 600`); **never share or commit the private key**.
   - Send ONLY these non-secret fields to the DOS Claw operator via JOY:
     - `app_id` (for example `ludy-cloud-beta`)
     - `kid` (key ID matching `AGENT_GATEWAY_KEY_ID`)
     - Public JWK containing ONLY `{kty, crv, x, y}`
     - Synthetic test `org_ref` (the self-hosted Ludy Beta test org ID)
2. **Prepare `.env` (`chmod 600 .env`) and start the isolated Ludy Beta stack first:**
   - Ensure `PUBLIC_URL=https://beta.ludy.vn`, `AUTH_SIGN_IN=oauth`, `OAUTH_SERVER=on`, and `LUDY_ALLOW_ALL_IN_ONE=true` (or split API/worker) are set in the isolated Beta compose `.env`.
   - Start with an isolated Compose project name so containers and volumes remain separate from every other service on the shared DOS Beta host:

     ```bash
     docker compose -p ludy-beta up -d --build
     ```

3. **Register Beta client endpoints & receive DOS Beta grant details:**
   - Redirect URI in DOS Beta IdP: `https://beta.ludy.vn/oauth-login/callback` (exact match, no wildcard).
   - Confidential `app_id`, `kid`, and public `{kty, crv, x, y}` JWK in DOS Beta Gateway (`AGENT_APP_CHAT_ENABLED=true`), which returns `grant_id` and `agent_id` for company-mode E2E testing while automated provisioning is pending.
4. **Verify boot & discovery endpoints:**
   - `curl -fsS https://beta.ludy.vn/health` returns 200.
   - `curl -fsS https://beta.ludy.vn/version` matches the deployed commit SHA.
   - `curl -fsS https://beta.ludy.vn/.well-known/oauth-protected-resource/mcp` and `curl -fsS https://beta.ludy.vn/.well-known/oauth-authorization-server` return valid JSON.
5. **Create synthetic test org & connect MCP + wake webhook:**
   - Sign in as synthetic Member A (`owner` role, MFA enrolled) via DOS Beta ID (`AUTH_SIGN_IN=oauth`), create one synthetic test org (using its ID as `org_ref`), and invite synthetic Member B (`member` role with `vy.use` permission).
   - Connect DOS Beta Claw to `https://beta.ludy.vn/mcp` via OAuth 2.1 consent (or pairing code fallback per [mcp-endpoint.md](mcp-endpoint.md)) and configure the signed wake webhook receiver (`Ludy-Signature` HMAC-SHA256 per [mcp-wake-webhook.md](mcp-wake-webhook.md)).

---

## 5. Wire Contract Verification (`DOS/DOS.AI#8853` & `DOS/DOS.AI#7053`)

Confirm the Beta stack speaks the merged `DOS/DOS.AI#8853` contract (API first, SDK later) strictly server-to-server from `apps/kernel`:

- **Current Beta mode (`DOS/DOS.AI#7053`):** DOS Beta chat API is live in **company mode** today (one conversation space per org grant, separated by session ID; per-member workspace/memory isolation awaits DOS enabling member mode on Beta).
- **Post-grant warm-up (`503 agent_unavailable`):** Right after grant creation, the agent restarts once, so chat calls answer `503 agent_unavailable` for 2 to 3 minutes. Retry roughly every 30 seconds with the **same `Idempotency-Key`**.
- **Authoritative final message:** Treat the final `agent.message` SSE event as authoritative. Treat `agent.message_delta` and `agent.message_snapshot` as provisional, and **discard incomplete streamed deltas** if a turn ends without `agent.message`.
- `POST /v1/apps/oauth/token`: exchanges RFC 7523 ES256 `private_key_jwt` (with `grant_id` and server-resolved verified DOS ID subject from `ludy_kernel.user_account`) for a short-lived `aud=agent-chat` token.
- `POST /v1/apps/agents/{agent_id}/sessions`: creates/resolves the session.
- `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/messages`: sends user message with `Idempotency-Key` and streams SSE events `session.status_running`, `agent.message_delta`, `agent.message_snapshot`, `agent.message`, `session.status_idle`, and `session.error`.
- `GET /v1/apps/agents/{agent_id}/sessions/{session_id}/events`: reads session event history.
- `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/interrupt`: interrupts an active turn when the user cancels or a kill-switch/budget check trips.

---

## 6. Five Beta Acceptance Checks

Company-mode chat (`POST /v1/apps/oauth/token`, sessions, messages SSE, events, interrupt) and Checks 4 and 5 are ready to run once the Ludy Beta stack is up and DOS returns `grant_id` and `agent_id`. Record pass/fail evidence on [#5673](https://github.com/DOS/Ludy/issues/5673):

- **Pending automated provisioning (`Slice D`, Checks 1 and 2):** Automated provisioning (`POST/GET/DELETE /v1/apps/orgs/{org_ref}/agents` for `vy` auto-create and add-on `ly`/`dy`/`uy` lifecycle) awaits the DOS-Me provisioning migration reaching Beta ([DOS/DOS.Me#2113](https://github.com/DOS/DOS.Me/pull/2113)). Until then, a DOS operator creates the test agent and company grant manually so chat turns can be verified.
- **Org provisioning in Ludy (#7278, #7289 Part 1, owner steps only):** Ludy now ships the provisioning side and automatic `grant_id` wiring: a worker sweep every 5 minutes asks the gateway (`POST /v1/apps/orgs/{org_ref}/agents`, role `vy`) for the default Vy of an org created in the last 7 days that has no `gm` entitlement row, or whose active `gm` row holds no agent id, records both `externalAgentId` and `externalGrantId` when the gateway returns `grant_id` ([DOS/DOS.AI#10066](https://github.com/DOS/DOS.AI/issues/10066)), and ends the agent (`DELETE`) of a `gm` row an admin disabled. It runs only when `AGENT_GATEWAY_URL` is set. Steps for the owner or a DOS operator (an agent never runs them): (1) set the `AGENT_GATEWAY_*` variables of 3.4 and make sure the client may use the `agents:provision` scope on Beta; (2) create a synthetic org and, within 10 minutes, check that its `gm` entitlement is `active` with both `externalAgentId` and `externalGrantId` populated (`kernel.coworker.entitlement.list`) so Vy is chat-ready with zero manual grant setup (manual `kernel.coworker.entitlement.set` is only a fallback if the gateway omits `grant_id`); (3) disable the entitlement and check the agent is gone at the gateway and both ids are cleared. Gateway answers `402` (no payment), `409 app_not_provisionable` or `provision_limit_reached`, `429` and `5xx` stop the whole sweep, which then waits 5, 10, 20 ... up to 60 minutes before it asks again (a failing org waits the same way). v1 still provisions role `vy` (`gm`) only, so add-on roles (`ly`, `dy`, `uy`) stay manual and remain open in [#7289](https://github.com/DOS/Ludy/issues/7289) (blocked on the DOS-side per-app billing and add-on role contract). Reference: [DOS/DOS.Me#2113](https://github.com/DOS/DOS.Me/issues/2113). A disabled row that holds an agent id is cleared only when the gateway deletes the org's listed agent or lists that very agent as gone; an empty or partial list (any next-page marker) keeps the row and retries after the backoff (`agent_not_confirmed_gone`, `agent_list_incomplete`), so a missed agent is never forgotten. If the agent is truly gone and the gateway no longer lists it, an admin clears the row by hand (the entitlement command).
- **Pending member mode (Check 3):** Per-member workspace/memory isolation (`Member mode`, `dosclaw:app:<32 hex>`, Honcho per-member isolation) awaits DOS enabling member mode on Beta. Ludy-side thread RLS (`member_user_id`) and server-side DOS ID subject resolution remain active and testable immediately.

| # | Check | Status / Readiness | Procedure | Expected Pass Criterion |
|---|---|---|---|---|
| **1** | **Auto-provisioned `vy`** | Chat path live; auto-create awaits `DOS/DOS.Me#2113` on Beta | Create a new synthetic org in Ludy Beta as Member A, then open coworker chat ("Hỏi Vy") and send a prompt (with DOS operator manual grant until `DOS/DOS.Me#2113` reaches Beta; retry `503 agent_unavailable` every ~30s with same `Idempotency-Key` during the 2 to 3 minute post-grant restart). | Once `DOS/DOS.Me#2113` reaches Beta, org entitlement (`gm`) activates and provisions `vy` automatically with zero manual setup. In chat, `apps/kernel` relays `session.status_running` -> `agent.message_delta` -> authoritative `agent.message` -> `session.status_idle` over Ludy SSE (discarding incomplete deltas if `agent.message` is absent); browser makes zero calls to DOS Gateway. |
| **2** | **Add-on coworker lifecycle (`ly`, `dy`, `uy`)** | Awaits `DOS/DOS.Me#2113` on Beta | Enable an add-on coworker entitlement (e.g. `ly`), run a chat turn in the coworker switcher, then cancel/disable the entitlement. | Enabling triggers provisioning and exposes the coworker in Ludy UI; cancelling updates entitlement status, triggers deprovisioning, and blocks subsequent chat turns for that coworker. |
| **3** | **Per-member isolation (Member A vs Member B)** | Ludy RLS ready; DOS `Member mode` awaits Beta enablement | Member A and Member B in the same synthetic org stream chat turns concurrently; attempt from Member B to read Member A's thread ID, recall Member A's private prompt in Honcho memory, or pass a forged subject ID in request payloads. | Member B sees zero rows from Member A's threads (RLS `member_user_id`), forged client subject overrides are ignored/rejected server-side, and once DOS enables `Member mode` on Beta, Member B receives zero Honcho memory or workspace state from Member A (`dosclaw:app:<32 hex>`). |
| **4** | **Fail-closed security & AI-off checks** | Ready on Beta | Exercise each failure gate individually: (a) revoked `agent_grant`, (b) foreign `agent_id`, (c) expired gateway token, (d) active kill switch (global/org/module/agent), (e) exhausted AI budget, (f) AI switched off, (g) `AGENT_GATEWAY_URL` unset, (h) tampered wake webhook (`Ludy-Signature` bad MAC or timestamp > 5 min). | Every gate (a)-(e) and (h) fails closed with zero state mutation or execution; with AI off (f) or `AGENT_GATEWAY_URL` unset (g), core Ludy screens and deterministic Home signals continue working normally. |
| **5** | **MCP read + R2/R3 proposal + human approval round-trip** | Ready on Beta | Ask the Beta coworker agent to inspect synthetic org records via `https://beta.ludy.vn/mcp` and propose an R2/R3 action; open Ludy Inbox as approver and approve the proposal. | Agent reads only grant-allowed data through `https://beta.ludy.vn/mcp`, creates a pending proposal via `kernel.mcp.propose` (never mutating directly from chat), approver receives `kernel.approval_waiting`, and `kernel.proposal.approve` executes via `Runtime.execute()`. |

---

## 7. Post-Test Teardown & Cleanup

1. Confirm `pilot` was never referenced or modified during Beta testing.
2. When Beta verification is complete or keys rotate, revoke the Beta OAuth client and gateway keypair on DOS Beta and run `docker compose down -v` on the Beta host to purge synthetic volumes.
3. Post the 5 acceptance check results and any follow-up findings on [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673). Any `pilot` or Production rollout remains gated on explicit owner approval and a separate Production runbook.
