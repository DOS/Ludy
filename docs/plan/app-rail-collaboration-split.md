<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Navigation & App Architecture v3: Lark/DingTalk B1 Collaboration Split (#13691)

- **Date:** 2026-12-29
- **Issue:** https://github.com/DOS/Ludy/issues/13691 (`priority:P1`, `line:frontend`, `web`)
- **Owner:** Platform & Frontend PO
- **Status:** Slice 0 spec & audit ready for review (post-Batch 107; targets `dev`)
- **Related Docs:** [navigation-shell-v2.md](./navigation-shell-v2.md), [unified-calendar.md](./unified-calendar.md), [ludy-mail.md](./ludy-mail.md), [vy-workspace-v2.md](./vy-workspace-v2.md), [0053-per-org-app-enablement.md](../adr/0053-per-org-app-enablement.md), [0071-ludy-mail-sync-and-hosted-mailbox-boundary.md](../adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md), [scope.md](../product/scope.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md)

---

## 1. Executive Summary & Owner Decision (2026-12-29)

Following the Navigation & Shell v2 rollout (`#13295`, `#13388`, `#13395`, `#13449`), the owner approved **Model B1 (Lark / DingTalk / WeCom pattern)** via owner popup on **2026-12-29** (`#13691`):

1. **Split `teamwork` into standalone daily Collaboration apps on the default left rail (`AppRail`):**
   - `Vy` (`/$slug/vy`, top-level AI workspace & only cross-app conversational Q&A/task-dispatch assistant, always pinned first; inside **Ludy Chat**, users may also directly `@mention` `@Vy`, `@Ly`, `@Uy`, or `@Dy` per `AGENTS.md` line 11)
   - `Chat` (`messenger`, internal chat & channels)
   - `Mail` (`mail`, standalone 3-column business email, zero nested Teamwork sidebar)
   - `Calendar` (`calendar`, standalone unified calendar with its own `CalendarSidebar`)
   - `Meetings` (`meetings`, standalone Meetings Hub: Start / Join / Schedule / AI Minutes)
   - `Work` (`work`, unified My Work / Tasks + Projects in one clean app, Lark Tasks / ClickUp style)
   - `Notes` (`notes`, standalone Docs/Notes app with notebook tree as its own sidebar)
   - Divider -> `Apps & AI` (`ai`, `/$slug/apps` Hub)
2. **Keep Business Domain Suites intact inside `Apps & AI` Hub:**
   - `Finance` (`finance`), `CRM` (`crm`), `Marketing` (`marketing`), `HRM` (`hr`), `eSign` (`sign`), and `Analytics` (`analytics`) remain flat 1-level multi-screen apps (4 to 6 items each) with horizontal in-page tabs and bottom-pinned app settings. They are NOT split into micro-apps.
   - Opening an unpinned suite shows it transiently on `AppRail` (`TransientAppRailItem`, already shipped in `#13295`), and users pin/unpin any suite in 1 click.
   - Fresh orgs/users receive smart role and org-kind default pins (for example, `solo` orgs auto-pin `Finance`), while existing users' custom rail order and pins migrate non-destructively.
3. **Preserve universal optional sub-app pinning (owner confirmed 2026-12-29):**
   - Every sub-item inside any Business Domain Suite (`Finance`, `CRM`, `Marketing`, `HRM`, `eSign`, e.g., `social/inbox`, `deals`, `social`, `ads`, `email`, `inbox`, `sales-invoices`, `hr/payroll`, `sign/envelopes`) remains optionally pinnable directly onto `AppRail` via the existing Postgres-synced `app-rail-pins` mechanism (`#12161` / `#12196`, `VALID_PINNABLE_NAV_PATHS`, no artificial client item cap).
4. **Legacy pin deduplication:**
   - Existing user sub-app pins pointing to the five promoted standalone roots (`/$slug/mail`, `/$slug/calendar`, `/$slug/meetings`, `/$slug/tasks`, `/$slug/notes`) are deduplicated automatically so users never see duplicate icons on `AppRail`.
5. **Hard invariants & compatibility:**
   - Zero breaking route URL changes (`/$slug/tasks`, `/$slug/my-work`, `/$slug/calendar`, `/$slug/projects`, `/$slug/projects/$id`, `/$slug/notes`, `/$slug/meetings`, `/$slug/mail`, etc. all stay valid).
   - Zero double-sidebar collisions (`Mail`, `Calendar`, `Meetings`, `Work`, and `Notes` each own at most one secondary sidebar).
   - Preserve `MODULE_IDS`, `LUDY_MODULES`, ADR-0053 per-org module toggles, `ORG_KIND_APPS_OFF`, `VN_ONLY_SHELL_ROUTES`, role visibility (`visibleApps`), `CLS = 0`, WCAG 2.2 AA (`>= 44px` mobile touch targets), and bilingual `vi`/`en` parity.

---

## 2. Exact Codebase Audit

Audited at base commit `70cbbe52dc` (`origin/dev`, post-Batch 107). Hit counts come from `git grep` across the worktree (excluding lockfiles).

### 2.1 Contracts & Kernel (`packages/`, `apps/kernel/`, `supabase/`)

| Path | Hits / Symbols | Classification | Slice Impact |
| :--- | :--- | :--- | :--- |
| [packages/kernel-contract/src/apps.ts](../../packages/kernel-contract/src/apps.ts) | `teamwork` (5), `APP_IDS` (1), `MODULE_CATALOG` (5), `ORG_KIND_APPS_OFF` (1) | **Breaking contract (update in lockstep)** | Slice 1: split `'teamwork'` in `APP_IDS` into `'mail'`, `'calendar'`, `'meetings'`, `'work'`, `'notes'`; remap `MODULE_CATALOG` entries (`notes -> 'notes'`, `projects -> 'work'`, `meetings -> 'meetings'`, `mail -> 'mail'`). Preserve `MODULE_IDS`, `SWITCHABLE_MODULE_IDS`, and `ORG_KIND_APPS_OFF` verbatim. |
| [packages/kernel-contract/src/screens.ts](../../packages/kernel-contract/src/screens.ts) | `teamwork` (8) | **Breaking contract (update in lockstep)** | Slice 1: remap `KERNEL_SCREENS` (`tasks`, `tasks/$id` -> `'work'`; `calendar` -> `'calendar'`), `NOTES_SCREENS` (`notes` -> `'notes'`; `my-work` -> `'work'`), `PROJECTS_SCREENS` (`projects` -> `'work'`), `MEETINGS_SCREENS` (`meetings` -> `'meetings'`), `MAIL_SCREENS` (`mail` -> `'mail'`). Keep every route path unchanged. |
| [packages/kernel-contract/src/member-nav-prefs.ts](../../packages/kernel-contract/src/member-nav-prefs.ts) | `MAX_MEMBER_NAV_PINNED_PATHS` (1, value `50`) | **Preserve unchanged** | None. Validation regex `/^\/\$slug\/[a-z0-9/_-]+$/` already permits all suite sub-app paths and legacy paths. |
| [packages/kernel-contract/src/home-layout.ts](../../packages/kernel-contract/src/home-layout.ts) | `teamwork_my_work` (1) | **Keep unchanged (persisted DB ID)** | None. Stored in `member_home_layout` (`supabase/migrations/20270326130000_ludy_kernel_member_home_layout.sql`); renaming would require a DB migration for zero UX benefit. |
| [packages/kernel-contract/src/vy-routines.ts](../../packages/kernel-contract/src/vy-routines.ts) | `weekly_teamwork_blockers` (2) | **Keep unchanged (persisted DB enum)** | None. Stored in `supabase/migrations/20270612160000_ludy_kernel_vy_routines.sql`. |
| [packages/kernel-contract/src/mail.ts](../../packages/kernel-contract/src/mail.ts) | `teamwork_task` (1) | **Keep unchanged (DB/link enum)** | None. Cross-app mail link target kind. |
| [packages/kernel-contract/src/hr-stage7f.ts](../../packages/kernel-contract/src/hr-stage7f.ts) | `teamwork` (1, English prose label) | **Unrelated prose** | None. Competency label `"Communication & teamwork"`. |
| [packages/kernel-contract/test/apps.test.ts](../../packages/kernel-contract/test/apps.test.ts) | `teamwork` (1), `APP_IDS` (2), `MODULE_CATALOG` (4) | **Unit test update** | Slice 1: update `modulesOfApp(...)` expectations for `'mail'`, `'calendar'`, `'meetings'`, `'work'`, `'notes'` (note `'calendar'` has `[]`, backed by `kernel` just like `'ai'`). |
| [packages/kernel-contract/test/home-layout.test.ts](../../packages/kernel-contract/test/home-layout.test.ts) | `teamwork_my_work` (11) | **Keep unchanged** | None. |
| [packages/kernel/src/home-layout.ts](../../packages/kernel/src/home-layout.ts) | `teamwork_my_work` (1) | **Keep unchanged** | None. |
| [packages/kernel/test/home-layout.test.ts](../../packages/kernel/test/home-layout.test.ts) | `teamwork_my_work` (13) | **Keep unchanged** | None. |
| [packages/db/src/schema.ts](../../packages/db/src/schema.ts) | `teamwork` (1, comment/column ref) | **Keep unchanged** | None. Zero DB migrations required for #13691. |
| [apps/kernel/src/rpc.ts](../../apps/kernel/src/rpc.ts) | `teamworkMobileDailyBrief*` (7) | **Unrelated domain symbol** | None. Mobile field-ops daily brief AI handler. |
| [apps/kernel/src/teamwork-mobile-brief-ai.ts](../../apps/kernel/src/teamwork-mobile-brief-ai.ts) | `teamwork` (5) | **Unrelated domain symbol** | None. |
| [apps/kernel/src/conversations-ai.ts](../../apps/kernel/src/conversations-ai.ts) | `teamwork` (1) | **Unrelated domain symbol** | None. |
| [apps/kernel/src/kernel.ts](../../apps/kernel/src/kernel.ts) | `teamwork` (1) | **Unrelated / verify unchanged** | None. |
| [apps/kernel/test/analytics-core.db.test.ts](../../apps/kernel/test/analytics-core.db.test.ts) | `MODULE_CATALOG` (2), `ORG_KIND_APPS_OFF` (3) | **Unaffected (checks `analytics` only)** | None. Verify `ORG_KIND_APPS_OFF` stays unchanged. |
| [apps/kernel/test/org-create-kind.db.test.ts](../../apps/kernel/test/org-create-kind.db.test.ts) | `ORG_KIND_APPS_OFF` (6) | **Unaffected (module-level)** | None. `solo` still keeps `notes`, `projects`, `meetings`, `mail`, `finance`, `messenger` ON. |
| `apps/kernel/test/*` (`home-layout`, `vy-routines`, `projects-wave31a`, `hr-stage22`, `invariant/*`) | `teamwork_my_work`, `teamworkMobileDailyBrief`, etc. | **Keep unchanged** | None. |
| `packages/agent/**` | `teamwork-mobile-brief.ts`, `mail-triage.ts`, `inbox.ts`, `vy-routine.ts`, tests | **Keep unchanged** | None. |

### 2.2 Shell & Frontend App (`apps/app/src/`)

| Path | Hits / Symbols | Classification | Slice Impact |
| :--- | :--- | :--- | :--- |
| [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) | `teamwork` (1), `APP_IDS` (2), `APP_ORDER` (2), `ITEM_ORDER` (3), `appOfPath` (1), `visibleApps` (1), `VN_ONLY_SHELL_ROUTES` (1) | **Core shell contract** | Slice 1: update `ITEM_ORDER` (`work: ['tasks', 'projects']`), remove `teamwork` key, verify `APP_ORDER === APP_IDS`, verify `appOfPath()` resolves `tasks`, `tasks/$id`, `my-work`, `projects`, `projects/$id` -> `'work'`; `calendar` -> `'calendar'`; `meetings/*` -> `'meetings'`; `notes` -> `'notes'`; `mail` -> `'mail'`. Preserve `TAB_GROUPS` (`tasks` + `my-work`). |
| [apps/app/src/lib/menu-icons.ts](../../apps/app/src/lib/menu-icons.ts) | `teamwork` (1), `APP_ICON` | **Core icon map (uniqueness enforced)** | Slice 1: replace `teamwork` with distinct icons for `mail`, `calendar`, `meetings`, `work`, `notes` (verified by `apps/app/test/shell-menu-icons.test.ts` so zero two apps share an SVG picture). |
| [apps/app/src/lib/sidebar-rail.ts](../../apps/app/src/lib/sidebar-rail.ts) | `hasSecondaryNav`, `isMailPath`, `isSocialInboxPath`, `DESKTOP_SUB_SIDEBAR_WIDTH_CLASS` | **Core double-sidebar guard** | Slice 1: return `false` in `hasSecondaryNav` for `'mail'`, `'calendar'`, `'meetings'`, and `'notes'` (plus existing `'messenger'`, `'analytics'`, and `vy`), because each owns its own single-layer sidebar or workspace canvas. Keep `hasSecondaryNav` returning `true` for `'work'` (Tasks/My Work + Projects). |
| [apps/app/src/lib/app-rail-prefs.ts](../../apps/app/src/lib/app-rail-prefs.ts) | `APP_RAIL_ORDER_STORAGE_PREFIX`, `APP_RAIL_HIDDEN_STORAGE_PREFIX`, `VALID_APP_IDS` (23 refs) | **Core migration & presets** | **Slice 1:** add non-destructive v2 migration (`teamwork` -> 5 collaboration IDs in `order` and conditional `hidden`), migration marker key, and clear migration markers in `resetAppRail*` / `clearShellChromeCache` so `normalizeAppOrder()` never drops `'teamwork'` between Slice 1 and Slice 2. **Slice 2:** add `DEFAULT_COLLABORATION_APP_IDS` and smart role/org-kind default preset helper (`computeDefaultHiddenSuites`) for fresh orgs/users. |
| [apps/app/src/lib/app-rail-pins.ts](../../apps/app/src/lib/app-rail-pins.ts) | `VALID_PINNABLE_NAV_PATHS` (3), `createAppRailPinSyncController` | **Core pin dedup + sync** | Slice 2: preserve universal suite sub-app pinning unchanged. Add `PROMOTED_STANDALONE_APP_BY_PIN_PATH` unconditional display suppression (so legacy promoted pins never appear in `Đã ghim`, even after a user unpins the standalone app) and outgoing cleanup rules on explicit pin or app-unpin actions (Section 5). |
| [apps/app/src/lib/shell-cache.ts](../../apps/app/src/lib/shell-cache.ts) | `SHELL_ROUTE_KINDS` (`teamwork`: 2) | **Minor cache classification** | Slice 1: keep `'teamwork'` in `SHELL_ROUTE_KINDS` or accept standalone kinds for backward compatibility with stored `ludy-shell-chrome-v1`; call v2 rail migration marker reset inside `clearShellChromeCache()`. |
| [apps/app/src/lib/vy-floating-dock.ts](../../apps/app/src/lib/vy-floating-dock.ts) | `teamwork` (5) | **Suggestion mapping** | Slice 1: replace `case 'teamwork':` with `case 'work':`, `case 'notes':`, `case 'meetings':`, `case 'calendar':`, `case 'mail':` so Vy contextual dock prompts match each standalone app. |
| [apps/app/src/lib/notifications.ts](../../apps/app/src/lib/notifications.ts) | `NOTIFICATION_APP_FILTERS` (`teamwork`: 3) | **Filter tab compatibility** | Slice 1 decision: keep `'teamwork'` as a grouped filter bucket in `notifications.ts` for now (grouping `notes.*`, `projects.*`, `meetings.*`, `messenger.*`, `mail.*`, `kernel.task_*`) so notification URL `?app=teamwork` bookmarks and `shell-home-regression.spec.ts` do not break. Splitting notification filters is optional P3 follow-up. |
| [apps/app/src/lib/home-layout.ts](../../apps/app/src/lib/home-layout.ts) | `teamwork_my_work` (4) | **Keep unchanged** | None. |
| [apps/app/src/components/app-rail.tsx](../../apps/app/src/components/app-rail.tsx) | `APP_ICON`, `workspaceApps`, `appsHubTo`, `TransientAppRailItem` | **Core rail layout** | Slice 2: render Model B1 grouping: `Vy` -> daily collaboration apps (`messenger`, `mail`, `calendar`, `meetings`, `work`, `notes`) + pinned suite sub-apps (`Đã ghim`) + pinned/transient Business Suites (`finance`, `crm`, `marketing`, `hr`, `sign`, `analytics`) -> visual divider -> `Apps & AI` (`ai`). Enforce `CLS = 0` and WCAG `>= 44px` mobile drawer targets. |
| [apps/app/src/components/app-nav.tsx](../../apps/app/src/components/app-nav.tsx) | `teamwork` (19) | **Core secondary sidebar split** | Slice 1: split `current?.id === 'teamwork'` branches into `current?.id === 'work'` (Tasks/My Work + Projects trees + `ProjectNavCustomizeDialog` footer). Remove `notes` tree and `teamwork` meeting-settings link from `ShellNav` (owned by `Notes` and `Meetings` respectively). Keep `NavItemPinMenu` active on every Business Domain Suite item. |
| [apps/app/src/components/workplace-launcher.tsx](../../apps/app/src/components/workplace-launcher.tsx) | `teamwork` (5), `WORKPLACE_CATEGORIES` | **Launcher catalog update** | Slice 1/2: update `WORKPLACE_CATEGORIES`, `WORKPLACE_APP_CATEGORY`, and `WORKPLACE_SEARCH_KEYWORDS` for standalone `mail`, `calendar`, `meetings`, `work`, `notes`; remove duplicate `calendarQuickPin` and `mailQuickPin` chips (now top-level apps pinned via normal app pin/unpin). |
| `apps/app/src/components/org-apps.tsx` (removed in #13923; superseded by the Manage drawer in [apps/app/src/routes/apps.tsx](../../apps/app/src/routes/apps.tsx) since #14097) | `APP_IDS` (2), `modulesOfApp` | **Settings Org Apps grouping** | Slice 1: because `notes`, `projects`, `meetings`, `mail` each map to their own `AppId`, `OrgAppsCard` automatically renders them as clean single-module switches (zero stale `'teamwork'` group heading). Verify E2E selector in `e2e/tests/org-apps.spec.ts`. |
| [apps/app/src/routes/apps.tsx](../../apps/app/src/routes/apps.tsx) | `teamwork` (2), `APP_IDS` / `resolveAppSetupTarget` | **Apps & AI Hub page** | Slice 1/2: replace `case 'teamwork':` in `resolveAppSetupTarget` with `meetings` (`/settings/security#meeting-platforms`), `mail` (`/mail` settings or `/settings/apps`), `work` (`/settings/apps`), `calendar` (`/settings/sales#booking-settings`), `notes` (`/settings/apps`). Remove `hasCalendarShortcut` duplicate chip. Emphasize Business Suites section + 1-click Pin/Unpin. |
| [apps/app/src/routes/org-layout.tsx](../../apps/app/src/routes/org-layout.tsx) | `teamwork` (4, query gates), `APP_IDS`, `createAppRailPinSyncController` | **Query gating & pin context** | Slice 1: update sidebar query `enabled:` predicates: `sidebarProjectsQuery` + `sidebarCommsInboxQuery` + `sidebarTodoListsQuery` -> `screenApp === 'work' || menuOpen`; `sidebarNotesQuery` -> `screenApp === 'notes' || menuOpen` (or drop redundant ShellNav query if `NotesPage` fetches notebooks directly). Slice 2: pass org-kind + role preset inputs to `AppRail`, and trigger idempotent legacy pin cleanup when a user unpins a promoted standalone app from `AppRail` / `Apps & AI` Hub. |
| [apps/app/src/routes/overview.tsx](../../apps/app/src/routes/overview.tsx) | `teamwork` (5: icon, status skip, `teamwork_my_work`) | **Overview card map** | Slice 1: update `OTHER_CARD_ICON` and `statuses()` skip list from `'teamwork'` to `'mail'`, `'calendar'`, `'meetings'`, `'work'`, `'notes'`. Keep `teamwork_my_work` block ID unchanged. |
| [apps/app/src/routes/my-work.tsx](../../apps/app/src/routes/my-work.tsx) | `TeamworkMobileQuickBar` import (1) | **Keep unchanged** | None. Component filename stays intact to avoid noisy churn. |
| [apps/app/src/routes/mail.tsx](../../apps/app/src/routes/mail.tsx), [calendar.tsx](../../apps/app/src/routes/calendar.tsx), [meetings.tsx](../../apps/app/src/routes/meetings.tsx), [notes.tsx](../../apps/app/src/routes/notes.tsx) | Existing standalone routes | **Remove duplicate quick-pin headers (Slice 2)** | Slice 1: `hasSecondaryNav === false` eliminates double sidebars. Slice 2: remove redundant sub-app `Ghim lên thanh trái` header buttons on `calendar.tsx` and `mail.tsx` (now top-level rail apps). |
| [apps/app/src/components/home-blocks.tsx](../../apps/app/src/components/home-blocks.tsx) | `teamwork_my_work` (7) | **Keep unchanged** | None. |
| [apps/app/src/components/notes/my-onboarding-sop-card.tsx](../../apps/app/src/components/notes/my-onboarding-sop-card.tsx) | `overview.blocks.teamwork_my_work` i18n key (1) | **Keep unchanged** | None. |
| [apps/app/src/components/projects/teamwork-mobile-quick-bar.tsx](../../apps/app/src/components/projects/teamwork-mobile-quick-bar.tsx) | `teamwork-mobile-quick-bar*` test IDs (9) | **Keep unchanged** | None. |
| [apps/app/src/components/vy/vy-routines-panel.tsx](../../apps/app/src/components/vy/vy-routines-panel.tsx) | `weekly_teamwork_blockers` (5) | **Keep unchanged** | None. |
| [apps/app/src/i18n/messages/vi.ts](../../apps/app/src/i18n/messages/vi.ts) & [en.ts](../../apps/app/src/i18n/messages/en.ts) | `nav.apps.teamwork`, `nav.appNames.teamwork`, `nav.appSettings.teamwork`, `nav.workplace.descriptions.teamwork`, `vyDock` (9 each) | **Bilingual `vi`/`en` parity update** | Slice 1: add `mail`, `calendar`, `meetings`, `work`, `notes` entries under `nav.apps`, `nav.appNames`, `nav.appSettings` (where needed), and `nav.workplace.descriptions`. Keep `teamwork_my_work` and `weekly_teamwork_blockers` keys untouched. |

### 2.3 Marketing Site (`apps/web/`)

| Path | Hits / Symbols | Classification | Slice Impact |
| :--- | :--- | :--- | :--- |
| [apps/web/test/products-menu.test.ts](../../apps/web/test/products-menu.test.ts) | Regex reads `APP_IDS` directly from `packages/kernel-contract/src/apps.ts` (3), asserts `length === 9` and exact match with `CORE_APP_KEYS` | **CRITICAL CI COUPLING** | **Slice 1 MUST handle this!** Changing `APP_IDS` from 9 to 13 items will immediately fail `apps/web/test/products-menu.test.ts`. **Recommended minimal fix in Slice 1:** decouple marketing site's 9-card suite test from the in-app rail `APP_IDS` (or explicitly map `mail`/`calendar`/`meetings`/`work`/`notes` back to the `teamwork` suite card on `ludy.vn` in `products-menu.test.ts`), keeping public URLs `/cong-tac` and `/en/teamwork` intact with zero marketing churn during the shell refactor. |
| [apps/web/src/content/site.ts](../../apps/web/src/content/site.ts) | `APP_PAGES.teamwork`, `CORE_APP_KEYS` (2) | **Public landing pages (keep stable)** | Keep `/cong-tac` and `/en/teamwork` live. Separate marketing refresh PR can add Mail/Calendar/Meetings highlights later if desired. |
| `apps/web/src/app/(vi)/cong-tac/*`, `apps/web/src/app/(en)/en/teamwork/*`, `apps/web/src/components/apps/teamwork-*.tsx`, `apps/web/src/content/teamwork-*.ts`, `apps/web/src/components/landing/app-logos.tsx`, `apps/web/test/teamwork-page.test.ts` (24 hits), etc. | 21 files total across `apps/web/` | **Keep unchanged in #13691** | None (public marketing URLs stay stable). |

### 2.4 Mobile App (`apps/mobile/`)

- **99 files** under `apps/mobile/` match `teamwork` (mostly `apps/mobile/src/screens/teamwork/*`, `apps/mobile/test/teamwork-*.test.ts`, `apps/mobile/src/App.tsx`, `apps/mobile/src/runtime.ts`, `apps/mobile/src/push/deep-link.ts`).
- **Classification:** Domain directory & mobile field-ops naming (`MyWorkMobileView`, `ProjectSiteLogsSheet`, `ProjectBoqSheet`, etc.). Does NOT consume `APP_IDS` or `AppRail`.
- **Slice Impact:** **Out of scope** for #13691 (zero changes, zero churn).

### 2.5 Tests & E2E (`apps/app/test/`, `e2e/`)

| Path | Hits | Slice Impact |
| :--- | :--- | :--- |
| [apps/app/test/app-rail.test.tsx](../../apps/app/test/app-rail.test.tsx) | 68 `teamwork`, 3 `APP_ORDER`/prefs | Slice 1/2: update rail ordering, Model B1 default grouping, divider before `Apps & AI`, transient suite slot, and pin deduplication tests. |
| [apps/app/test/app-rail-prefs.test.tsx](../../apps/app/test/app-rail-prefs.test.tsx) | 27 `teamwork`, 2 refs | Slice 1: add unit tests for v2 `order`/`hidden` migration, migration-once guard, and promoted-pin unhide preservation. Slice 2: add unit tests for fresh-org presets. |
| [apps/app/test/app-rail-pins.test.ts](../../apps/app/test/app-rail-pins.test.ts) | 3 refs | Slice 2: add unit tests for `PROMOTED_STANDALONE_PIN_PATHS` dedup and `unknownServerPaths` handling. |
| [apps/app/test/module-screens.test.ts](../../apps/app/test/module-screens.test.ts) | 6 `teamwork`, 7 `APP_IDS`/`MODULE_CATALOG`, 10 `visibleApps`/`appOfPath` | Slice 1: update `CORE`, `APPS`, `ALL_NAV`, and `MODULE_CATALOG` assertions for the 13 `AppId`s (note `calendar` is declared in `KERNEL_SCREENS`). |
| [apps/app/test/settings-words.test.ts](../../apps/app/test/settings-words.test.ts) | 3 `APP_IDS` | Slice 1: update `APP_IDS.map((id) => modulesOfApp(id))` expectation. |
| [apps/app/test/shell-menu-icons.test.ts](../../apps/app/test/shell-menu-icons.test.ts) | `APP_ICON`, `menuIcon` | Slice 1: must pass with zero duplicate rendered SVGs across all 13 apps. |
| [apps/app/test/apps.test.ts](../../apps/app/test/apps.test.ts) | 5 `teamwork`, 24 `appOfPath`/`visibleApps` | Slice 1: update `appOfPath()` and menu order tests. |
| `apps/app/test/org-apps.test.tsx` (removed in #13923; covered by [apps/app/test/apps-hub.test.tsx](../../apps/app/test/apps-hub.test.tsx)) | 10 `teamwork` | Slice 1: update `OrgAppsCard` grouping assertions (`notes`, `projects`, `meetings`, `mail` render as flat single-module switches). |
| [apps/app/test/apps-hub.test.tsx](../../apps/app/test/apps-hub.test.tsx) | 2 `teamwork`, 2 refs | Slice 1/2: update catalog cards, pin/unpin controls, and Business Suites grouping. |
| [apps/app/test/workplace-launcher.test.tsx](../../apps/app/test/workplace-launcher.test.tsx) | 4 `teamwork`, 3 refs | Slice 1/2: update launcher categories and remove duplicate `calendar`/`mail` quick-pin assertions. |
| [apps/app/test/sidebar-rail.test.ts](../../apps/app/test/sidebar-rail.test.ts) | 1 `teamwork` | Slice 1: assert `hasSecondaryNav` is `false` for `mail`, `calendar`, `meetings`, `notes` and `true` for `work`. |
| [apps/app/test/sub-sidebar-width-and-settings-layout.test.tsx](../../apps/app/test/sub-sidebar-width-and-settings-layout.test.tsx) | 7 `teamwork` | Slice 1: update for `work` secondary sidebar. |
| [apps/app/test/engage-sidebar-tree.test.tsx](../../apps/app/test/engage-sidebar-tree.test.tsx) | 4 `teamwork` | Slice 1: update app fixture IDs. |
| [apps/app/test/overview.test.ts](../../apps/app/test/overview.test.ts) & [overview-page.test.tsx](../../apps/app/test/overview-page.test.tsx) | 9 + 10 `teamwork` | Slice 1: keep `teamwork_my_work` block, update app card icon/status references. |
| [apps/app/test/calendar-screen.test.tsx](../../apps/app/test/calendar-screen.test.tsx) & [mail-route.test.tsx](../../apps/app/test/mail-route.test.tsx) | `useAppRailPinControl` | Slice 2: update header pin assertions once Calendar/Mail are standalone rail apps. |
| [apps/app/test/shell-cls-and-cache.test.tsx](../../apps/app/test/shell-cls-and-cache.test.tsx) | 4 `teamwork` | Slice 1: test clearing v2 migration marker on logout / user switch. |
| [apps/app/test/vy-floating-dock.test.tsx](../../apps/app/test/vy-floating-dock.test.tsx) | 1 `teamwork` | Slice 1: cover `work`, `notes`, `meetings`, `calendar`, `mail`. |
| [apps/app/test/notifications.test.ts](../../apps/app/test/notifications.test.ts) & [notifications-screen.test.tsx](../../apps/app/test/notifications-screen.test.tsx) | 11 + 4 `teamwork` | Keep unchanged if `'teamwork'` remains the notification filter bucket. |
| [apps/app/test/nav-more-group.test.tsx](../../apps/app/test/nav-more-group.test.tsx), [route-tab-strip.test.tsx](../../apps/app/test/route-tab-strip.test.tsx), [projects-wave14b-slice1-nav.test.tsx](../../apps/app/test/projects-wave14b-slice1-nav.test.tsx), [notes-wave14d-slice1.test.tsx](../../apps/app/test/notes-wave14d-slice1.test.tsx), [my-work-wave14c-slice2.test.tsx](../../apps/app/test/my-work-wave14c-slice2.test.tsx), [todo-quick-add.test.tsx](../../apps/app/test/todo-quick-add.test.tsx), [voice-task-capture-sheet.test.tsx](../../apps/app/test/voice-task-capture-sheet.test.tsx) | 1 to 6 each | Slice 1: verify/update fixture `appId: 'teamwork'` -> `'work'` / `'notes'`. |
| [e2e/tests/org-apps.spec.ts](../../e2e/tests/org-apps.spec.ts) | 3 (`org-app-group-teamwork`) | Slice 1/3: replace grouped `org-app-group-teamwork` expectation with individual flat module rows (`notes`, `projects`, `meetings`, `mail`). |
| [e2e/lib/teamwork-nav.ts](../../e2e/lib/teamwork-nav.ts), [e2e/tests/my-work.spec.ts](../../e2e/tests/my-work.spec.ts), [e2e/tests/my-work-lists.spec.ts](../../e2e/tests/my-work-lists.spec.ts) | `openTasks` / `openMyWork` | Slice 1/3: update selector to open `Work` (`Công việc`) -> `Việc` / `Của tôi` if rail/nav label changes. |
| [e2e/tests/shell-home-regression.spec.ts](../../e2e/tests/shell-home-regression.spec.ts) | 4 (`teamwork_my_work`, `notifications-app-teamwork`) | Keep unchanged while `teamwork_my_work` and notification filter `'teamwork'` remain stable. |
| [e2e/tests/layout.spec.ts](../../e2e/tests/layout.spec.ts) | `ludy-app-rail-hidden:` | Slice 3: extend logout cleanup assertion to cover the v2 migration marker key as well. |

### 2.6 Docs to Refresh in Follow-up / Slice 1

- `DESIGN.md` (6 hits), `docs/adr/0053-per-org-app-enablement.md` (1 hit), `docs/adr/0071-ludy-mail-sync-and-hosted-mailbox-boundary.md` (5 hits), `docs/plan/navigation-shell-v2.md` (2 hits), `docs/plan/ludy-mail.md` (4 hits), `docs/plan/unified-calendar.md` (4 hits), `docs/runbooks/pilot-enable-projects-notes.md` (1 hit), `docs/contributing.md` (2 `APP_IDS`/`MODULE_CATALOG` hits). Add a brief superseding note referencing `#13691` and this plan where prior docs stated `"keep 9-App catalog"`.

---

## 3. Target Contract Design (`packages/kernel-contract` & `apps/app/src/lib/apps.ts`)

### 3.1 `APP_IDS`, `APP_ORDER`, and `MODULE_CATALOG`

`MODULE_IDS`, `SWITCHABLE_MODULE_IDS`, `LUDY_MODULES`, ADR-0053 (`ludy_kernel.tenant.apps_off`, `kernel.org.apps`, `kernel.org.set_app`), and `ORG_KIND_APPS_OFF` remain **100% unchanged**. Only the UI/shell `AppId` grouping changes:

```ts
// packages/kernel-contract/src/apps.ts
export const APP_IDS = [
  // Daily Collaboration apps (default visible on left rail in Model B1, after Vy)
  'messenger',
  'mail',
  'calendar',
  'meetings',
  'work',
  'notes',
  // Business Domain Suites (default inside Apps & AI Hub; smart presets + user pin/unpin)
  'finance',
  'crm',
  'marketing',
  'hr',
  'sign',
  'analytics',
  // Unified Apps & AI Hub (always anchored below divider at bottom of main rail list)
  'ai',
] as const;
export type AppId = (typeof APP_IDS)[number];

export const MODULE_CATALOG: Readonly<Record<ModuleId, ModuleCatalogEntry>> = {
  kernel: { app: null, switchable: false },
  messenger: { app: 'messenger', switchable: true },
  mail: { app: 'mail', switchable: true },
  meetings: { app: 'meetings', switchable: true },
  projects: { app: 'work', switchable: true },
  notes: { app: 'notes', switchable: true },
  finance: { app: 'finance', switchable: true },
  crm: { app: 'crm', switchable: true },
  social: { app: 'marketing', switchable: true },
  ads: { app: 'marketing', switchable: true },
  email: { app: 'marketing', switchable: true },
  hr: { app: 'hr', switchable: true },
  sign: { app: 'sign', switchable: true },
  analytics: { app: 'analytics', switchable: true },
};
```

Notes:
- **`calendar`** has `modulesOfApp('calendar') === []` (like `'ai'`), because Unified Calendar is declared in `KERNEL_SCREENS` and works regardless of which optional modules are enabled (each layer hides cleanly when its module is off).
- **`work`** maps `projects` as its switchable module (`modulesOfApp('work') === ['projects']`), while `tasks` (in `KERNEL_SCREENS`) and `my-work` (in `NOTES_SCREENS`, gated on `notes`) remain accessible even if `projects` is switched off.
- **Note for `module-screens.test.ts` lockstep check:** Just like the existing special case for `social/inbox` -> `'crm'`, add one explicit exception for `notes` module's `my-work` route (`app: 'work'`, since `my-work` is personal to-dos unified inside `Work` while `notes` stays in `Notes`).

### 3.2 `MODULE_SCREENS` Remap (Zero Route Path Changes)

| Module | Route / Nav Path | Old `app` | New `app` | `group` | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `kernel` | `tasks`, `tasks/$id` | `'teamwork'` | `'work'` | `'work'` | Home of `Work` (`/$slug/tasks`). |
| `kernel` | `calendar` | `'teamwork'` | `'calendar'` | `'calendar'` | Home of `Calendar` (`/$slug/calendar`). |
| `notes` | `my-work` (route, `find: 'myWork'`) | `'teamwork'` | `'work'` | (tab of `tasks`) | Stays inside `TAB_GROUPS` (`menu: 'tasks'`). |
| `notes` | `notes` | `'teamwork'` | `'notes'` | `'notes'` | Home of `Notes` (`/$slug/notes`). |
| `projects` | `projects`, `projects/$id` | `'teamwork'` | `'work'` | `'work'` | Second level-1 item in `Work` sidebar. |
| `meetings` | `meetings`, `meetings/*` | `'teamwork'` | `'meetings'` | `'meetings'` | Home of `Meetings` (`/$slug/meetings`). |
| `mail` | `mail` | `'teamwork'` | `'mail'` | `'mail'` | Home of `Mail` (`/$slug/mail`). |

All Business Domain Suites (`finance`, `crm`, `marketing`, `hr`, `sign`, `analytics`) and `ai` keep their exact `app`, `group`, `routes`, `nav`, `TAB_GROUPS`, and `VN_ONLY_SHELL_ROUTES`.

### 3.3 `APP_ORDER`, `ITEM_ORDER`, `APP_ICON`, and `appOfPath()`

- `APP_ORDER` stays `APP_IDS` directly (no duplicate list).
- `ITEM_ORDER`: replace `teamwork` with `work: ['tasks', 'projects']`. All other suite `ITEM_ORDER` entries remain unchanged.
- `APP_ICON` (`apps/app/src/lib/menu-icons.ts`): assign **13 visually distinct** `NavIconName` values so `apps/app/test/shell-menu-icons.test.ts` passes with zero collisions (verify exact rendered SVG paths during Slice 1):
  - `messenger`: `'messenger'`
  - `mail`: `'mail'`
  - `calendar`: `'calendar'`
  - `meetings`: `'comments'` (or a dedicated meeting/video icon if distinct from `messenger` and `sign`)
  - `work`: `'appTeamwork'` (reused cleanly for unified Tasks + Projects)
  - `notes`: `'notes'`
  - `finance`, `crm`, `marketing`, `hr`, `sign`, `analytics`, `ai`: unchanged.
- `appOfPath()` resolution (longest whole-segment prefix first):
  - `/$slug/mail` -> `'mail'`
  - `/$slug/calendar` -> `'calendar'`
  - `/$slug/meetings`, `/$slug/meetings/*` -> `'meetings'`
  - `/$slug/tasks`, `/$slug/tasks/*`, `/$slug/my-work`, `/$slug/projects`, `/$slug/projects/*` -> `'work'`
  - `/$slug/notes` -> `'notes'`
  - `/$slug/social/inbox` -> `'crm'` (unchanged)
  - `/$slug/social` -> `'marketing'` (unchanged)
  - `/$slug/apps`, `/$slug/agents`, `/$slug/ai-*` -> `'ai'` (unchanged)
  - `/$slug/vy`, `/$slug/overview`, `/$slug/notifications`, `/$slug/settings/*` -> `null` (unchanged)

### 3.4 Bilingual Labels (`vi` / `en`)

| `AppId` | `nav.apps.<id>` (`vi` / `en`) | `nav.appNames.<id>` (`vi` / `en`) |
| :--- | :--- | :--- |
| `messenger` | `Chat` / `Chat` | `{brand} Chat` / `{brand} Chat` |
| `mail` | `Mail` / `Mail` | `{brand} Mail` / `{brand} Mail` |
| `calendar` | `Lịch` / `Calendar` | `{brand} Lịch` / `{brand} Calendar` |
| `meetings` | `Cuộc họp` / `Meetings` | `{brand} Cuộc họp` / `{brand} Meetings` |
| `work` | `Công việc` / `Work` | `{brand} Công việc` / `{brand} Work` |
| `notes` | `Ghi chú` / `Notes` | `{brand} Ghi chú` / `{brand} Notes` |
| `ai` | `Ứng dụng & AI` / `Apps & AI` | `Ứng dụng & AI` / `Apps & AI` |

(Business Suites keep their existing `vi`/`en` labels verbatim.)

---

## 4. Single-Layer Secondary Sidebar Design (Zero Double-Sidebar Collisions)

Every daily Collaboration app owns **at most one** clean secondary sidebar. `hasSecondaryNav(app, apps, pathname)` in [apps/app/src/lib/sidebar-rail.ts](../../apps/app/src/lib/sidebar-rail.ts) enforces this centrally:

| App | `hasSecondaryNav()` | Secondary Sidebar Owner | Layout Width Mode | Settings Entry |
| :--- | :--- | :--- | :--- | :--- |
| **Vy** (`/$slug/vy`) | `false` | `VyLeftSidebar` inside `vy-workspace.tsx` | `full-bleed` | Inside Vy workspace |
| **Chat** (`messenger`) | `false` | `MessengerChannelSidebar` inside `messenger.tsx` | `full-bleed` | Footer of `MessengerChannelSidebar` |
| **Mail** (`mail`) | `false` | `MailFolderRail` inside `MailWorkspace` (`mail.tsx`) | `full-bleed` | `MailSettingsDialog` inside Mail toolbar/rail |
| **Calendar** (`calendar`) | `false` | `CalendarSidebar` (`240px` collapsible) inside `calendar.tsx` | `full-bleed` | Bottom-pinned `Cài đặt Lịch` in `CalendarSidebar` footer |
| **Meetings** (`meetings`) | `false` | None (horizontal in-page tabs + `MeetingsHubQuickActionsBar` + settings popover inside `meetings.tsx`) | `full-bleed` (list), `readable` (detail/record) | Existing `meetings-settings-trigger` (links to `/$slug/settings/security#meeting-platforms`) |
| **Work** (`work`) | `true` | `ShellNav` (`w-56` / `224px`): flat `Việc` (with collapsible `my-work` personal lists) + `Dự án` (with collapsible active projects list) | `full-bleed` (`tasks`, `my-work`, `projects`, `projects/$id`), `readable` (`tasks/$id`) | Footer of `ShellNav`: `ProjectNavCustomizeDialog` (`Tùy chỉnh điều hướng`) |
| **Notes** (`notes`) | `false` | `NotebooksSidebar` (smart views + stacks/notebooks + tags) inside `notes.tsx` | `full-bleed` | Note settings/templates inside `notes.tsx` |

Result:
- **Zero double sidebars** on `Mail`, `Calendar`, `Meetings`, and `Notes`.
- **Single calm `Work` sidebar** combining Tasks/My Work + Projects (with existing dynamic working-memory trees preserved).
- **Zero broken routes:** `/$slug/tasks`, `/$slug/my-work`, `/$slug/projects`, `/$slug/projects/$id`, `/$slug/notes`, `/$slug/meetings`, `/$slug/calendar`, `/$slug/mail` keep their exact TanStack Router paths, search params, and deep links.

---

## 5. Universal Optional Sub-App Pinning & Legacy Pin Deduplication

### 5.1 Preserving Business Suite Sub-App Pinning (`#12161` / `#12196`)

- **No regression on Business Suites:** Every `NavItem` inside `Finance`, `CRM`, `Marketing`, `HRM`, and `eSign` remains in `APPS` -> therefore remains in `VALID_PINNABLE_NAV_PATHS` in [apps/app/src/lib/app-rail-pins.ts](../../apps/app/src/lib/app-rail-pins.ts).
- **Existing Postgres sync untouched:** `orpc.navPrefs.get` / `orpc.navPrefs.set`, optimistic `localStorage` caching (`ludy-app-rail-pins-v1:<userFp>:<orgKey>`), pre-hydration `queuedOps` replay, offline `dirtyPayload` retry, and `MAX_MEMBER_NAV_PINNED_PATHS = 50` stay unchanged.
- **No artificial client cap** is added.
- **Right-click / `NavItemPinMenu`:** Every level-1 sub-item in Business Domain Suites keeps `Ghim lên thanh trái` / `Bỏ ghim` and renders in `AppRail`'s `Đã ghim` section (`rail-pinned-section`).

### 5.2 Legacy Pin Deduplication (Client + Rolling-Deploy Safe `unknownServerPaths`)

Five paths are promoted from sub-items inside `teamwork` to standalone top-level apps on `AppRail`:

```ts
// apps/app/src/lib/app-rail-pins.ts
export const PROMOTED_STANDALONE_APP_BY_PIN_PATH: Readonly<Record<string, AppId>> = {
  '/$slug/mail': 'mail',
  '/$slug/calendar': 'calendar',
  '/$slug/meetings': 'meetings',
  '/$slug/tasks': 'work',
  '/$slug/notes': 'notes',
};
```

*(Note: `/$slug/projects` is NOT in this map because it is a secondary sub-item inside `Work`, not `Work`'s home route `/$slug/tasks`. `/$slug/my-work` is a tab inside `tasks`, not in `VALID_PINNABLE_NAV_PATHS`.)*

Exact two-phase deduplication & `unknownServerPaths` handling:

1. **Display-layer deduplication (unconditional for promoted paths, zero resurrection, rolling-deploy safe):**
   - Extend `resolvePinnedNavItems(pinnedPaths, visibleNav)` to **unconditionally** exclude any `path` that is a key in `PROMOTED_STANDALONE_APP_BY_PIN_PATH` from `Đã ghim`, **regardless of whether that standalone app is currently in `hiddenSet`**.
   - **Why unconditional (not gated on `visibleRailAppIds`):** All five promoted paths are now top-level apps governed solely by `hiddenSet` (app-level pin/unpin). If suppression only checked `visibleRailAppIds`, unpinning `Mail` would cause a stale Postgres `/$slug/mail` pin to immediately reappear inside `Đã ghim`. Unconditional suppression guarantees zero duplicate icons while visible AND guarantees unpinning a standalone app actually hides it.
   - Continuity for legacy users is preserved once by the v2 migration in Slice 1 (Section 6.1): if a user previously hid `'teamwork'` while actively pinning `/$slug/mail`, that one-time migration leaves `'mail'` visible on `AppRail` before the user ever interacts with `hiddenSet`.
   - Remove the redundant `workplace-quick-pin-mail`, `workplace-quick-pin-calendar`, `apps-hub-quick-pin-calendar`, and header pin buttons on `mail.tsx` and `calendar.tsx` in Slice 2 so users do not create new legacy sub-app pins.
2. **Sync controller, app-unpin cleanup & `unknownServerPaths` safety:**
   - **During rolling deploys (Phase 1):** Keep all 5 paths in `VALID_PINNABLE_NAV_PATHS` (because they are the `home` `NavItem`s of standalone apps in `APPS`). Consequently, `data.pinnedPaths.filter((p) => !isCanonicalPinnablePath(p))` will NOT treat them as `unknownServerPaths`, and `onServerData` will NOT crash or drop unrecognized future-build paths.
   - **Non-destructive cleanup on explicit user pin edit OR standalone app unpin:** Whenever the user explicitly adds/removes/reorders a pin **or unpins a promoted standalone app** (`mail`, `calendar`, `meetings`, `work`, `notes`) while `state.hydrated === true`, filter out keys of `PROMOTED_STANDALONE_APP_BY_PIN_PATH` (or enqueue an idempotent `unpin` op for that app's legacy path) in the outgoing `pinnedPaths` payload before saving to Postgres (`buildServerPayload`). Genuine `unknownServerPaths` (paths from newer client builds not in `VALID_PINNABLE_NAV_PATHS`) continue to be preserved verbatim so rolling deploys never clobber newer pins.
   - **Read-side fallback for already-migrated users:** Never resurrect a stripped promoted path via `unknownServerPaths`, because `PROMOTED_STANDALONE_APP_BY_PIN_PATH` paths are filtered explicitly out of `unknownServerPaths` even if a future refactor removes standalone home paths from `VALID_PINNABLE_NAV_PATHS`.

---

## 6. Non-Destructive `localStorage` Migration & Smart Role/Onboarding Presets

### 6.1 `app-rail-prefs` v2 Migration (`order` & `hidden`)

Today `app-rail-prefs.ts` stores per-org preferences in two keys:
- `ludy-app-rail-order:<encodedOrgKey>` (`AppId[]`)
- `ludy-app-rail-hidden:<encodedOrgKey>` (`AppId[]`)

Add one per-org migration marker key:
- `APP_RAIL_V2_MIGRATED_STORAGE_PREFIX = 'ludy-app-rail-v2-migrated:'` (stores `'1'`, zero PII; cleared inside `clearShellChromeCache()` on logout / user switch, and resettable via `resetAppRailOrder` / `resetAppRailHidden` when resetting defaults).

**Migration timing (shipped in Slice 1, NOT deferred to Slice 2):** `migrateAppRailPrefsV2()` MUST ship in the same PR as the `APP_IDS` split (Slice 1). Otherwise `normalizeAppOrder()` / `setAppRailOrder()` in `app-rail-prefs.ts` would strip `'teamwork'` as an unknown ID for any user who reorders their rail between Slice 1 and Slice 2, permanently losing the saved slot before Slice 2 runs.

**Migration algorithm (`migrateAppRailPrefsV2(orgKey, ctx)`):** runs synchronously, **at most once** per org per device (only when marker is absent AND `orgKey` is verified, never during unverified org switches):

1. **Read raw legacy arrays** (`rawOrder` parsed as `string[]`, `rawHidden` parsed as `string[]`, NOT stripped by `VALID_APP_IDS` yet so `'teamwork'` is still visible!).
2. **Determine user state:**
   - **Case A (Existing user: `rawOrder` non-empty OR `rawHidden` non-empty OR has legacy `app-rail-pins-v1` entry):**
     - **Expand `order`:** replace `'teamwork'` in-place with `['mail', 'calendar', 'meetings', 'work', 'notes']`, deduplicate, filter to valid v2 `APP_IDS`. Keep all other custom positions (including Business Suites) untouched.
     - **Expand `hidden`:** if `rawHidden` includes `'teamwork'`, replace it with `['mail', 'calendar', 'meetings', 'work', 'notes']` **EXCEPT** any app whose legacy sub-app pin existed in `readAppRailPins(pinScope)` (for example, a user who hid `teamwork` but pinned `/$slug/mail` keeps `mail` visible!).
     - **Do NOT silently hide Business Suites** that the existing user kept visible before upgrading (non-destructive guarantee).
     - Write migrated `order` / `hidden` back (or remove if empty) and set marker `'1'`.
   - **Case B (Fresh user / fresh org: no `rawOrder`, no `rawHidden`, no legacy pins):**
     - Leave `order` empty (uses canonical Model B1 `APP_ORDER`: `messenger`, `mail`, `calendar`, `meetings`, `work`, `notes`, then suites, then `ai`).
     - In Slice 1: leave `hidden` empty (no default-rail hiding yet; safe bisect boundary). In Slice 2: seed `hidden` with `computeDefaultHiddenSuites({ orgKind, role, installedSuiteIds })` (Section 6.2).
     - Set marker `'1'` (note: Slice 2 uses a separate preset marker or checks whether Model B1 presets were applied so Slice 1 fresh users still receive Model B1 defaults on Slice 2 rollout while preserving any user edits made after Slice 1).
3. **Zero-CLS & SSR safety:**
   - When `typeof window === 'undefined'`, return deterministic SSR defaults without touching `localStorage`.
   - When `prefOrgKey === null` (unverified org tenancy during org switch), fail closed: do not read, write, or migrate.
   - Wrap storage reads/writes in `try/catch` with in-memory fallback (matching existing `memoryOrderByKey` / `memoryHiddenByKey` patterns).
   - If a user later clicks **"Reset to default"** (`apps-hub-reset-rail` or `rail-app-reset-order`), clear `order` and re-apply `computeDefaultHiddenSuites` (so "default" restores Model B1, not the legacy 9-app flat rail).

### 6.2 Smart Role & Org-Kind Default Suite Presets (Model B1)

The **default left rail** always shows the 7 daily Collaboration & AI items (`Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes`) plus the divider and `Apps & AI` Hub. Business Domain Suites (`finance`, `crm`, `marketing`, `hr`, `sign`, `analytics`) default **unpinned** (inside `Apps & AI` Hub) **except** the preset below for fresh users/orgs:

| Org Kind / Role Profile | Daily Rail Apps (always default visible) | Auto-Pinned Business Suites (Fresh Preset) | Remaining Suites (1 click in `Apps & AI` Hub) |
| :--- | :--- | :--- | :--- |
| **`solo` org** (`ORG_KIND_APPS_OFF.solo` leaves `finance` ON) | `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes` | **`finance`** | None (other suites start OFF per ADR-0053; if owner enables any later, it appears cleanly inside `Apps & AI` Hub & transient rail slot when opened) |
| **`team` org, `owner` / `admin`** | `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes` | **`finance`** (core SME monthly ops; all other suites stay 1 click away in `Apps & AI` Hub) | `crm`, `marketing`, `hr`, `sign`, `analytics` |
| **`team` org, `member`** | `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes` | *(none; lean 7-icon daily rail)* | `finance`, `crm`, `marketing`, `hr` (`Cổng nhân viên`), `sign`, `analytics` (as permitted by role) |
| **`team` org, `viewer`** | `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes` | *(none; `hr` hidden by role)* | Permitted suites inside `Apps & AI` Hub |

**Note on org-kind detection without storing `orgKind`:** Per `packages/kernel-contract/src/apps.ts`, Ludy does not persist `orgKind` in Postgres; it is inferred from initial `apps_off` (or effective enabled modules). For Slice 2 preset seeding: if `social`, `crm`, `ads`, `email`, `hr`, and `sign` are all off while `finance` is on -> treat as `solo` preset (`['finance']` pinned). Note that `team` `owner`/`admin` also auto-pins `['finance']`, so both solo founders and SME owners get immediate 1-click Finance access while keeping the default rail calm (<= 8 primary items + `Apps & AI`). Role-specific sales/marketing/HR onboarding preset overrides (if an onboarding role picker is added in the future) plug cleanly into `computeDefaultHiddenSuites` without changing the storage schema.

**Dynamic module enablement rule:** When an owner/admin enables a previously disabled suite (e.g., `analytics` or `sign`) in `Settings -> Apps`, `useAppRailHidden` keeps it discoverable inside `Apps & AI` Hub (never auto-cluttering the rail). Clicking it opens the suite with the transient dashed slot on `AppRail`, where the user can pin it in 1 click.

---

## 7. Delivery Slices (Scope, File Lists, Tests & Acceptance)

All slices target `dev` with `Refs #13691` and require **zero DB migrations**. Remember the repo's local resource rule (2026-11-26): do NOT run local `tsc`, `vitest`, `build`, or Playwright; rely on GitHub Actions CI plus fast local `oxlint` / `pnpm docs:check`.

### Slice 1: Contract, Collaboration Split & Legacy `order`/`hidden` Migration (No Default-Rail Hiding Yet)

- **Scope:**
  - Split `'teamwork'` in `APP_IDS`, `MODULE_CATALOG`, and `MODULE_SCREENS` into `'mail'`, `'calendar'`, `'meetings'`, `'work'`, and `'notes'`.
  - Ship non-destructive legacy `localStorage` migration (`ludy-app-rail-v2-migrated:<orgKey>`) for `'teamwork'` in `order` and `hidden` (expanding in place and preserving visibility for any promoted path in `ludy-app-rail-pins-v1:`) **in the same PR as the `APP_IDS` split**, plus `clearShellChromeCache()` cleanup, so `normalizeAppOrder()` / `setAppRailOrder()` never silently drop `'teamwork'` between Slice 1 and Slice 2.
  - Update `APP_ICON` (13 distinct SVGs), `ITEM_ORDER`, `hasSecondaryNav`, `ShellNav` (`app-nav.tsx`), `org-layout.tsx` query gates, `vy-floating-dock.ts`, `overview.tsx`, `workplace-launcher.tsx`, `apps.tsx`, and `vi.ts`/`en.ts`.
  - Decouple `apps/web/test/products-menu.test.ts` from the shell's 13-item `APP_IDS` so `apps/web` CI stays green without touching public `/cong-tac` / `/en/teamwork` pages.
  - Keep all suites visible on existing rail prefs until Slice 2 applies Model B1 curation (safe bisect boundary).
- **Files touched:**
  - `packages/kernel-contract/src/apps.ts`, `screens.ts`, `test/apps.test.ts`
  - `apps/app/src/lib/apps.ts`, `app-rail-prefs.ts`, `menu-icons.ts`, `sidebar-rail.ts`, `vy-floating-dock.ts`, `shell-cache.ts`
  - `apps/app/src/components/app-nav.tsx`, `workplace-launcher.tsx`, `org-apps.tsx` (verify only)
  - `apps/app/src/routes/org-layout.tsx`, `apps.tsx`, `overview.tsx`
  - `apps/app/src/i18n/messages/vi.ts`, `en.ts`
  - `apps/web/test/products-menu.test.ts`
  - `apps/app/test/app-rail-prefs.test.tsx`, `shell-cls-and-cache.test.tsx`, `module-screens.test.ts`, `settings-words.test.ts`, `apps.test.ts`, `org-apps.test.tsx`, `sidebar-rail.test.ts`, `sub-sidebar-width-and-settings-layout.test.tsx`, `engage-sidebar-tree.test.tsx`, `overview.test.ts`, `overview-page.test.tsx`, `vy-floating-dock.test.tsx`, `workplace-launcher.test.tsx`, `apps-hub.test.tsx`, `nav-more-group.test.tsx`, `route-tab-strip.test.tsx`, `projects-wave14b-slice1-nav.test.tsx`, `notes-wave14d-slice1.test.tsx`, `my-work-wave14c-slice2.test.tsx`, `todo-quick-add.test.tsx`, `voice-task-capture-sheet.test.tsx`
  - `e2e/tests/org-apps.spec.ts`, `e2e/lib/teamwork-nav.ts`
- **Acceptance criteria:**
  - Every route URL (`/$slug/mail`, `/$slug/calendar`, `/$slug/meetings`, `/$slug/tasks`, `/$slug/my-work`, `/$slug/projects`, `/$slug/notes`) resolves cleanly and highlights its standalone app icon.
  - Legacy `ludy-app-rail-order:<org>` and `ludy-app-rail-hidden:<org>` containing `'teamwork'` migrate cleanly in-place with zero lost custom positions (and logout/user-switch wipes `ludy-app-rail-v2-migrated:*`).
  - Zero double sidebars on `Mail`, `Calendar`, `Meetings`, and `Notes`.
  - `Work` owns a single clean secondary sidebar for `Việc` (`tasks` + `my-work`) and `Dự án`.
  - `shell-menu-icons.test.ts`, `module-screens.test.ts`, `settings-words.test.ts`, and `apps/web/test/products-menu.test.ts` all pass in CI.

### Slice 2: Model B1 Default Rail, Business Suites in `Apps & AI`, Smart Presets & Pin Dedup

- **Scope:**
  - Render visual divider between Business Suites / Collaboration rail list and `Apps & AI` Hub in `AppRail`.
  - Implement `computeDefaultHiddenSuites` fresh-user/fresh-org smart presets (Model B1 default rail: 7 daily icons + optional preset suite + divider + `Apps & AI`).
  - Implement unconditional `PROMOTED_STANDALONE_APP_BY_PIN_PATH` display suppression in `resolvePinnedNavItems` + outgoing write cleanup on explicit pin edits **and** standalone app unpins in `createAppRailPinSyncController` (preserving genuine `unknownServerPaths` and all Business Suite sub-app pins).
  - Remove redundant `calendar`/`mail` quick-pin chips from `workplace-launcher.tsx`, `apps.tsx`, and header pin buttons in `calendar.tsx` / `mail.tsx`.
  - Ensure `Apps & AI` Hub cleanly groups `Daily Collaboration` vs `Business Suites` with 1-click Pin/Unpin.
- **Files touched:**
  - `apps/app/src/lib/app-rail-prefs.ts`, `app-rail-pins.ts`
  - `apps/app/src/components/app-rail.tsx`, `workplace-launcher.tsx`
  - `apps/app/src/routes/org-layout.tsx`, `apps.tsx`, `calendar.tsx`, `mail.tsx`
  - `apps/app/test/app-rail.test.tsx`, `app-rail-prefs.test.tsx`, `app-rail-pins.test.ts`, `apps-hub.test.tsx`, `workplace-launcher.test.tsx`, `calendar-screen.test.tsx`, `mail-route.test.tsx`
- **Acceptance criteria:**
  - Fresh org/member lands on Model B1 default rail: `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes` (+ `Finance` for `solo` / `team` owner/admin) -> divider -> `Apps & AI`.
  - Opening an unpinned Business Suite renders the dashed transient slot (`TransientAppRailItem`) with 1-click pin to rail.
  - Existing users with legacy sub-app pins for `/$slug/mail`, `/$slug/calendar`, `/$slug/meetings`, `/$slug/tasks`, or `/$slug/notes` see **zero duplicate icons** on `AppRail`, and unpinning any standalone promoted app never causes its legacy sub-app pin to reappear in `Đã ghim`. Business Suite sub-app pins (`deals`, `social/inbox`, `sales-invoices`, `hr/payroll`, etc.) remain fully pinnable and synced via Postgres.

### Slice 3: E2E/Unit Parity & Live Visual QA (Beta)

- **Scope:**
  - Update `e2e/tests/layout.spec.ts` (verify `ludy-app-rail-v2-migrated:*` wiped on sign-out) and verify `e2e/tests/org-apps.spec.ts`, `my-work.spec.ts`, `my-work-lists.spec.ts`, and `shell-home-regression.spec.ts`.
  - Run 4-gate real-world browser dogfood on `beta` across `1440px` desktop and `375px` mobile, Light and Dark themes:
    - Confirm `Vy`, `Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes`, divider, `Apps & AI` fit cleanly above the fold on `1366x768` and `1440x900` without cramping.
    - Confirm zero double sidebars on `Mail`, `Calendar`, `Meetings`, `Notes`.
    - Confirm `>= 44px` tap targets on mobile drawer (`375px`), zero horizontal overflow, `CLS = 0` during hydration, and full `vi`/`en` parity.
  - Add superseding notes to `DESIGN.md`, `ADR-0053`, `ADR-0071`, `navigation-shell-v2.md`, `ludy-mail.md`, and `unified-calendar.md`.
- **Acceptance criteria:**
  - All CI checks green (unit, typecheck, `apps/web`, E2E).
  - Visual QA screenshots verified at `1440px` + `375px` in Light and Dark mode before adding `ready-for-prod`.

---

## 8. Six-Item Review Checklist & OPC/SME + AI Gate

### 8.1 Six-Item Review Checklist

1. **Correctness:** All 13 `AppId`s stay in lockstep across `APP_IDS`, `APP_ORDER`, `MODULE_CATALOG`, `APP_ICON`, and `vi`/`en` catalogs; `apps/web/test/products-menu.test.ts` is explicitly decoupled in Slice 1; v2 `localStorage` migration ships in Slice 1 alongside the `APP_IDS` split so custom `'teamwork'` positions are never dropped between slices; promoted pin suppression is unconditional so unpinning a standalone app never resurrects a legacy sub-app pin.
2. **Security & authorization:** Zero auth/RLS/command-runtime changes; `isShellItemHidden` and `visibleApps` still enforce manager/member/viewer and `isGlobalPack` rules; `canManageOrgApps` remains fail-closed on verified org slug; `localStorage` stores only non-PII `AppId` / canonical path strings.
3. **Tenancy:** `app-rail-prefs` remains keyed per encoded verified `orgKey` (`prefOrgKey === null` fails closed during org switches); `app-rail-pins` stays scoped by `fingerprintUserId(userId)` + `orgId` and backed by Postgres RLS; logout and user-switch clear all rail keys including the new v2 migration marker.
4. **Money:** Not applicable (no money math, amounts, or ledger writes touched; `Finance` suite and approvals stay intact).
5. **Performance:** Zero DB migrations or new backend endpoints; `org-layout.tsx` actually reduces idle background requests by narrowing `sidebarProjectsQuery`/`sidebarTodoListsQuery` to `screenApp === 'work'` and `sidebarNotesQuery` to `screenApp === 'notes'`; synchronous `useSyncExternalStore` reads keep `CLS = 0`.
6. **Accessibility:** `AppRail` roving keyboard navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`), `Alt+ArrowUp`/`ArrowDown` reorder, `aria-current="page"` via plain anchors (zero TanStack fuzzy overlap), `aria-live="polite"` announcements, `>= 44px` mobile drawer targets, and WCAG 2.2 AA contrast preserved in Light and Dark mode.

### 8.2 OPC/SME & AI-First Gate

- **Fit:** Every promoted app (`Chat`, `Mail`, `Calendar`, `Meetings`, `Work`, `Notes`) is used daily by Vietnamese OPCs and SMEs; hiding them under a single `Teamwork` wrapper added discovery friction and double-sidebar collisions.
- **Smallest slice:** Default rail works out of the box with zero configuration (7 daily icons + optional `Finance` preset + divider + `Apps & AI`).
- **AI part named:** `Vy` (`gm`) remains pinned at slot #1 and is the **only** top-level conversational Q&A assistant and cross-app coordinator across domain apps (no `"Hỏi <name>"` buttons, separate coworker chat drawers, or coworker chat switchers in any domain app). Per `AGENTS.md` line 11, inside **Ludy Chat (`Messenger`)**, users may also directly `@mention` any human teammate or hired AI coworker (`@Vy`, `@Ly`, `@Uy`, `@Dy`) from a single unified `@mention` picker for fast task dispatch; AI coworkers never self-interject and reply only inside the message thread when explicitly `@mentioned` (R0/R1 internal actions auto-run with trace; R2/R3 money, external-send, or spend actions post inline Proposal Approval Cards for human approval; unhired/disabled add-on coworkers reply cleanly without spending tokens). All navigation and rail flows work 100% with AI off; model calls stay inside `packages/agent` with the AI budget meter and human approval for money, messages, and spend.
