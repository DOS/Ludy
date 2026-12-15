# Claude and ChatGPT MCP Connector Directory Readiness Audit and Submission Plan

Issue: [#8034](https://github.com/DOS/Ludy/issues/8034) | Status: Readiness audit and submission plan (no directory submission or Production change executed by this document) | Date: 2026-12-15

Vietnamese version: [mcp-directory-submission.vi.md](mcp-directory-submission.vi.md)

## 1. Executive summary

Ludy already has a production-grade remote MCP server (`POST /mcp`, stateless Streamable HTTP, supporting MCP protocol revisions `2025-06-18`, `2025-11-25`, and `2026-07-28`) guarded by an embedded OAuth 2.1 authorization server (`oidc-provider`, ES256 JWTs, mandatory PKCE S256, RFC 8707 resource indicators, Dynamic Client Registration, and Client ID Metadata Documents). All three Vietnamese SME finance workflows scoped in #8034 (weekly financial pulse, overdue receivables, and month-end readiness) are already backed by deterministic, read-only MCP tools on `dev` with full MCP tool annotations (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and strict human-approval boundaries.

However, **Ludy cannot be submitted to either the Anthropic Claude Connectors Directory or the OpenAI ChatGPT Apps / Connectors Directory today** because of five concrete gaps:

1. **Production MCP and OAuth 2.1 are OFF (`OAUTH_SERVER=off`), blocked by a split-origin boot guard.** Live probes on 2026-12-15 confirm both `https://app.ludy.vn` (Vercel SPA) and `https://api.ludy.vn` (Caddy-fronted kernel) return `HTTP/2 200 text/html` (`index.html`) for `/mcp` and both OAuth `.well-known` discovery routes. Enabling `OAUTH_SERVER=on` on `api.ludy.vn` is currently blocked at startup by `apps/kernel/src/config.ts` (`APP_URL` must equal `PUBLIC_URL`'s origin).
2. **Missing OpenAI domain verification route.** `/.well-known/openai-apps-challenge` is not implemented on the kernel HTTP edge.
3. **Privacy policy, Terms of Service, and Support URL gaps.** `apps/web/src/content/privacy-en.ts` and `privacy-vi.ts` (v1.5) do not disclose the MCP endpoint, OAuth 2.1 grants, or business/contact data leaving Ludy to third-party AI providers. `ludy.vn` also lacks public `/terms` and `/support` pages required by directory submission forms.
4. **No real-client E2E verification or reviewer test org.** `docs/runbooks/mcp-connect-claude-chatgpt.md` still marks every real Claude and ChatGPT UI/OAuth step as unverified, and there is no dedicated synthetic-data Vietnamese SME demo organization + reviewer test account.
5. **Catalog sizing and stale runbook copy.** The `company_read` profile exposes 57 tools (127 across all write scopes). We should submit with read-only `ludy.read` as the default requested scope, verify automated directory scans against 57 tools (and decide whether to offer a narrower starter profile if needed), and update stale scope wording in `docs/runbooks/mcp-connect-claude-chatgpt.md`.

Ludy keeps full self-hosting support and its built-in AI coworker experience; directory distribution is purely an optional channel over the existing generic MCP endpoint, with no mandatory external AI vendor.

---

## 2. Live Production probe results (2026-12-15)

Read-only HTTPS probes were run on `2026-12-15T05:16Z` against both Production origins (`https://app.ludy.vn` and `https://api.ludy.vn`).

| Endpoint | HTTP status | `content-type` | Edge / Server | Observed response | Expected when `OAUTH_SERVER=on` |
| --- | --- | --- | --- | --- | --- |
| `GET https://app.ludy.vn/.well-known/oauth-protected-resource/mcp` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | SPA `index.html` fallback | JSON RFC 9728 protected resource metadata (or hosted on `api.ludy.vn`) |
| `GET https://app.ludy.vn/.well-known/oauth-authorization-server` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | SPA `index.html` fallback | JSON RFC 8414 authorization server metadata |
| `GET https://app.ludy.vn/mcp` | `200` | `text/html; charset=utf-8` | `Vercel` (`x-vercel-cache: HIT`) | SPA `index.html` fallback | `405 Method Not Allowed` (`allow: POST`) on `GET`, `401` with `WWW-Authenticate` on unauthenticated `POST` |
| `GET https://api.ludy.vn/.well-known/oauth-protected-resource/mcp` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Kernel SPA `index.html` fallback | JSON RFC 9728 metadata (`resource: "https://api.ludy.vn/mcp"`) |
| `GET https://api.ludy.vn/.well-known/oauth-authorization-server` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Kernel SPA `index.html` fallback | JSON RFC 8414 metadata (`issuer: "https://api.ludy.vn"`) |
| `GET https://api.ludy.vn/mcp` | `200` | `text/html; charset=UTF-8` | `Caddy` (Ludy kernel) | Kernel SPA `index.html` fallback | `405 Method Not Allowed` (`allow: POST`) |

**Conclusion:** `OAUTH_SERVER=on` is **not active** on Production. In addition, Production uses a split-origin topology: `app.ludy.vn` (Vercel) serves the SPA and connects to `https://api.ludy.vn` (kernel behind Caddy). Because `apps/kernel/src/config.ts` (lines 1766-1767) refuses to start with `OAUTH_SERVER=on` whenever `APP_URL` and `PUBLIC_URL` have different origins, turning on Production MCP requires a split-origin engineering slice before any Production env runbook can run.

Note: `https://api.ludy.vn` already serves the built kernel SPA bundle (`WEB_DIST`) as a fallback. The cleanest and safest architecture is to host the canonical remote MCP server and OAuth 2.1 consent interaction on `https://api.ludy.vn` (`PUBLIC_URL=https://api.ludy.vn`, resource `https://api.ludy.vn/mcp`), while allowing `APP_URL=https://app.ludy.vn` for normal app links and channel OAuth callbacks, OR proxying `/mcp`, `/oauth/*`, and `/.well-known/*` cleanly on `app.ludy.vn` with careful cookie and `TRUSTED_PROXY_HOPS` handling. Option 1 (`https://api.ludy.vn/mcp` with consent rendered from the kernel's own origin) keeps OAuth interaction cookies first-party on `api.ludy.vn`, avoids cross-origin cookie issues, and needs no Vercel proxy changes.

---

## 3. Directory requirements matrix: Claude vs ChatGPT

Verified against Anthropic Claude Connectors Directory and OpenAI ChatGPT Apps / Connectors Directory requirements (as of December 2026).

| Requirement area | Anthropic Claude Connectors Directory | OpenAI ChatGPT Apps / Connectors Directory | Ludy current status (on `dev`) |
| --- | --- | --- | --- |
| **Endpoint & transport** | Public HTTPS on port 443; Streamable HTTP recommended (SSE deprecated). | Public HTTPS production URL (no localhost/ngrok/self-signed certs); Streamable HTTP remote MCP. | **Ready in code, OFF in Prod.** Stateless Streamable HTTP `POST /mcp` (`mcp-protocol.ts`), revisions `2025-06-18`, `2025-11-25`, `2026-07-28`. `GET`/`DELETE` return `405`. |
| **OAuth 2.1 & PKCE** | OAuth 2.1 with mandatory PKCE `S256` advertised in metadata; refresh token rotation and RFC 6749 errors (`invalid_grant`). | OAuth 2.1 conforming to MCP authorization spec; PKCE mandatory; plain static bearer tokens not accepted for multi-user directory listings. | **Ready in code.** `oidc-provider` enforces `pkce: { required: () => true }` (`S256`), ES256 JWTs (`at+jwt`), rotating refresh tokens with reuse detection, RFC 8707 resource indicators. |
| **Client registration** | Supports Dynamic Client Registration (RFC 7591) and Client ID Metadata Documents (CIMD). | Supports DCR and CIMD; optional portal-configured client credentials (never bundled in repo/ZIP). | **Ready in code.** Both `registration: { enabled: true }` (DCR, public clients `token_endpoint_auth_method: 'none'`) and `clientIdMetadataDocument: { enabled: true }` are enabled. |
| **OAuth discovery metadata** | RFC 9728 (`/.well-known/oauth-protected-resource/mcp` + `WWW-Authenticate` on 401) and RFC 8414 (`/.well-known/oauth-authorization-server`). | RFC 9728 (`/.well-known/oauth-protected-resource` or path-suffixed + `WWW-Authenticate` on 401) and RFC 8414. | **Mostly ready.** Path-suffixed `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server` exist; add root `/.well-known/oauth-protected-resource` alias for client fallback compatibility. |
| **Redirect URIs** | Must allow `https://claude.ai/api/mcp/auth_callback` (Web, Desktop, Mobile, Cowork) and port-agnostic loopback `http://localhost/callback`, `http://127.0.0.1/callback` (Claude Code). | Must allow OpenAI / ChatGPT OAuth callback HTTPS redirect URIs registered via DCR/CIMD. | **Ready in code, needs explicit test.** `oauth-server.ts` allows exact HTTPS redirect URIs (no wildcards, max 5) and native loopback HTTP (`localhost`, `127.0.0.1`, `[::1]`). Add a unit test pinning Claude callback and loopback port-agnostic matching. |
| **Domain verification** | Verified against privacy/support/docs URLs and automated scan at `claude.ai/directory/manage` (Community badge after automated scan; manual review for Verified badge). | Mandatory DNS/HTTP ownership proof: serve exact OpenAI token string at `https://<mcp-host>/.well-known/openai-apps-challenge`, plus verified OpenAI Organization identity (`api.apps.write` permission). | **Gap for OpenAI.** No `/.well-known/openai-apps-challenge` route exists yet; OpenAI Organization verification is a human owner step. |
| **Tool schemas & annotations** | Every tool must have `title`, accurate `readOnlyHint`, and `destructiveHint`. Automated safety scan and manual reviewers test behavior against annotations. | Valid input/output schemas, clear descriptions, explicit read-only vs write/destructive flags so ChatGPT prompts user confirmation on writes. | **Ready in code.** `mcp-tool-catalog.json` pins 4 profiles (`company_read`: 57 read-only; `company_all_scopes`: 127 tools, 69 read-only, 58 write, 2 destructive: `ludy_deal_update`, `ludy_quote_save`). Every tool has `title` and all 4 annotations. |
| **UserInfo / workspace domain checks** | Not required for standard directory connectors. | Required only if enforcing ChatGPT workspace-domain restrictions (`openid` + `email` scopes and `UserInfo` returning `email_verified: true`). | **Not enabled (`userinfo: false`).** Acceptable for public SME directory listing; document as out of scope for v1 unless workspace restrictions are requested. |
| **Legal & support URLs** | Public documentation URL, Privacy Policy URL, support contact, app icon, listing copy. | Active public Website URL, Support URL, Terms of Service URL, Privacy Policy URL aligned with verified org domain. | **Gap.** `https://ludy.vn/privacy` exists (v1.5) but does not mention MCP/OAuth data sharing. No `/terms` or `/support` page exists on `ludy.vn`. |
| **Reviewer test account & scenarios** | Functional test account with realistic data so reviewers can authorize and test tools end to end. | Dedicated test account + structured test cases (typically 5 happy paths + 3 failure/edge cases, including empty/unauthorized states). | **Gap.** No seeded synthetic Vietnamese SME reviewer org or documented 5+3 test script exists yet. |

---

## 4. Audit of Ludy's three SME finance workflows (#8034)

Issue #8034 asks whether existing MCP tools cover three ready-to-use Vietnamese SME workflows using deterministic calculations, existing permission boundaries, and zero direct payment or message execution.

| Workflow | Existing MCP tools on `dev` | Deterministic & safety posture | Identified gaps |
| --- | --- | --- | --- |
| **1. Weekly financial pulse** | `ludy_finance_overview` (`last_30_days`, `this_month`, cash 111/112, profit before tax, receivables, payables, `outputVatUnsettled` with explicit warning not to report as net VAT owed), `ludy_finance_cash_forecast` (90-day cash low, 30/60/90 checkpoints, `taxMarkers`), `ludy_signals` (cross-app attention items with `checked`/`unchecked` transparency). | 100% read-only (`ludy.read`), whole-org single-entity guard (refuses partial-view or multi-entity totals), decimal string VND amounts, zero names/PII in forecast or overview. | None in tool logic. Needs synthetic demo data covering non-zero cash, prior-period delta, tax markers, and at least one signal item. |
| **2. Overdue receivables** | `ludy_finance_open_balances` (`side: 'receivable'`, `basis: 'due_date'`, aging buckets `notYet`, `d1to30`, `d31to60`, `d61to90`, `over90`, up to 50 parties), `ludy_payment_reminder_draft` (levels 1-3, `vi`/`en`, overdue invoice list + fixed notice text). | 100% read-only (`ludy.read`). `ludy_payment_reminder_draft` sends nothing, stores nothing, and omits email/phone/address/bank accounts; a human sends from Ludy where figures are rebuilt from the books. | None in tool logic. Needs demo fixtures with overdue invoices across aging buckets plus one customer with reminders paused (for edge-case testing). |
| **3. Month-end readiness** | `ludy_finance_month_close` (`month: "YYYY-MM"`, counts for `proposals`, `invoices`, `bank`, `cash`, `advances` 141, `marketplace`, `stock`, `vat`, `depreciation`, `opening_depreciation`, `lock`), `ludy_invoices_list` (newest 50 recorded sales/purchase invoices). | 100% read-only (`ludy.read`). Month-close returns counts only (no amounts, names, or free text); invoices sanitize text to one plain line and exclude salaries, bank accounts, and raw files. | None in tool logic. Needs demo fixtures with an open month containing pending items (e.g., unbooked bank lines, unfiled VAT, unlocked period) and one closed month. |

**Permission, revocation, and funnel measurement assessment:**
- **Denied / revoked access:** Already enforced in DB on every call by `ludy_kernel.mcp_grant_verify` (instant 401 when disconnected in Settings, role downgraded, org stopped, or AI kill switch turned on) and `MCP_GRANT_DAILY_ROWS` (default 2,000 rows/day). Must be explicitly included in the 3 failure/edge-case reviewer test scenarios.
- **Funnel measurement (privacy-preserving, no external trackers):** Every MCP call already writes an immutable audit row (`kernel.mcp.call` with `grantId`, `clientName`, `tool`, `outcome`) and grant approval writes `kernel.mcp.grant.approve`. Measuring authorized connections, first successful finance workflow, and 7-day repeat use only requires an internal operator query/script over existing `audit_event` and `agent_grant` rows (listing visits come from Anthropic/OpenAI publisher analytics).

---

## 5. Exact gaps and ordered engineering follow-up tasks

Ordered by dependency so each slice is small, independently testable, and mergeable to `dev`:

1. **Task 1 (Platform, P1, protected path): Split-origin `OAUTH_SERVER=on` support for Production (`api.ludy.vn` + `app.ludy.vn`).**
   - Update `apps/kernel/src/config.ts` and `apps/kernel/src/mcp-endpoint.ts` / `oauth-server.ts` so `OAUTH_SERVER=on` works when `PUBLIC_URL=https://api.ludy.vn` and `APP_URL=https://app.ludy.vn`, keeping the OAuth consent page and interaction cookie first-party on `PUBLIC_URL` (`api.ludy.vn/oauth/interaction/:uid`).
   - Add root `GET /.well-known/oauth-protected-resource` alias returning the same RFC 9728 JSON as `/.well-known/oauth-protected-resource/mcp`.
   - Pin Claude's exact callback (`https://claude.ai/api/mcp/auth_callback`) and native loopback port-agnostic matching (`http://localhost:<port>/callback`, `http://127.0.0.1:<port>/callback`) in `apps/kernel/test/mcp-oauth.db.test.ts`.
   - Requires Platform PO independent security review (protected paths: `apps/kernel/src/mcp-endpoint.ts`, `oauth-server.ts`, `config.ts`).

2. **Task 2 (Platform, P1, protected path): OpenAI domain verification route (`/.well-known/openai-apps-challenge`).**
   - Add optional env var `OPENAI_APPS_CHALLENGE_TOKEN` in `apps/kernel/src/config.ts` and serve `GET /.well-known/openai-apps-challenge` (`text/plain; charset=utf-8`, `cache-control: public, max-age=300`) from `apps/kernel/src/http.ts` when set (404 when unset).
   - Add unit test covering set/unset behavior and security headers.

3. **Task 3 (Web / Legal, P1): Privacy Policy update + public Terms of Service and Support pages on `ludy.vn`.**
   - Update `apps/web/src/content/privacy-vi.ts` and `privacy-en.ts` (bump `PRIVACY_VERSION` and `PRIVACY_UPDATED` in `site.ts`) with a dedicated section for **Connected AI Apps (MCP / OAuth 2.1)**: what data can be read per scope (`ludy.read` vs optional write scopes), that data leaves Ludy to the user-chosen AI provider (such as Anthropic or OpenAI) under that provider's terms, how to revoke immediately in Settings, daily row limits, and audit logging.
   - Add bilingual `/terms` (`LEGAL_PAGES.terms`) and `/support` (`LEGAL_PAGES.support`, linking to `PRIVACY_CONTACT_EMAIL` in `apps/web/src/content/site.ts`, GitHub issues, and MCP connection guide) on `apps/web` so both directories have active public URLs on `ludy.vn`.
   - Fix stale scope text in `docs/runbooks/mcp-connect-claude-chatgpt.md` (line 50 currently claims only `ludy.read` is offered) and link it as the public MCP connector documentation.

4. **Task 4 (Platform Ops, P1, requires owner Production approval): Production `OAUTH_SERVER=on` enablement runbook.**
   - Generate ES256 `OAUTH_JWKS` and `OAUTH_COOKIE_KEYS` on the Production host (never committed to git), set `OAUTH_SERVER=on`, verify `TRUSTED_PROXY_HOPS=1` behind Caddy, and verify `MCP_ALLOWED_ORIGINS` (if any browser-based client origins are needed).
   - Verify live `https://api.ludy.vn/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `POST https://api.ludy.vn/mcp` returning `401` with `WWW-Authenticate: Bearer resource_metadata="..."`.

5. **Task 5 (Platform / QA, P1): Synthetic Vietnamese SME reviewer demo org + live Claude & ChatGPT verification.**
   - Seed a dedicated synthetic-data demo organization on Production (fictional Vietnamese SME, zero real customer data) with booked cash, prior-period P&L, overdue receivables across aging buckets, one reminder-paused customer, and open month-end checklist items.
   - Create a dedicated reviewer test account (owner role on the demo org only; document sign-in steps without putting credentials in git).
   - Run live end-to-end verification in real Claude (Web/Desktop) and ChatGPT (Developer Mode / Remote MCP) covering 5 happy paths (org identity, weekly financial pulse, overdue receivables + reminder draft, month-end checklist, cross-app signals) and 3 failure/edge cases (revoked grant 401, customer with no overdue invoices / paused reminders, empty or out-of-range period). Update `docs/runbooks/mcp-connect-claude-chatgpt.md` to mark verified steps.

6. **Task 6 (Growth / Platform, P2): Directory listing package and funnel metrics query.**
   - Prepare bilingual/English listing metadata: app name (`Ludy`), short and long descriptions, 512x512 icon (reuse `icon-maskable-512.png`), screenshots of the 3 SME finance workflows, and OpenAI `mcp.json` package manifest if required by the portal.
   - Add a lightweight internal read-only SQL/script report over `agent_grant` and `audit_event` (`kernel.mcp.call`) to track weekly authorized connections, first successful finance workflow, and 7-day repeat use.

---

## 6. Separation of responsibilities: Agent vs Owner (JOY)

Per Ludy's Agent Self-Execution rule and Production approval gates, agents execute every technical task and only escalate human-only actions or explicit approvals to the owner.

| Step | Owner / Actor | Action |
| --- | --- | --- |
| Split-origin `OAUTH_SERVER=on` code fix + root RFC 9728 alias + tests | **Agent (Platform worker)** | Implement, open PR to `dev`, pass CI and independent security review, merge. |
| `/.well-known/openai-apps-challenge` route + tests | **Agent (Platform worker)** | Implement, open PR to `dev`, pass CI and security review, merge. |
| Privacy Policy MCP disclosure + `/terms` & `/support` pages on `ludy.vn` | **Agent (Web worker) + Owner legal sign-off** | Agent drafts and deploys PR; owner approves final legal wording (`DOS LTD` terms/privacy text). |
| Production `OAUTH_SERVER=on` & `OPENAI_APPS_CHALLENGE_TOKEN` env rollout | **Owner approves runbook; Agent (PO) executes** | PO prepares runbook; owner gives one-time approval in chat; PO runs exact steps and verifies live HTTPS probes. |
| Seed synthetic demo org + run live Claude/ChatGPT E2E tests | **Agent (Platform worker / browser subagent)** | Agent seeds synthetic org and verifies live OAuth + 5+3 workflows (owner only performs one-time login/2FA if browser session is not signed in). |
| Anthropic publisher portal (`claude.ai/directory/manage`) & OpenAI Organization identity verification (`api.apps.write`) | **Owner (JOY) one-time sign-in / legal attestation** | Human-only identity verification, publisher terms attestation, and final "Submit for review" confirmation; agent can pre-fill all metadata, test cases, and URLs. |

---

## 7. Risks and open decisions for the owner

1. **Public MCP host URL (`https://api.ludy.vn/mcp` vs `https://app.ludy.vn/mcp`):** Recommended default is `https://api.ludy.vn/mcp` because the kernel already runs on `api.ludy.vn` behind Caddy with first-party cookies and zero Vercel proxy latency/timeout risk.
2. **Initial directory scope (`ludy.read` only vs write scopes):** Recommended default is `ludy.read` only for the first directory submission. This guarantees every exposed tool is `readOnlyHint: true`, `destructiveHint: false`, accelerates both Anthropic and OpenAI security reviews, and fully covers all three Vietnamese SME finance workflows in #8034.
3. **Tool count in `company_read` (57 tools):** Automated scans and real-client testing in Task 5 will confirm whether Claude and ChatGPT handle 57 read-only tools cleanly or whether we should offer a curated finance/core subset for directory connectors.
4. **Submission authorization:** Per #8034, this document authorizes **no external submission or outreach**. After Tasks 1-5 are complete and verified on Production, the Platform PO will present the verified test report to the owner for explicit go/no-go approval before submitting to either directory.
