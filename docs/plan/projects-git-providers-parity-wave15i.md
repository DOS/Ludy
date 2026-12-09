# Wave 15I: GitLab & Bitbucket Review, CI/Pipeline, Vy AI & E2E Parity for Projects

Status: Active implementation (Epic #7801)
Line: `Projects & Notes` (`line:projects`)
Milestone: `M3 Paid pilot` (`priority:P1`)
References: [Wave 15B Plan](./projects-git-providers-wave15b.md), [ADR-0060](../adr/0060-projects-github-issue-pr-sync.md), [ADR-0065](../adr/0065-projects-software-delivery-pro.md), [Product Scope](../product/scope.md)

## 1. OPC & SME AI-First Fit (Product Gate)

- **Fit:** Vietnam software SMEs and digital agencies using GitLab.com or Bitbucket Cloud check merge request approvals and CI pipeline pass/fail signals daily before releasing work. Closing parity with GitHub eliminates tab switching between Ludy Projects and external Git hosts.
- **Smallest slice:** Reuses the existing Wave 15B `github_project_binding`, `github_project_repo`, `github_task_link`, and public webhook routes (`POST /api/projects/gitlab/webhook/:hookKey` and `POST /api/projects/bitbucket/webhook/:hookKey`) with zero new SQL tables, zero `ludy_kernel.*` or `shared-core` edits, and zero extra setup for existing GitLab/Bitbucket connections. Non-developer SMEs keep `github_enabled = false` with zero UI clutter.
- **AI coworker role (Vy):** Extends the metered, read-only Vy helpers (`projects.github_pr_summary` and `projects.github_issue_match`, `tools: []`, `<<< >>>` prompt fencing) to summarize linked GitHub PR (`#n`), GitLab MR (`!n`), and Bitbucket PR (`#n`) review approvals and CI pipeline status, with 100% deterministic AI-off fallback and human approval for all state or message actions.

## 2. Security Boundaries & Architecture

Wave 15I maintains all ADR-0060, ADR-0065, and Wave 15B security invariants:

1. **Zero new SQL tables and zero `ludy_kernel.*` edits:**
   - Only one `ludy_projects`-scoped forward migration (`supabase/migrations/20270514100000_ludy_projects_git_review_ci_parity.sql`) widens `github_task_link_ci_details_url_check` and extends `ludy_projects.github_webhook_hook_put(...)` event allowlists.
   - All existing RLS policies (`ludy_kernel.apply_tenant_rls` + `RESTRICTIVE project_visibility`), `ludy_kernel.org_purge`, and PDPL erasure paths remain untouched.
2. **Fixed-host egress & zero `ludy_app` credential access:**
   - Outbound GitLab (`https://gitlab.com/api/v4/*`) and Bitbucket (`https://api.bitbucket.org/2.0/*`) requests remain strictly fixed-host through `@ludy/kernel-runtime`'s `guardedRequest` (`maxRedirects: 0`, private-IP DNS pinning).
   - `ludy_app` never opens sealed webhook secrets or access tokens; `ludy_worker` verifies `X-Gitlab-Token` (constant-time SHA-256 `timingSafeEqual`) and Bitbucket `X-Hub-Signature` (`sha256=<hex>`, constant-time HMAC-SHA256) with 10-refusal/hour automatic hook stop.
3. **Provider-aligned `ci_details_url` defense in depth:**
   - Contract validation (`isValidGitDetailsUrl`), parser sanitization (`sanitizeGitDetailsUrl` / `canonicalGitlabPipelineUrl`), module write guards, and the PostgreSQL `github_task_link_ci_details_url_check` constraint all enforce HTTPS, length `<= 2048`, no whitespace, no embedded credentials, and exact host alignment (`github.com` for `github`, `gitlab.com` for `gitlab`, `bitbucket.org` for `bitbucket`).
   - External third-party CI URLs (for example Jenkins or CircleCI links in Bitbucket commit statuses) and spoofed off-host URLs are stripped to `null` at parse time so CI state still updates safely without storing untrusted links.
   - All inbound metadata remains marked `tainted = true`, and stale out-of-order review or CI webhooks are rejected via `last_remote_event_at` and `last_check_at`.

## 3. Delivery Slices

| Slice | Issue | Scope | Migrations / Protected Paths |
| --- | --- | --- | --- |
| **Epic** | `#7801` | Wave 15I parent tracking issue | Umbrella |
| **Slice 1** | `#7802` | GitLab `Pipeline Hook` & MR approval/unapproval + Bitbucket PR review (`approved`, `unapproved`, `changes_request_created`, `changes_request_removed`) & `repo:commit_status_*` webhook parity, provider-aligned `ci_details_url` check & contract, branch/SHA matching in `apply_inbound_event`, provider-neutral worker logs, unit + PG17 DB tests, and this plan doc | 1 `ludy_projects`-only migration (`supabase/migrations/20270514100000_ludy_projects_git_review_ci_parity.sql`), 0 `shared-core` edits |
| **Slice 2** | `#7803` | Provider-aware Vy AI coworker (GitHub `#n` / GitLab `!n` / Bitbucket `#n` review & CI readiness summaries + issue matching, deterministic AI-off fallback, prompt-injection tests) and provider-neutral Automation Studio / UI labels | 0 migrations, 0 protected paths |
| **Slice 3** | `#7804` | Dedicated GitLab & Bitbucket Playwright E2E + Axe WCAG 2.2 AA suite covering settings, webhook-driven badges, Vy summary, and `pr_merged` automation | 0 migrations, 0 protected paths |
