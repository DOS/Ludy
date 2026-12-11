<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy Cloud x DOS Claw: Coworkers Chat, Auto-Provisioned Vy, and Add-On Agents

- **Status:** Approved architecture & delivery plan (2026-12-01, owner decisions A1/A2/A3 recorded), tracking [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673) ([Slice A #5681](https://github.com/DOS/Ludy/issues/5681), [Slice B #5682](https://github.com/DOS/Ludy/issues/5682), [Slice C #5683](https://github.com/DOS/Ludy/issues/5683)) and companion [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053) / [DOS/DOS.AI#8853](https://github.com/DOS/DOS.AI/pull/8853).
- **Builds on:**
  - [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md) (Vy's brain is a DOS Claw agent; Ludy is the gate and source of truth, decisions 1 to 14)
  - [ADR-0049](../adr/0049-member-scoped-vy.md) (Vy working under one member's rights; `vy.use` permission, private data isolation)
  - [ADR-0028](../adr/0028-identity-sessions-and-revocation.md) & `#4704` (`AUTH_SIGN_IN=oauth`, `AUTH_OAUTH_CLIENT_ID`, `ludy_kernel.user_account`)
  - [ADR-0029](../adr/0029-agents-positions-and-org-chart.md) & [ADR-0018](../adr/0018-untrusted-content.md) (risk tiers R0 to R3, human approvals, tainted AI output)
  - [Scope gate](../product/scope.md) & `DESIGN.md` 1.1 (OPC/SME AI-first gate; Vy is both coworker and assistant, while Ly, Dy, Uy are coworkers)
- **Runbooks referenced:** [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md), [mcp-endpoint.md](../runbooks/mcp-endpoint.md), [mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md), [split-app-api.md](../runbooks/split-app-api.md)
- **Vietnamese owner summary:** [ludy-cloud-dos-claw.vi.md](ludy-cloud-dos-claw.vi.md)

---

## 1. Owner Decisions (2026-12-01, #5673 & DOS/DOS.AI#7053)

JOY made Ludy Cloud x DOS Claw mandatory and established four product and architectural decisions:

1. **Vy is created automatically on Cloud org creation.** When a new Ludy Cloud org is created, Ludy triggers the configured external provisioning hook to provision the org's default `vy` agent (a DOS Claw agent). Members perform zero manual setup.
2. **Add-ons are sold and entitled by Ludy Cloud.** Customers purchase `ly`, `dy`, `uy` (and future coworkers such as `hy`) inside Ludy Cloud. Ludy Cloud holds the per-org entitlement `(org_id, coworker_key, status)`, calls the configured provisioning API to create or remove the corresponding agent, and DOS bills Ludy Cloud's app wallet per agent plus token usage. DOS attaches no retail price.
3. **Members chat with coworkers inside Ludy's UI.** All chat calls run strictly server-to-server from Ludy's backend (`apps/kernel` via the generic open-core HTTP+SSE external agent client in `packages/agent`) to the configured external agent gateway (`AGENT_GATEWAY_URL`, e.g. DOS Gateway `service/appchat`). The browser (`apps/app`) never calls `api.dos.ai` directly. Every member gets a sealed session (`dosclaw:app:<32 hex>`) bound to their verified DOS ID subject.
4. **Existing MCP + signed wake webhook remain the business-data gate.** DOS Claw agents read Ludy data and submit R2/R3 proposals exclusively through `PUBLIC_URL/mcp` (OAuth 2.1 + PKCE, `agent_grant`) and wake up via the signed outbound webhook (`Ludy-Signature` HMAC-SHA256).

### Follow-Up Owner Decisions (2026-12-01: A1, A2, A3)

1. **A1 (Generic RFC 7523 HTTP+SSE client in open core, no separate chat adapter repo):** The generic RFC 7523 (`private_key_jwt`, ES256) HTTP+SSE external agent client lives directly in `DOS/Ludy` open core (`packages/agent`, `apps/kernel`, `apps/app`) behind `.env` (`AGENT_GATEWAY_URL`, `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, `AGENT_GATEWAY_PRIVATE_KEY_PEM` / `AGENT_GATEWAY_PRIVATE_KEY_FILE`), defaulting to 100% off when `AGENT_GATEWAY_URL` is unset. There are zero hardcoded DOS URLs or secrets in `DOS/Ludy`, `docker compose up` remains 100% standalone, and no separate `DOS/ludy-cloud` code repo is needed for chat. Only deployment secret keys (`.env` / secret stores) and future Cloud retail billing/checkout stay outside open core.
2. **A2 (Dedicated self-hosted Ludy Beta stack approved):** JOY approved deploying a dedicated self-hosted Ludy Beta stack on DOS Beta infrastructure (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth`, `AGENT_GATEWAY_*`, synthetic test org) per [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md), keeping live `pilot` completely untouched.
3. **A3 (Tracked open-core issues):** The open-core delivery slices are tracked in `DOS/Ludy` as [#5681](https://github.com/DOS/Ludy/issues/5681) (Slice A), [#5682](https://github.com/DOS/Ludy/issues/5682) (Slice B), and [#5683](https://github.com/DOS/Ludy/issues/5683) (Slice C), aligned with the merged `DOS/DOS.AI#8853` wire contract.

### Scope Gate Check ([docs/product/scope.md](../product/scope.md))

- **OPC & SME fit:** Gives a one-person company or SME owner a ready-to-use conversational coworker (`Vy`) from day one to ask cross-app questions and coordinate daily work, with specialized coworkers (`Ly`, `Dy`, `Uy`) added only when the org needs them.
- **Smallest slice:** One person creates a Ludy Cloud org and gets `Vy` provisioned automatically with zero OAuth pairing steps or manual key entry.
- **AI part named:** Interactive coworker chat routes to DOS Claw (`vy`, `ly`, `dy`, `uy`, with `vy` as general manager and assistant, and `ly`/`dy`/`uy` as domain coworkers per `packages/kernel-contract/src/coworkers.ts`). All model/agent spend is governed by the AI budget meter and kill switches, core screens keep working 100% with AI off, and people approve all money, messages, and spend in Ludy.

---

## 2. Invariant Constraints (Non-Negotiable)

1. **Open-core standalone guarantee (`AGENTS.md`, A1):** `docker compose up` in `DOS/Ludy` must run 100% standalone with zero DOS services, zero hardcoded DOS URLs, credentials, or project refs in the public repository. The generic RFC 7523 ES256 HTTP+SSE external agent client in open core defaults to 100% off when `AGENT_GATEWAY_URL` is unset; only deployment secret keys and future Cloud retail billing/checkout stay outside open core.
2. **Zero regression on in-app AI and AI-off mode:** Existing one-shot `metered()` AI features in `packages/agent/src/` (such as `today.brief`, `today.weekly`, `finance.*`, `crm.*`, `hr.*`, `sign.*`, `meetings.*`, `notes.*`) and deterministic Home signals (`kernel.today`, `kernel.signals.*`, `ludy_signals`) continue operating unchanged when `AGENT_GATEWAY_URL` is unset or DOS Claw is absent, and every screen remains fully usable when AI is switched off.
3. **One write path & human approval gate:** Every state change in Ludy runs through `Runtime.execute()` (`packages/kernel-runtime`). External agent chat output is tainted data (ADR-0018); Paperclip or DOS Claw approvals never count as Ludy approvals. R2/R3 actions proposed by a coworker land in Ludy's proposal queue (`kernel.mcp.propose` / `kernel.proposal.approve`).
4. **Pilot isolation (A2):** The live `pilot` deployment is NEVER a test target. End-to-end integration testing uses the approved dedicated self-hosted Ludy Beta stack (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with the DOS Beta IdP, `AGENT_GATEWAY_*`, synthetic test org) on DOS Beta infrastructure ([ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md)). Any connection touching `pilot` requires explicit owner approval in the coordinator chat and a dedicated runbook.

---

## 3. Target Architecture

```mermaid
flowchart LR
  Browser["Browser SPA (apps/app at APP_URL)"]
  Kernel["apps/kernel (http.ts SSE relay, Runtime.execute, auth.ts)"]
  AgentPkg["packages/agent (ExternalAgentChatPort, RFC 7523 HTTP+SSE client, meter.ts)"]
  Gateway["External Agent Gateway (AGENT_GATEWAY_URL, e.g. DOS service/appchat)"]
  DosClaw["DOS Claw (dosclaw:app:hash session, Honcho per-member memory)"]
  McpWake["Ludy MCP (PUBLIC_URL/mcp) & Signed Wake Webhook (Ludy-Signature)"]

  Browser <-->|"Bearer JWT + Authenticated SSE"| Kernel
  Kernel <-->|"withAiScope + AiMeter + kill_switch"| AgentPkg
  AgentPkg <-->|"Off when AGENT_GATEWAY_URL unset; else RFC 7523 ES256 + SSE"| Gateway
  Gateway <-->|"Sealed session + verified member_ref"| DosClaw
  DosClaw <-->|"OAuth 2.1 tools + HMAC-SHA256 wake"| McpWake
  McpWake <-->|"agent_grant + Runtime.execute"| Kernel
```

### Key Runtime Flows

1. **Identity & Member Subject Resolution:**
   - When `AUTH_SIGN_IN=oauth` is active (`apps/kernel/src/auth-oauth.ts`, `apps/kernel/src/auth.ts`), `createTokenVerifier()` verifies the JWT and `resolveIdentity()` (`packages/kernel/src/identity.ts`) calls `ludy_kernel.identity_resolve(...)`, storing `(issuer, subject)` in `ludy_kernel.user_account`.
   - When a member opens coworker chat in `apps/app`, `apps/kernel` authenticates the member's session, verifies org membership (`tenant_member`), checks the `vy.use` / coworker chat permission and kill switches, and resolves the member's verified `(issuer, subject)` strictly server-side from `ludy_kernel.user_account` (mirroring the pattern of `ludy_kernel.user_auth_subject(uuid)`). Browser payloads never supply or override the subject.
2. **Server-to-Server Chat Relay, Wire Contract (`DOS/DOS.AI#8853`), & Metering:**
   - `apps/kernel` enters `withAiScope({ orgId, agentId, meter }, ...)` (`packages/agent/src/meter.ts`, backed by `apps/kernel/src/ai-meter.ts`) and checks all kill switches (`global_kill_switch_on('ai')`, org, module, and agent `ludy_kernel.kill_switch` scopes) plus budget reservations before invoking `ExternalAgentChatPort`.
   - When `AGENT_GATEWAY_URL` is unset, the open-core port defaults to disabled/no-op with zero outbound traffic. When configured via `.env` (`AGENT_GATEWAY_URL`, `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, `AGENT_GATEWAY_PRIVATE_KEY_PEM` / `AGENT_GATEWAY_PRIVATE_KEY_FILE`), the open-core generic HTTP+SSE client follows the merged `DOS/DOS.AI#8853` wire contract (API first, SDK later):
     - **Token exchange:** `POST /v1/apps/oauth/token` with RFC 7523 `private_key_jwt` (ES256) and verified DOS ID subject to mint a short-lived gateway JWT (`aud=agent-chat`).
     - **Session creation:** `POST /v1/apps/agents/{agent_id}/sessions` to open or resolve the sealed member session.
     - **Streaming message turn:** `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/messages` with `Idempotency-Key`, consuming upstream SSE events (`session.status_running`, `agent.message_delta`, `agent.message_snapshot`, `agent.message`, `session.status_idle`, `session.error`) and relaying them through `apps/kernel` to `apps/app` as a Ludy SSE response (`text/event-stream; charset=utf-8`, `cache-control: no-store`, `x-accel-buffering: no`, matching `apps/kernel/src/http.ts`).
     - **Events & interrupt:** `GET /v1/apps/agents/{agent_id}/sessions/{session_id}/events` for event replay/history and `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/interrupt` when the user cancels or a budget/kill-switch guard trips.
   - On completion, `AiMeter.record()` records token usage/cost and `Runtime.execute()` persists thread metadata in `ludy_kernel` (or releases the reservation on pre-answer failure).
3. **Provisioning & Entitlements:**
   - `kernel.org.create` (`packages/kernel/src/identity.ts`) creates the org in `ludy_kernel.tenant` and inserts the default entitlement row (`coworker_key = 'gm'`, active) when coworker provisioning is enabled.
   - An outbox/pg-boss worker job invokes `AgentProvisioningPort.onOrgCreated(orgId)` (a no-op when `AGENT_GATEWAY_URL` is unset). When configured, the open-core client calls the gateway provisioning endpoint to create the org's `Vy` agent and binds its external reference.
   - **Status (#7278, #7289 Part 1):** built as a pg-boss cron sweep (every 5 minutes, only when `AGENT_GATEWAY_URL` is set) instead of an outbox event, so `kernel.org.create` is unchanged and existing orgs are covered: the system command `kernel.coworker.provision.record` writes both `external_agent_id` and `external_grant_id` when the gateway returns `grant_id` (`DOS/DOS.AI#10066`), a new org (7 days) with no `gm` row gets its Vy chat-ready with zero manual setup, and a disabled `gm` row that holds an agent id is ended. v1 provisions role `vy` only; add-on roles (`ly`, `dy`, `uy`) remain open in `#7289`.
   - Purchasing or cancelling an add-on (`ly`, `dy`, `uy`) updates the org entitlement through `Runtime.execute()` and triggers `AgentProvisioningPort.onEntitlementChanged(orgId, coworkerKey, status)`. Retail billing/checkout and app-wallet reconciliation remain outside open core.
4. **Business Actions via MCP & Wake Webhook:**
   - During a chat turn or after a wake-up (`signal.fired`, `schedule.due`, `meetings.minutes_published`, `engage.*`, `ads.*`, `social.*`), the DOS Claw agent reads Ludy data and calls tools via `PUBLIC_URL/mcp` under its `agent_grant`.
   - R2/R3 commands remain proposal-only (`kernel.mcp.propose`), emitting `kernel.approval_waiting` notifications so humans approve or reject inside Ludy (`kernel.proposal.approve`).

---

## 4. Answers to the 5 Cross-PO Questions (from DOS/DOS.AI#7053)

| # | Question from DOS/DOS.AI#7053 | Ludy Platform Answer |
|---|---|---|
| **Q1** | **Beta & Production `PUBLIC_URL` + test org?** | Live `pilot` is never a test target. For integration testing, JOY approved (A2) a dedicated self-hosted Ludy Beta stack (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with DOS Beta IdP, `AGENT_GATEWAY_*`, synthetic test org) on DOS Beta infra ([ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md)). Production uses split origins per [split-app-api.md](../runbooks/split-app-api.md): API + `/mcp` at `PUBLIC_URL` (`https://api.ludy.vn`), web SPA at `APP_URL` (`https://app.ludy.vn`). |
| **Q2** | **Do Ludy Cloud members sign in with DOS ID?** | Yes. Ludy Cloud runs `AUTH_SIGN_IN=oauth` (`AUTH_OAUTH_CLIENT_ID`, `apps/kernel/src/auth-oauth.ts`). Ludy persists each member's verified `(issuer, subject)` on `ludy_kernel.user_account`. `apps/kernel` binds every chat session strictly server-side using the authenticated member's verified DOS ID subject, never a browser-supplied claim. |
| **Q3** | **Which Ludy service calls the chat API, and does UI need SSE?** | Calls go strictly server-to-server from `apps/kernel` via `ExternalAgentChatPort` and the generic open-core RFC 7523 ES256 HTTP+SSE client in `packages/agent` (behind `withAiScope`, `AiMeter`, and kill switches, defaulting to off when `AGENT_GATEWAY_URL` is unset). `apps/kernel` relays streamed SSE events (`text/event-stream`) over Ludy's own authenticated channel to `apps/app`; the browser never talks directly to `api.dos.ai`. |
| **Q4** | **Who creates the org's Vy agent on Cloud org creation?** | Automatic on Ludy Cloud org creation. `kernel.org.create` schedules a generic `AgentProvisioningPort.onOrgCreated()` hook (no-op when `AGENT_GATEWAY_URL` is unset). When configured, the open-core client calls the gateway provisioning endpoint to create the org's `Vy` agent with zero user setup. |
| **Q5** | **What does Ludy send for add-on coworkers, and who holds entitlement?** | Ludy holds and stores the per-org entitlement `(org_id, coworker_key, status)` for `vy` (`gm`, default) and add-ons `ly` (`finance`), `dy` (`sales`), `uy` (`marketing`), and future coworkers. Purchase/cancel triggers `AgentProvisioningPort.onEntitlementChanged()`; DOS bills Ludy Cloud's app wallet per agent + tokens (retail checkout/billing stays outside open core). Existing `PUBLIC_URL/mcp` and `Ludy-Signature` wake webhook remain unchanged. |

---

## 5. Five Delivery Slices

Each open-core slice maps to **one issue = one worktree = one PR**, keeping protected-path changes minimal and security-reviewed.

### Slice A: Open-Core Ports, RFC 7523 HTTP+SSE Client, & Entitlement Contract ([#5681](https://github.com/DOS/Ludy/issues/5681))
- **Packages:** `packages/agent`, `packages/kernel-contract`, `packages/kernel`, `supabase/migrations/`.
- **Scope:**
  - Define `ExternalAgentChatPort` and `AgentProvisioningPort` in `packages/agent` plus the generic RFC 7523 ES256 (`private_key_jwt`) HTTP+SSE client aligned with `DOS/DOS.AI#8853` (`POST /v1/apps/oauth/token`, `POST /v1/apps/agents/{agent_id}/sessions`, `POST .../messages` SSE stream `session.status_running`, `agent.message_delta`, `agent.message_snapshot`, `agent.message`, `session.status_idle`, `session.error`, `GET .../events`, `POST .../interrupt`; API first, SDK later).
  - Gate the client behind `.env` (`AGENT_GATEWAY_URL`, `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, `AGENT_GATEWAY_PRIVATE_KEY_PEM` / `AGENT_GATEWAY_PRIVATE_KEY_FILE`), defaulting to 100% off (safe no-op adapter) when `AGENT_GATEWAY_URL` is unset, with zero hardcoded DOS URLs or secrets. Follow `erasableSyntaxOnly` (explicit fields, const objects, zero parameter properties or enums) and include `// SPDX-License-Identifier: AGPL-3.0-only` headers.
  - Add generic `ludy_kernel` migration for org coworker entitlements (`org_id`, `coworker_key`, `status`, `external_agent_ref`, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`) and member chat thread metadata (`org_id`, `id`, `member_user_id`, `coworker_key`, `external_session_id`, restrictive member-only RLS policy mirroring `member_vy_result`).
  - Register `AI_FEATURES` keys for coworker chat in `packages/agent/src/meter.ts` and wire reservation/recording in `apps/kernel/src/ai-meter.ts`.
- **Verification:** Migration lint, RLS matrix tests, `meter-coverage.test.ts` compliance, no-op default port tests, and RFC 7523/SSE unit tests.

### Slice B: Open-Core Kernel Chat Relay & Member DOS ID Binding ([#5682](https://github.com/DOS/Ludy/issues/5682))
- **Packages:** `apps/kernel`, `packages/kernel`, `apps/kernel/test/invariant/`.
- **Scope:**
  - Add server-side helper/definer to read the authenticated member's verified `(issuer, subject)` from `ludy_kernel.user_account` for the current request (`actor.userId`), failing closed if the account has no verified OAuth subject when external chat is active.
  - Add `Runtime.execute()` commands/queries for chat session lifecycle and entitlement updates (one write path; audit IDs and fixed error codes only, never message text).
  - Add authenticated SSE relay route in `apps/kernel/src/http.ts` that validates session + membership + `vy.use`/coworker permission + all four kill-switch scopes + `AiMeter.admit()`, checks per-member rate/concurrency limits, calls `ExternalAgentChatPort`, streams `session.status_running` / `agent.message_delta` / `agent.message_snapshot` / `agent.message` / `session.status_idle` / `session.error` chunks to `apps/app`, supports `GET .../events` and `POST .../interrupt`, and records usage via `AiMeter.record()`.
  - Add invariant tests (`test/invariant/`) pinning: zero cross-member thread visibility, server-derived subject binding (forged client subject ignored/rejected), kill-switch and budget-exhaustion fail-closed checks, and zero bypass of R2/R3 proposal rules.
- **Verification:** Protected-path security review (Platform PO fresh-context flagship review), invariant suite + DB tests in CI.

### Slice C: Open-Core Coworker Chat UI ([#5683](https://github.com/DOS/Ludy/issues/5683))
- **Packages:** `apps/app`, `packages/ui`, `packages/kernel-contract`.
- **Scope:**
  - Build the in-app coworker chat drawer/view ("Hỏi Vy" / active coworker switcher using `{gm}`, `{finance}`, `{sales}`, `{marketing}` from `packages/kernel-contract/src/coworkers.ts`), consuming Ludy's authenticated SSE relay (`POST .../messages` stream + interrupt).
  - Render streamed responses as untrusted data (no raw HTML, plain-text links, no auto-execution) and show structured draft/proposal cards linking straight to Ludy's human-approval Inbox queue.
  - Handle AI-off, `AGENT_GATEWAY_URL` unset (disabled external chat), kill-switch active, and budget-exhausted states gracefully with clear Vietnamese copy while keeping all core screens and deterministic Home briefs/alerts operational.
  - Enforce `>= 44px` phone touch targets (`PHONE_TARGET`), keyboard navigation, focus management, ARIA labels, and contrast.
- **Verification:** Lint, Playwright/UI tests in CI, accessibility review.

### Slice D: Deployment Secrets & Future Cloud Retail Billing/Checkout (Outside Open Core)
- **Boundary (per A1):** No separate `DOS/ludy-cloud` code repo is needed for coworker chat or gateway connectivity because the generic RFC 7523 ES256 HTTP+SSE client lives in `DOS/Ludy` open core (`#5681`).
- **Scope outside open core:**
  - Environment secret injection for Beta and future Cloud hosts (`AGENT_GATEWAY_URL`, `AGENT_GATEWAY_CLIENT_ID`, `AGENT_GATEWAY_KEY_ID`, `AGENT_GATEWAY_PRIVATE_KEY_PEM` / `AGENT_GATEWAY_PRIVATE_KEY_FILE` stored in host secret managers, never in git).
  - Future Ludy Cloud retail billing/checkout and DOS app-wallet reconciliation for add-on coworkers (`ly`, `dy`, `uy`) when Cloud monetization opens.

### Slice E: Self-Hosted Beta Acceptance Matrix (Approved per A2)
- **Environment:** Dedicated self-hosted Ludy Beta stack ([ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md)) running `docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with DOS Beta IdP, `AGENT_GATEWAY_*` pointing to DOS Beta Gateway (`AGENT_APP_CHAT_ENABLED=true`), and a synthetic test org. Live `pilot` remains completely untouched.
- **5 Beta Acceptance Checks (executed once DOS Beta activates in 2 to 3 days):**
  1. **Auto-provisioned Vy:** Creating a synthetic Ludy org auto-creates its `vy` agent on DOS Beta with zero manual steps.
  2. **Add-on lifecycle:** Enabling `ly`, `dy`, or `uy` provisions the corresponding DOS Claw agent; cancelling revokes/removes it.
  3. **Per-member isolation:** Member A and Member B in the same org stream chat turns concurrently; Member B cannot list, read, or recall Member A's session history or Honcho memory.
  4. **Fail-closed security checks:** Revoked grant, foreign agent, expired token, engaged org/agent/global kill switch, exhausted AI budget, AI-off mode, `AGENT_GATEWAY_URL` unset, and tampered wake webhook (`Ludy-Signature` bad MAC or stale timestamp) all fail closed with zero runtime execution.
  5. **MCP + human approval round-trip:** Coworker agent reads via `PUBLIC_URL/mcp`, submits an R2/R3 proposal (`kernel.mcp.propose`), approver receives `kernel.approval_waiting`, and human approves in Ludy (`kernel.proposal.approve`).

---

## 6. Security Threat Model

| Threat | Mitigation in Ludy & Gateway Boundary |
|---|---|
| **Browser spoofs another member's DOS ID subject** | Browser never calls DOS Gateway and never passes a subject ID. `apps/kernel` authenticates the session JWT and looks up `(issuer, subject)` server-side from `ludy_kernel.user_account` for `actor.userId`. |
| **Cross-member chat history or memory leak** | Ludy chat thread tables enforce restrictive member-only RLS (`member_user_id = ctx_acting_user_id()` / `ctx_user_id()`). DOS Gateway derives `dosclaw:app:<32 hex>` and Honcho workspace per `(agent, grant, member_ref)`. |
| **Prompt injection or forged approval in chat** | Agent responses are rendered as tainted data (ADR-0018: no raw HTML, plain-text links). Paperclip/DOS Claw approvals never count; R2/R3 mutations must pass `kernel.mcp.propose` and human `kernel.proposal.approve` in Ludy. |
| **Budget or kill-switch bypass during SSE streaming** | `AiMeter.admit()` reserves budget and checks all four kill-switch scopes before opening the upstream SSE call; mid-stream interruption triggers `POST .../interrupt`; usage is recorded via `AiMeter.record()`. |
| **Unauthenticated or replayed wake webhook** | `Ludy-Signature` HMAC-SHA256 over `ts.rawBody` with per-grant rotating `whsec_` secret, 5-minute replay window, and 24-hour `Ludy-Event-Id` deduplication ([mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md)). |
| **Open-core leakage of DOS secrets or private endpoints** | `DOS/Ludy` holds only the generic `.env`-driven RFC 7523 HTTP+SSE client (100% off when `AGENT_GATEWAY_URL` is unset, zero hardcoded DOS URLs or keys); actual deployment keys (`AGENT_GATEWAY_PRIVATE_KEY_*`), endpoints, and future retail billing/checkout stay strictly in secret stores and outside open core (`gitleaks` + `pii-scan.mjs` enforce in CI). |

---

## 7. Cross-Repo Coordination Table

| Track / Item | Repo | Status / Sequence | Dependency & Owner Gate |
|---|---|---|---|
| Gateway `service/appchat` wire contract (`#8852` / `#8853`) | `DOS/DOS.AI` | **Merged (`DOS/DOS.AI#8853`)** | Defines `POST /v1/apps/oauth/token`, sessions, messages SSE, events, interrupt (API first, SDK later) |
| Partner app integration guide | `DOS/DOS.AI` | Follows `#8853` | Synced with Slice A/B (`#5681`, `#5682`) |
| DOS-Me app, grant, billing tables | `DOS/DOS.AI` (DOS-Me) | Planned PR 1 | Needs DOS-Me write authority |
| Status API `dosclaw:app:<hash>` + capability | `DOS/DOS.AI` | Planned PR 3 | Required for sealed per-member runtime sessions |
| Provisioning API + per-app wallet billing | `DOS/DOS.AI` | Planned after PR 3 | Required for auto-Vy & add-on provisioning |
| Consent & Connected Apps UI | `DOS/DOS.AI` | Planned PR 4 | Required for grant lifecycle |
| DOS-Me remote-MCP OAuth provider + broker + wake receiver | `DOS/DOS.AI` | Planned PR 6-8 | Connects to Ludy `PUBLIC_URL/mcp` & `Ludy-Signature` |
| Per-member Honcho memory + leak test | `DOS/DOS.AI` | Planned PR 9 | Required before enabling member-mode memory in Prod |
| Customer-org chart sync (`work.dos.ai`) | `DOS/DOS.AI` | Planned PR 10 | Gated on `#4008` and `#4935` |
| **Slice A** (`#5681`: ports, RFC 7523 HTTP+SSE client, schema) | `DOS/Ludy` | **Issue opened** | Protected-path security review by Platform PO |
| **Slice B** (`#5682`: kernel relay, DOS ID binding, invariants) | `DOS/Ludy` | **Issue opened** | Protected-path security review by Platform PO |
| **Slice C** (`#5683`: in-app coworker chat UI) | `DOS/Ludy` | **Issue opened** | Accessibility + UI review |
| **Slice D** (deployment keys & future retail billing/checkout) | Outside open core | No separate chat repo needed (A1) | Host `.env` keys for Beta; retail billing/checkout when Cloud launches |
| **Slice E** (Beta acceptance) | Ludy Beta + DOS Beta | **Approved (A2)**; awaiting DOS Beta activation (2 to 3 days) | [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md) (`pilot` untouched) |
| Production rollout & `pilot` runbook | Both | Future (post-Beta) | Explicit owner approval + dedicated runbook per deployment step |
