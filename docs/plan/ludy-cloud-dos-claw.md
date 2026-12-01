# Ludy Cloud x DOS Claw: Coworkers Chat, Auto-Provisioned Vy, and Add-On Agents

- **Status:** Proposed architecture & delivery plan (2026-12-01), tracking [DOS/Ludy#5673](https://github.com/DOS/Ludy/issues/5673) and companion [DOS/DOS.AI#7053](https://github.com/DOS/DOS.AI/issues/7053).
- **Builds on:**
  - [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md) (Vy's brain is a DOS Claw agent; Ludy is the gate and source of truth, decisions 1 to 14)
  - [ADR-0049](../adr/0049-member-scoped-vy.md) (Vy working under one member's rights; `vy.use` permission, private data isolation)
  - [ADR-0028](../adr/0028-identity-sessions-and-revocation.md) & `#4704` (`AUTH_SIGN_IN=oauth`, `AUTH_OAUTH_CLIENT_ID`, `ludy_kernel.user_account`)
  - [ADR-0029](../adr/0029-agents-positions-and-org-chart.md) & [ADR-0018](../adr/0018-untrusted-content.md) (risk tiers R0 to R3, human approvals, tainted AI output)
  - [Scope gate](../product/scope.md) & `DESIGN.md` 1.1 (OPC/SME AI-first gate; Vy is both coworker and assistant, while Ly, Dy, Uy are coworkers)
- **Runbooks referenced:** [mcp-endpoint.md](../runbooks/mcp-endpoint.md), [mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md), [split-app-api.md](../runbooks/split-app-api.md)
- **Vietnamese owner summary:** [ludy-cloud-dos-claw.vi.md](ludy-cloud-dos-claw.vi.md)

---

## 1. Owner Decisions (2026-12-01, #5673 & DOS/DOS.AI#7053)

JOY made Ludy Cloud x DOS Claw mandatory and established four product and architectural decisions:

1. **Vy is created automatically on Cloud org creation.** When a new Ludy Cloud org is created, Ludy Cloud calls DOS to provision the org's default `vy` agent (a DOS Claw agent). Members perform zero manual setup.
2. **Add-ons are sold and entitled by Ludy Cloud.** Customers purchase `ly`, `dy`, `uy` (and future coworkers such as `hy`) inside Ludy Cloud. Ludy Cloud holds the per-org entitlement `(org_id, coworker_key, status)`, calls DOS's Provisioning API to create or remove the corresponding agent, and DOS bills Ludy Cloud's app wallet per agent plus token usage. DOS attaches no retail price.
3. **Members chat with coworkers inside Ludy's UI.** All chat calls run strictly server-to-server from Ludy's backend (`apps/kernel` through the private Cloud adapter) to the DOS Gateway (`service/appchat`). The browser (`apps/app`) never calls `api.dos.ai` directly. Every member gets a sealed session (`dosclaw:app:<32 hex>`) bound to their verified DOS ID subject.
4. **Existing MCP + signed wake webhook remain the business-data gate.** DOS Claw agents read Ludy data and submit R2/R3 proposals exclusively through `PUBLIC_URL/mcp` (OAuth 2.1 + PKCE, `agent_grant`) and wake up via the signed outbound webhook (`Ludy-Signature` HMAC-SHA256).

### Scope Gate Check ([docs/product/scope.md](../product/scope.md))

- **OPC & SME fit:** Gives a one-person company or SME owner a ready-to-use conversational coworker (`Vy`) from day one to ask cross-app questions and coordinate daily work, with specialized coworkers (`Ly`, `Dy`, `Uy`) added only when the org needs them.
- **Smallest slice:** One person creates a Ludy Cloud org and gets `Vy` provisioned automatically with zero OAuth pairing steps or manual key entry.
- **AI part named:** Interactive coworker chat routes to DOS Claw (`vy`, `ly`, `dy`, `uy`, with `vy` as general manager and assistant, and `ly`/`dy`/`uy` as domain coworkers per `packages/kernel-contract/src/coworkers.ts`). All model/agent spend is governed by the AI budget meter and kill switches, core screens keep working 100% with AI off, and people approve all money, messages, and spend in Ludy.

---

## 2. Invariant Constraints (Non-Negotiable)

1. **Open-core standalone guarantee (`AGENTS.md`):** `docker compose up` in `DOS/Ludy` must run 100% standalone with zero DOS services, zero DOS-specific code paths, and zero DOS URLs, credentials, or project refs in the public repository. Anything DOS-specific lives in the private Ludy Cloud layer (`DOS/ludy-cloud`) behind generic open-core ports.
2. **Zero regression on in-app AI and AI-off mode:** Existing one-shot `metered()` AI features in `packages/agent/src/` (such as `today.brief`, `today.weekly`, `finance.*`, `crm.*`, `hr.*`, `sign.*`, `meetings.*`, `notes.*`) and deterministic Home signals (`kernel.today`, `kernel.signals.*`, `ludy_signals`) continue operating unchanged when DOS Claw is absent, and every screen remains fully usable when AI is switched off.
3. **One write path & human approval gate:** Every state change in Ludy runs through `Runtime.execute()` (`packages/kernel-runtime`). External agent chat output is tainted data (ADR-0018); Paperclip or DOS Claw approvals never count as Ludy approvals. R2/R3 actions proposed by a coworker land in Ludy's proposal queue (`kernel.mcp.propose` / `kernel.proposal.approve`).
4. **Pilot isolation:** The live `pilot` deployment is NEVER a test target. End-to-end integration testing uses a dedicated self-hosted Ludy Beta stack (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with the DOS Beta IdP, synthetic test org) on DOS Beta infrastructure. Any connection touching `pilot` requires explicit owner approval in the coordinator chat and a dedicated runbook.

---

## 3. Target Architecture

```mermaid
flowchart LR
  Browser["Browser SPA (apps/app at APP_URL)"]
  Kernel["apps/kernel (http.ts SSE relay, Runtime.execute, auth.ts)"]
  AgentPkg["packages/agent (ExternalAgentChatPort, AgentProvisioningPort, meter.ts)"]
  Cloud["Private Cloud Layer (DOS/ludy-cloud: private_key_jwt ES256)"]
  DosGw["DOS Gateway (service/appchat, Provisioning API, App Wallet)"]
  DosClaw["DOS Claw (dosclaw:app:hash session, Honcho per-member memory)"]
  McpWake["Ludy MCP (PUBLIC_URL/mcp) & Signed Wake Webhook (Ludy-Signature)"]

  Browser <-->|"Bearer JWT + Authenticated SSE"| Kernel
  Kernel <-->|"withAiScope + AiMeter + kill_switch"| AgentPkg
  AgentPkg <-->|"Port interface (no-op in open-core)"| Cloud
  Cloud <-->|"RFC 7523 token exchange + SSE + provisioning"| DosGw
  DosGw <-->|"Sealed session + verified member_ref"| DosClaw
  DosClaw <-->|"OAuth 2.1 tools + HMAC-SHA256 wake"| McpWake
  McpWake <-->|"agent_grant + Runtime.execute"| Kernel
```

### Key Runtime Flows

1. **Identity & Member Subject Resolution:**
   - When `AUTH_SIGN_IN=oauth` is active (`apps/kernel/src/auth-oauth.ts`, `apps/kernel/src/auth.ts`), `createTokenVerifier()` verifies the JWT and `resolveIdentity()` (`packages/kernel/src/identity.ts`) calls `ludy_kernel.identity_resolve(...)`, storing `(issuer, subject)` in `ludy_kernel.user_account`.
   - When a member opens coworker chat in `apps/app`, `apps/kernel` authenticates the member's session, verifies org membership (`tenant_member`), checks the `vy.use` / coworker chat permission and kill switches, and resolves the member's verified `(issuer, subject)` strictly server-side from `ludy_kernel.user_account` (mirroring the pattern of `ludy_kernel.user_auth_subject(uuid)`). Browser payloads never supply or override the subject.
2. **Server-to-Server Chat Relay & Metering:**
   - `apps/kernel` enters `withAiScope({ orgId, agentId, meter }, ...)` (`packages/agent/src/meter.ts`, backed by `apps/kernel/src/ai-meter.ts`) and checks all kill switches (`global_kill_switch_on('ai')`, org, module, and agent `ludy_kernel.kill_switch` scopes) plus budget reservations before invoking `ExternalAgentChatPort`.
   - The private Cloud adapter exchanges its `private_key_jwt` (RFC 7523, ES256) and grant + verified DOS ID subject for a 5-minute DOS Gateway JWT (`aud=agent-chat`), forwards the message with `Idempotency-Key` to `POST /v1/apps/agents/{agent_id}/sessions/{session_id}/messages`, and streams `agent.message_delta` / `agent.message` / `session.status_idle` / `session.error` events back through `apps/kernel` to `apps/app` as a Ludy SSE response (`text/event-stream; charset=utf-8`, `cache-control: no-store`, `x-accel-buffering: no`, matching `apps/kernel/src/http.ts`).
   - On completion, `AiMeter.record()` records token usage/cost and `Runtime.execute()` persists thread metadata in `ludy_kernel` (or releases the reservation on pre-answer failure).
3. **Provisioning & Entitlements:**
   - `kernel.org.create` (`packages/kernel/src/identity.ts`) creates the org in `ludy_kernel.tenant` and inserts the default entitlement row (`coworker_key = 'gm'`, active) when coworker provisioning is enabled.
   - An outbox/pg-boss worker job invokes `AgentProvisioningPort.onOrgCreated(orgId)` (a no-op in open-core self-host). In Ludy Cloud, the private adapter calls DOS's Provisioning API to create the org's `Vy` DOS Claw agent and binds its external reference.
   - Purchasing or cancelling an add-on (`ly`, `dy`, `uy`) updates the org entitlement through `Runtime.execute()` and triggers `AgentProvisioningPort.onEntitlementChanged(orgId, coworkerKey, status)`.
4. **Business Actions via MCP & Wake Webhook:**
   - During a chat turn or after a wake-up (`signal.fired`, `schedule.due`, `meetings.minutes_published`, `engage.*`, `ads.*`, `social.*`), the DOS Claw agent reads Ludy data and calls tools via `PUBLIC_URL/mcp` under its `agent_grant`.
   - R2/R3 commands remain proposal-only (`kernel.mcp.propose`), emitting `kernel.approval_waiting` notifications so humans approve or reject inside Ludy (`kernel.proposal.approve`).

---

## 4. Answers to the 5 Cross-PO Questions (from DOS/DOS.AI#7053)

| # | Question from DOS/DOS.AI#7053 | Ludy Platform Answer |
|---|---|---|
| **Q1** | **Beta & Production `PUBLIC_URL` + test org?** | Live `pilot` is never a test target. For integration testing, we propose a dedicated self-hosted Ludy Beta stack (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with DOS Beta IdP, synthetic test org) on DOS Beta infra (owner approval + runbook required before any hosted link). Production uses split origins per [split-app-api.md](../runbooks/split-app-api.md): API + `/mcp` at `PUBLIC_URL` (`https://api.ludy.vn`), web SPA at `APP_URL` (`https://app.ludy.vn`). |
| **Q2** | **Do Ludy Cloud members sign in with DOS ID?** | Yes. Ludy Cloud runs `AUTH_SIGN_IN=oauth` (`AUTH_OAUTH_CLIENT_ID`, `apps/kernel/src/auth-oauth.ts`). Ludy persists each member's verified `(issuer, subject)` on `ludy_kernel.user_account`. `apps/kernel` and the Cloud adapter bind every chat session strictly server-side using the authenticated member's verified DOS ID subject, never a browser-supplied claim. |
| **Q3** | **Which Ludy service calls the chat API, and does UI need SSE?** | Calls go strictly server-to-server from `apps/kernel` via `ExternalAgentChatPort` in `packages/agent` (behind `withAiScope`, `AiMeter`, and kill switches). `apps/kernel` relays streamed SSE events (`text/event-stream`) over Ludy's own authenticated channel to `apps/app`; the browser never talks directly to `api.dos.ai`. |
| **Q4** | **Who creates the org's Vy agent on Cloud org creation?** | Automatic on Ludy Cloud org creation. `kernel.org.create` schedules a generic `AgentProvisioningPort.onOrgCreated()` hook (no-op in open-core self-host). The private Cloud adapter calls DOS's Provisioning API to create the org's `Vy` agent with zero user setup. |
| **Q5** | **What does Ludy send for add-on coworkers, and who holds entitlement?** | Ludy Cloud owns and stores the per-org entitlement `(org_id, coworker_key, status)` for `vy` (`gm`, default) and add-ons `ly` (`finance`), `dy` (`sales`), `uy` (`marketing`), and future coworkers. Purchase/cancel triggers `AgentProvisioningPort.onEntitlementChanged()`; DOS bills Ludy Cloud's app wallet per agent + tokens. Existing `PUBLIC_URL/mcp` and `Ludy-Signature` wake webhook remain unchanged. |

---

## 5. Five Delivery Slices

Each slice maps to **one issue = one worktree = one PR** (once approved for implementation), keeping protected-path changes minimal and security-reviewed.

### Slice A: Open-Core Ports & Entitlement Contract (`DOS/Ludy`)
- **Packages:** `packages/agent`, `packages/kernel-contract`, `packages/kernel`, `supabase/migrations/`.
- **Scope:**
  - Define `ExternalAgentChatPort` (create/list sessions, send message with SSE stream events `delta`/`message`/`idle`/`error`, interrupt/cancel, fetch history) and `AgentProvisioningPort` (`onOrgCreated`, `onEntitlementChanged`, with a safe no-op default adapter when unconfigured) in `packages/agent`. Follow `erasableSyntaxOnly` (explicit fields, const objects, zero parameter properties or enums) and include `// SPDX-License-Identifier: AGPL-3.0-only` headers.
  - Add generic `ludy_kernel` migration for org coworker entitlements (`org_id`, `coworker_key`, `status`, `external_agent_ref`, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`) and member chat thread metadata (`org_id`, `id`, `member_user_id`, `coworker_key`, `external_session_id`, restrictive member-only RLS policy mirroring `member_vy_result`).
  - Register `AI_FEATURES` keys for coworker chat in `packages/agent/src/meter.ts` and wire reservation/recording in `apps/kernel/src/ai-meter.ts`.
- **Verification:** Migration lint, RLS matrix tests, `meter-coverage.test.ts` compliance, no-op default port tests.

### Slice B: Open-Core Kernel Chat Relay & Member DOS ID Binding (`apps/kernel`)
- **Packages:** `apps/kernel`, `packages/kernel`, `apps/kernel/test/invariant/`.
- **Scope:**
  - Add server-side helper/definer to read the authenticated member's verified `(issuer, subject)` from `ludy_kernel.user_account` for the current request (`actor.userId`), failing closed if the account has no verified OAuth subject when external chat is active.
  - Add `Runtime.execute()` commands/queries for chat session lifecycle and entitlement updates (one write path; audit IDs and fixed error codes only, never message text).
  - Add authenticated SSE relay route in `apps/kernel/src/http.ts` that validates session + membership + `vy.use`/coworker permission + all four kill-switch scopes + `AiMeter.admit()`, checks per-member rate/concurrency limits, calls `ExternalAgentChatPort`, streams chunks to `apps/app`, and records usage via `AiMeter.record()`.
  - Add invariant tests (`test/invariant/`) pinning: zero cross-member thread visibility, server-derived subject binding (forged client subject ignored/rejected), kill-switch and budget-exhaustion fail-closed checks, and zero bypass of R2/R3 proposal rules.
- **Verification:** Protected-path security review (Platform PO fresh-context flagship review), invariant suite + DB tests in CI.

### Slice C: Open-Core Coworker Chat UI (`apps/app`)
- **Packages:** `apps/app`, `packages/ui`, `packages/kernel-contract`.
- **Scope:**
  - Build the in-app coworker chat drawer/view ("Hỏi Vy" / active coworker switcher using `{gm}`, `{finance}`, `{sales}`, `{marketing}` from `packages/kernel-contract/src/coworkers.ts`), consuming Ludy's authenticated SSE relay.
  - Render streamed responses as untrusted data (no raw HTML, plain-text links, no auto-execution) and show structured draft/proposal cards linking straight to Ludy's human-approval Inbox queue.
  - Handle AI-off, unconfigured `ExternalAgentChatPort`, kill-switch active, and budget-exhausted states gracefully with clear Vietnamese copy while keeping all core screens and deterministic Home briefs/alerts operational.
  - Enforce `>= 44px` phone touch targets (`PHONE_TARGET`), keyboard navigation, focus management, ARIA labels, and contrast.
- **Verification:** Lint, Playwright/UI tests in CI, accessibility review.

### Slice D: Private Ludy Cloud Adapter Repo (`DOS/ludy-cloud`, Flagged for Owner Decision)
- **Repository:** Private `DOS/ludy-cloud` (verified not yet created in the `DOS/` GitHub organization).
- **Scope:**
  - Implement `ExternalAgentChatPort` and `AgentProvisioningPort` in private Cloud code injected at Cloud boot time (zero DOS URLs, secrets, or adapter code in `DOS/Ludy`).
  - Confidential-client authentication to DOS Gateway using `private_key_jwt` (ES256, RFC 7523), exchanging `(app, org, agent, verified_dos_id_subject)` for short-lived `aud=agent-chat` ES256 tokens.
  - Provisioning hooks for default `vy` on org creation and add-ons (`ly`, `dy`, `uy`), plus DOS app-wallet billing reconciliation (per-agent monthly fee + token usage).
- **Owner prerequisite:** Create private `DOS/ludy-cloud` repository and register Ludy Cloud Beta confidential client keys with DOS.

### Slice E: Self-Hosted Beta Acceptance Matrix
- **Environment:** Dedicated self-hosted Ludy Beta stack (`docker compose`, `OAUTH_SERVER=on`, `AUTH_SIGN_IN=oauth` paired with DOS Beta IdP, synthetic test org) talking to DOS Beta Gateway (`AGENT_APP_CHAT_ENABLED=true`). Live `pilot` remains completely untouched.
- **Acceptance Cases:**
  1. **Auto-provisioned Vy:** Creating a synthetic Ludy org auto-creates its `vy` agent on DOS Beta with zero manual steps.
  2. **Add-on lifecycle:** Enabling `ly`, `dy`, or `uy` provisions the corresponding DOS Claw agent; cancelling revokes/removes it.
  3. **Per-member isolation:** Member A and Member B in the same org stream chat turns concurrently; Member B cannot list, read, or recall Member A's session history or Honcho memory.
  4. **Fail-closed security checks:** Revoked grant, foreign agent, expired token, engaged org/agent/global kill switch, exhausted AI budget, AI-off mode, and tampered wake webhook (`Ludy-Signature` bad MAC or stale timestamp) all fail closed with zero runtime execution.
  5. **MCP + human approval round-trip:** Coworker agent reads via `PUBLIC_URL/mcp`, submits an R2/R3 proposal (`kernel.mcp.propose`), approver receives `kernel.approval_waiting`, and human approves in Ludy (`kernel.proposal.approve`).

---

## 6. Security Threat Model

| Threat | Mitigation in Ludy & Cloud Boundary |
|---|---|
| **Browser spoofs another member's DOS ID subject** | Browser never calls DOS Gateway and never passes a subject ID. `apps/kernel` authenticates the session JWT and looks up `(issuer, subject)` server-side from `ludy_kernel.user_account` for `actor.userId`. |
| **Cross-member chat history or memory leak** | Ludy chat thread tables enforce restrictive member-only RLS (`member_user_id = ctx_acting_user_id()` / `ctx_user_id()`). DOS Gateway derives `dosclaw:app:<32 hex>` and Honcho workspace per `(agent, grant, member_ref)`. |
| **Prompt injection or forged approval in chat** | Agent responses are rendered as tainted data (ADR-0018: no raw HTML, plain-text links). Paperclip/DOS Claw approvals never count; R2/R3 mutations must pass `kernel.mcp.propose` and human `kernel.proposal.approve` in Ludy. |
| **Budget or kill-switch bypass during SSE streaming** | `AiMeter.admit()` reserves budget and checks all four kill-switch scopes before opening the upstream SSE call; mid-stream interruption triggers `POST .../interrupt`; usage is recorded via `AiMeter.record()`. |
| **Unauthenticated or replayed wake webhook** | `Ludy-Signature` HMAC-SHA256 over `ts.rawBody` with per-grant rotating `whsec_` secret, 5-minute replay window, and 24-hour `Ludy-Event-Id` deduplication ([mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md)). |
| **Open-core leakage of DOS secrets or private endpoints** | `DOS/Ludy` holds only generic ports (`ExternalAgentChatPort`, `AgentProvisioningPort`) with no-op defaults; all DOS keys (`private_key_jwt`), URLs, and billing adapters live strictly in private `DOS/ludy-cloud` and secret stores (`gitleaks` + `pii-scan.mjs` enforce in CI). |

---

## 7. Cross-Repo Coordination Table

| Track / Item | Repo | Status / Sequence | Dependency & Owner Gate |
|---|---|---|---|
| Gateway `service/appchat` core (`#8852`) | `DOS/DOS.AI` | Draft PR #8852 open | None; unblocks Beta gateway contract |
| Partner app integration guide | `DOS/DOS.AI` | Planned after #8852 | Aligns wire contract with Slice A/B |
| DOS-Me app, grant, billing tables | `DOS/DOS.AI` (DOS-Me) | Planned PR 1 | Needs DOS-Me write authority |
| Status API `dosclaw:app:<hash>` + capability | `DOS/DOS.AI` | Planned PR 3 | Required for sealed per-member runtime sessions |
| Provisioning API + per-app wallet billing | `DOS/DOS.AI` | Planned after PR 3 | Required for Slice D auto-Vy & add-ons |
| Consent & Connected Apps UI | `DOS/DOS.AI` | Planned PR 4 | Required for grant lifecycle |
| DOS-Me remote-MCP OAuth provider + broker + wake receiver | `DOS/DOS.AI` | Planned PR 6-8 | Connects to Ludy `PUBLIC_URL/mcp` & `Ludy-Signature` |
| Per-member Honcho memory + leak test | `DOS/DOS.AI` | Planned PR 9 | Required before enabling member-mode memory in Prod |
| Customer-org chart sync (`work.dos.ai`) | `DOS/DOS.AI` | Planned PR 10 | Gated on `#4008` and `#4935` |
| **Slice A & B & C** (ports, SSE relay, UI) | `DOS/Ludy` | Ready to issue after plan approval | Protected-path security reviews by Platform PO |
| **Slice D** (private Cloud adapters) | `DOS/ludy-cloud` | **Blocked on owner prerequisite** | **Owner decision:** create private `DOS/ludy-cloud` repo + Beta app registration |
| **Slice E** (Beta acceptance) | Ludy Beta + DOS Beta | **Blocked on owner prerequisite** | **Owner decision:** approve self-hosted Ludy Beta stack on DOS Beta infra (`pilot` untouched) |
| Production rollout & `pilot` runbook | Both | Future (post-Beta) | Explicit owner approval + dedicated runbook per deployment step |
