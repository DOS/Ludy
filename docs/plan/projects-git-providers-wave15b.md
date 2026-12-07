# Wave 15B: GitLab & Bitbucket Integration for Projects

Status: Approved by owner (2026-12-07)
Line: `Projects & Notes` (`line:projects`)
Milestone: `M3 Paid pilot` (`priority:P1`)
References: [ADR-0060](../adr/0060-projects-github-issue-pr-sync.md), [Product Scope](../product/scope.md)

## 1. OPC & SME Fit (Product Gate)

- **Fit:** Vietnam SME software teams and agencies frequently host repositories on GitLab.com or Bitbucket Cloud in addition to GitHub. Connecting merge requests, pull requests, branches, and commits directly to Ludy project tasks removes manual status chasing across tools, a task teams perform daily.
- **Smallest slice:** One owner or admin connects a project to GitLab.com (Personal/Project Access Token) or Bitbucket Cloud (Repository/Workspace Access Token or App Password) in a single dialog, copies one auto-generated webhook URL, and immediately gets sensible defaults (`auto_sync_inbound`, `auto_link_mentions`, `auto_link_branch`, `inbound_in_progress_on_pr`, `inbound_done_on_merge`). Core project workflows continue working cleanly with Git sync off.
- **AI coworker role (Vy):** Extends the existing metered, read-only Vy helpers (`projects.github_pr_summary` and `projects.github_issue_match` in `packages/agent/src/project-github.ts`, `tools: []`, `<<< >>>` prompt fencing, deterministic fallbacks) to summarize linked GitLab MRs/issues and Bitbucket PRs/issues and rank candidate issues for human-confirmed linking. Vy never writes to external Git hosts or auto-links without human confirmation.

## 2. Architecture: Zero New SQL Tables

Wave 15B extends the battle-tested `ADR-0060` GitHub sync pipeline in place with zero new database tables, preserving existing RLS policies (`ludy_kernel.apply_tenant_rls` + `RESTRICTIVE project_visibility`), `ludy_kernel.org_purge`, PDPL erasure, and `rls-matrix` invariants:

1. **Provider columns & constraints (`supabase/migrations/<ts>_ludy_projects_git_providers.sql`):**
   - Add `provider text NOT NULL DEFAULT 'github' CHECK (provider IN ('github', 'gitlab', 'bitbucket'))` on `ludy_projects.github_project_binding`, `ludy_projects.github_project_repo`, and `ludy_projects.github_task_link`.
   - Extend `ludy_projects.github_project_binding_guard()` to allow `ludy_kernel.channel_connection.provider IN ('github_app', 'github_pat', 'gitlab_pat', 'bitbucket_token')` and enforce provider alignment between binding and connection.
   - On `ludy_projects.github_project_repo`: add `external_repo_id text` (backfilled from `github_repo_id::text`), allow nullable `github_repo_id` when `provider <> 'github'` with a strict CHECK constraint, add `UNIQUE (org_id, project_id, provider, external_repo_id)`, and widen `repo_full_name` to support GitLab nested subgroups (`^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100}){1,10}$`, max length 255).
   - On `ludy_projects.github_task_link`: widen `external_url` CHECK to provider-strict canonical HTTPS patterns (`github.com/.../(issues|pull)/<n>`, `gitlab.com/.../-/(issues|merge_requests)/<n>`, `bitbucket.org/.../(issues|pull-requests)/<n>`), widen `author_login` CHECK to `^[A-Za-z0-9_.-]{1,100}(?:\[bot\])?$`, and add optional `latest_commit_sha text` (`^[0-9a-f]{7,40}$`) and `latest_commit_message text` (`<= 200` chars).
2. **Channel & credential isolation:**
   - Seal GitLab (`{ accessToken, webhookSecret }`) and Bitbucket (`{ accessToken, workspace, webhookSecret }`) credentials in `ludy_kernel.credential` via `CredentialBroker` under `channel_connection` providers `'gitlab_pat'` and `'bitbucket_token'`.
   - Exclude `gitlab_%` and `bitbucket_%` alongside `github_%` in `packages/kernel/src/channels.ts` (`channelList`) so project Git credentials never surface in Social or Inbox.
3. **Security & egress model:**
   - Fixed-host egress only through `@ludy/kernel-runtime`'s `guardedRequest` (`maxRedirects: 0`, 10s timeout, 512 KiB response cap, private-IP DNS pinning):
     - GitLab Cloud: `https://gitlab.com/api/v4/*`
     - Bitbucket Cloud: `https://api.bitbucket.org/2.0/*`
   - No arbitrary self-hosted Git URLs in v1 to eliminate SSRF surface.
   - Dedicated public webhook endpoints `POST /api/projects/gitlab/webhook/:hookKey` and `POST /api/projects/bitbucket/webhook/:hookKey` reuse the existing `github_webhook_hook_find` -> `entitledTo('projects')` -> `appOn('projects')` -> opaque `404` -> per-IP/per-hook rate limit -> 256 KiB cap -> `github_webhook_hook_put` intake path.
   - `ludy_app` never reads sealed secrets; `ludy_worker` verifies `X-Gitlab-Token` (constant-time `timingSafeEqual`) and Bitbucket `X-Hub-Signature` (`sha256=<hex>`, constant-time HMAC-SHA256) with 10 refusals/hour automatic hook stop.

## 3. Delivery Slices

### Step 0: Invariant Pre-Registration (`test/invariant/`)
- Pre-register `/api/projects/gitlab/webhook/:hookKey` and `/api/projects/bitbucket/webhook/:hookKey` as `PENDING` in `apps/kernel/test/invariant/route-coverage.test.ts` and `'pending'` in `apps/kernel/test/invariant/app-gate-routes.test.ts`.
- Pre-register `'channels.gitlab': ['provider:gitlab']` and `'channels.bitbucket': ['provider:bitbucket']` in `apps/kernel/test/invariant/job-egress.ts` (`DEPS_REACH`).
- Update `docs/security/invariant-suite.md` as needed.

### Slice 1: Backend, Schema Extension, Webhooks, Worker & Contracts
- Forward migration extending `github_project_binding`, `github_project_repo`, and `github_task_link` (zero new tables).
- GitLab & Bitbucket API clients, sanitizers, constant-time webhook verifiers, and payload parsers (`Merge Request Hook` / `Issue Hook` / `Push Hook`; `pullrequest:*` / `issue:*` / `repo:push`) in `packages/github/src/gitlab.ts` and `packages/github/src/bitbucket.ts`.
- Fixed-host transports in `apps/kernel/src/github-transport.ts`, webhook routes in `apps/kernel/src/http.ts` (promoted from `PENDING` to `PUBLIC` with `sql` gate), worker processing in `apps/kernel/src/projects-github-worker.ts` + `jobs-schema.ts` + `worker.ts`, channel list isolation in `packages/kernel/src/channels.ts`, RPC/contract extensions (`connectGitlab`, `connectBitbucket`, provider-aware repo list/bind, link add/hydrate, outbound issue close/reopen, Vy summary/match).
- Unit and DB integration tests covering webhook signature/token verification, refusal auto-stop, subgroup repos, MR/PR auto-transitions, commit SHA recording, and cross-org RLS isolation.

### Slice 2: Unified Git Settings UI, Task Links, Commit Badges & Vy Support
- Upgrade `apps/app/src/components/project-github-settings.tsx` into a unified Git integration dialog with provider tabs (`GitHub`, `GitLab`, `Bitbucket`), provider-specific setup instructions, one-time webhook URL banner + rotate, subgroup repo picker, transition settings, and sync log.
- Upgrade `apps/app/src/components/project-task-github-links.tsx` and `apps/app/src/components/project-board.tsx` to render provider badges (`GitHub`, `GitLab MR !12`, `Bitbucket PR #12`), branch + latest commit SHA badges, manual URL paste for all three providers, and provider-aware Vy summary/match panels.
- Complete Vietnamese (`vi.ts`) and English (`en.ts`) translations, keyboard/ARIA accessibility, 44 px mobile touch targets, and component tests.
