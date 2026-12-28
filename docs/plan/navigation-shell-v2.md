# Navigation & Shell v2: Slim TopBar, Flat Subsidebars, Full-Width Workspaces & Workplace Launcher (#13295)

- **Date:** 2026-12-27
- **Issue:** https://github.com/DOS/Ludy/issues/13295 (`priority:P1`, `line:frontend`, `web`)
- **Owner:** Platform & Frontend PO
- **Status:** Owner direction approved on 2026-12-27; ready for Slice 1 implementation upon spec merge
- **Related Docs:** [vy-workspace-v2.md](./vy-workspace-v2.md), [unified-calendar.md](./unified-calendar.md), [conversations.md](./conversations.md), [email.md](./email.md), [esign.md](./esign.md), [crm.md](./crm.md), [scope.md](../product/scope.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md)

---

## 1. Product Goal, Benchmarks & OPC/SME Scope Gate

### 1.1 Why Upgrade `apps/app` Navigation & Shell Chrome Now

As Ludy expanded to 9 Apps across 13 modules (`packages/kernel-contract/src/apps.ts`), four structural chrome regressions accumulated in `apps/app`:

1. **Auto-expanded mega-trees in subsidebars:** `getEngageSidebarGroupExpanded` ([apps/app/src/lib/engage-nav-prefs.ts](../../apps/app/src/lib/engage-nav-prefs.ts)) defaults every Engage tree to `expanded = true`. Opening **Marketing** immediately dumps **24 lines (22 clickable links)** into the secondary sidebar (9 children under `Bài đăng`, 2 under `Quảng cáo`, 7 under `Email Marketing`), while **eSign** renders 12 to 24 lines by duplicating status filters in the sidebar and **Finance** hides 19 nested sub-items across 5 accordions. Even inside the `w-56` (`224px`) secondary sidebar (`DESKTOP_SUB_SIDEBAR_WIDTH_CLASS`), combining a `24px` chevron button with the `24px` pin menu trigger (`NavItemPinMenu`) leaves only ~`106px` for text, truncating labels such as `Email Marketing` to `Email Marketi...`.
2. **Cluttered desktop top bar (`48px`):** [GlobalTopBar](../../apps/app/src/components/global-top-bar.tsx) packs five right-side utility controls (`Vy`, `+`, `Notifications bell`, `AI meter`, and `AccountPopover` with org name) alongside the centered `⌘K` search bar and left logo/collapse controls, competing visually with the workspace and leaving redundant vertical chrome on `1366x768` and `1440x900` laptops.
3. **Dead vertical headers and narrow centered gutters:** On CRM `Hộp thư` (`/$slug/social/inbox`, [apps/app/src/routes/social-inbox.tsx](../../apps/app/src/routes/social-inbox.tsx)), a `min-h-12` (`48px+`) full-width `<header data-inbox-intro>` stacks directly under `GlobalTopBar` (`48px`), consuming `96px+` before a single conversation appears. Meanwhile, [OrgLayout](../../apps/app/src/routes/org-layout.tsx) constrains every non-full-bleed route inside `max-w-6xl px-4 py-6 md:px-8 md:py-8`, trapping dense data tables and lists (`Bài đăng`, `Email Marketing`, `Chứng từ`, `Hóa đơn bán ra`, `Ngân hàng`, `Nhân viên`, `Bảng lương`, `Hợp đồng eSign`) inside a centered box with up to 30% wasted horizontal margin on `1440px+` monitors.
4. **Uncustomizable 9-App rail:** All 9 installed apps (`Chat`, `Teamwork`, `Finance`, `CRM`, `Marketing`, `HRM`, `eSign`, `Analytics`, `Ludy AI`) render permanently on `AppRail` ([apps/app/src/components/app-rail.tsx](../../apps/app/src/components/app-rail.tsx)). Batch 102 (`#13236`) added drag-to-reorder (`useAppRailOrder`), and `#12161` added pinned sub-app routes (`useAppRailPins`), but users still have no categorized **Workplace / Tất cả ứng dụng** launcher to unpin infrequent apps from their personal `AppRail`.

### 1.2 Benchmark Synthesis (Owner Decision 2026-12-27)

| Reference | Patterns Adopted for Ludy Navigation & Shell v2 | Intentional Adaptation for Ludy OPC/SME |
| :--- | :--- | :--- |
| **DingTalk** | Slim `~40px` (`h-10`) top bar holding centered `⌘K` search + right `+` quick-create; user avatar anchored at bottom of the left `AppRail`; module configuration pinned cleanly to the bottom footer of each app's subsidebar (matching DingTalk's `Calendar Settings`). | Keep Ludy's `[` desktop subsidebar toggle on the left of the top bar, keep mobile `PhoneHeader` intact at `>= 44px` touch targets, and preserve `#13280` zero-CLS fixed slots. |
| **WeCom 5.0** | Zero dead full-width page headers above multi-pane views; flat 1-level subsidebars with zero nested feature trees; full-width data grids and lists that use the full desktop canvas; Workbench app catalog. | Keep narrow forms, single-document editors, and `SettingsFrame` comfortably capped at `max-w-4xl` / `max-w-5xl` so prose and settings cards stay scannable. |
| **Lark** | Categorized `Workplace` (`Tất cả ứng dụng`) launcher accessible from the left rail with personal pin/unpin controls for installed apps. | Separate personal `AppRail` pin/unpin (per user/org in `app-rail-prefs.ts`) from org-wide module enable/disable (`/$slug/settings/apps`, ADR-0053) so non-admin members can personalize their rail safely. |
| **Slack** | Calm 4-6 flat primary views per workspace, bottom-left utility cluster (Notifications, Settings, Account Avatar), and preserved dynamic working-memory lists (active projects, channels, threads) distinct from static feature trees. | Preserve Ludy's single conversational coworker rule: `Vy` remains the only Q&A and task-dispatch interface across all apps; zero coworker chat drawers. |

### 1.3 OPC/SME & AI-First Gate

Checked against [AGENTS.md](../../AGENTS.md), [docs/product/scope.md](../product/scope.md), and [DESIGN.md](../../DESIGN.md) §1.1:

1. **Fit:** Improves every screen a solo founder, shop owner, manager, or SME accountant opens daily. Zero enterprise-only navigation concepts (no multi-tenant agency consoles, no admin-built custom sidebar layouts).
2. **Smallest slice:** Every improvement works out of the box with zero configuration. Default `AppRail` still displays the org's installed apps; users opt into hiding/pinning apps from `Workplace` only when they want a leaner rail.
3. **AI part named & AI-off safe:** Navigation and shell chrome are 100% deterministic and work identically with AI off (`aiOn === false`). **Vy (`gm`)** remains the sole conversational Q&A and task-dispatch interface (top of `AppRail` -> `/$slug/vy`, plus contextual `VyFloatingDock` / `VyDrawer` on non-`/vy` screens). Operational coworkers (`Ly`, `Uy`, `Dy`, `My`, `Ty`) never receive chat triggers, chat drawers, or `"Hỏi <name>"` buttons in the shell or any app subsidebar.

---

## 2. Slim DingTalk-Style TopBar (`40px` / `h-10`) & AppRail Bottom Cluster

### 2.1 Desktop Shell Geometry & Shared Height Token

Today, `48px` (`h-12` / `top-12` / `calc(100dvh-3rem)`) is hardcoded across 12 files in `apps/app/src/`. Slice 1 replaces all 12 magic values with one CSS custom property defined in `apps/app/src/index.css`:

```css
:root {
  --shell-topbar-h: 3.75rem; /* 60px mobile PhoneHeader */
}

@media (min-width: 768px) {
  :root {
    --shell-topbar-h: 2.5rem; /* 40px desktop GlobalTopBar (h-10) */
  }
}
```

All 12 height/offset call sites migrate in Slice 1 so zero vertical clipping or sticky overlap occurs:

| File | Current Value | Navigation v2 Value |
| :--- | :--- | :--- |
| [apps/app/src/components/global-top-bar.tsx](../../apps/app/src/components/global-top-bar.tsx) | `h-12` (`48px`) | `h-10` (`40px`) |
| [apps/app/src/routes/org-layout.tsx](../../apps/app/src/routes/org-layout.tsx) (header wrapper) | `min-h-15 md:min-h-12` | `min-h-15 md:min-h-10` |
| [apps/app/src/routes/org-layout.tsx](../../apps/app/src/routes/org-layout.tsx) (desktop `<aside>`) | `sticky top-12 h-[calc(100dvh-3rem)]` | `sticky top-10 h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/components/app-rail.tsx](../../apps/app/src/components/app-rail.tsx) | `md:sticky md:top-12 md:h-[calc(100dvh-3rem)]` | `md:sticky md:top-10 md:h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/components/vy-drawer.tsx](../../apps/app/src/components/vy-drawer.tsx) | `sticky top-12 h-[calc(100dvh-3rem)]` | `sticky top-10 h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/routes/vy-workspace.tsx](../../apps/app/src/routes/vy-workspace.tsx) | `md:h-[calc(100dvh-3rem)]` | `md:h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/routes/calendar.tsx](../../apps/app/src/routes/calendar.tsx) | `md:h-[calc(100dvh-3rem)]` | `md:h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/routes/messenger.tsx](../../apps/app/src/routes/messenger.tsx) | `md:h-[calc(100dvh-3rem)]` | `md:h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/routes/social-inbox.tsx](../../apps/app/src/routes/social-inbox.tsx) | `xl:h-[max(34rem,calc(100dvh-3.5rem))]` / `calc(100dvh-3rem)` | `xl:h-[max(34rem,calc(100dvh-var(--shell-topbar-h)))]` |
| [apps/app/src/routes/deals.tsx](../../apps/app/src/routes/deals.tsx) | `md:h-[calc(100dvh-3.5rem)]` | `md:h-[calc(100dvh-var(--shell-topbar-h))]` |
| [apps/app/src/routes/projects.tsx](../../apps/app/src/routes/projects.tsx) | `md:sticky md:top-12` | `md:sticky md:top-0` (inside desktop inner scroller, `#13348`) |
| [apps/app/src/routes/my-work.tsx](../../apps/app/src/routes/my-work.tsx) | `md:sticky md:top-12` | `md:sticky md:top-0` (inside desktop inner scroller, `#13348`) |

### 2.2 Desktop `GlobalTopBar` (`40px` / `h-10`) Slot Specification

```text
+--------------------------------------------------------------------------------------------------------+
| [Ludy Logo] [[|]              [ Search / Tim nhanh...       Cmd K ]      [AI 85%*] [Vy] [+] [Bell]    |
+--------------------------------------------------------------------------------------------------------+
  Left (shrink-0)                     Center (flex-1, max-w-md)                   Right (shrink-0)
```

1. **Left slot:**
   - `Logo` link -> `/$slug/vy` (`data-testid="topbar-home-link"`, `h-7`).
   - Secondary sidebar collapse toggle (`data-testid="sidebar-toggle-btn"`, `size-7`, shortcut `[`) shown only when `hasSecondary` is true.
2. **Center slot:**
   - Global Command Palette trigger (`data-testid="topbar-search-btn"`, `h-7 w-full max-w-md`, rounded-md/lg, `⌘K` / `Ctrl K` `<kbd>` pill).
3. **Right slot (`data-testid="topbar-utility-cluster"`):**
   - **Conditional compact AI budget meter pill** (`data-testid="topbar-ai-meter"`, `h-6`, rendered only when `showTopBarAiPill(aiMeter)` is true, i.e., `warn` or `stop` state or active low-budget threshold; zero clutter during normal headroom). Managers link to `/$slug/ai-usage`; non-managers see a read-only status pill.
   - **Vy side-drawer access:** On non-`/vy` screens, `VyFloatingDock` (and `OPEN_VY_DRAWER_EVENT` / `⌘K`) remains the primary contextual Vy drawer entry, and `AppRail`'s top `Vy` icon (`rail-vy-link`) opens the full `/$slug/vy` command center. Keep `topbar-vy-btn` as a slim, icon-only `size-7` ghost trigger on non-`/vy` screens (tooltip `"Hỏi Vy"`) next to `+` so zero existing Vy drawer workflows or keyboard/E2E paths regress while still trimming right-side topbar width.
   - **Universal `+` Quick Create menu** (`QuickCreateMenu`, `data-testid="shell-quick-capture-btn"`, `size-7` desktop icon button). When `identityPending` is true and `quickCreateItems.length === 0`, keep the exact fixed-width placeholder (`size-7 shrink-0`, `data-testid="topbar-quick-create-slot"`) so hydration causes zero horizontal shift (`#13280`).
   - **Notifications Bell (`data-testid="topbar-notifications-link"`, owner decision 2026-12-28, `#13345`):** Placed at the far top-right next to `+` (`[AI pill (conditional)] [Vy icon (non-/vy)] [+] [Bell]`), using compact `size-7` desktop sizing matching `+` and `Vy` inside the `h-10` slim top bar, linking to `/$slug/notifications` (`exact: true`, `aria-current="page"` when active), displaying unread count badge (`data-testid="topbar-notifications-badge"`) with `TooltipContent` (`side="bottom" align="end"`), and preserving accessible name `Thông báo` / `Thông báo (N)`. Because the bell trigger is always rendered at fixed `size-7` with an absolutely positioned badge, hydration and badge updates produce zero horizontal shift (`#13280`).

### 2.3 `AppRail` Bottom Utility Cluster (DingTalk / Slack / WeCom Pattern)

Keep **User Avatar / Org Switcher (`AccountPopover`)** in the bottom footer of desktop `AppRail` ([apps/app/src/components/app-rail.tsx](../../apps/app/src/components/app-rail.tsx)), right beside **Settings** (`rail-settings-link`) and **Expand/Collapse Rail** toggle (owner decision 2026-12-28 / `#13345` moved the Notifications bell back to `GlobalTopBar` top-right to keep `AppRail` bottom footer clean and put unread alerts in the conventional top-right corner):

```text
Collapsed AppRail (76px)              Expanded AppRail (200px)
+--------+                            +----------------------+
| [Vy]   |  <- Top fixed              | [*] Vy               |
+--------+                            +----------------------+
| Pinned |  <- Sub-app pins (#12161)  | DA GHIM              |
| [Cal]  |                            | [Cal] Lich           |
+--------+                            +----------------------+
| [Chat] |  <- Scrollable Apps list   | [Chat] Chat          |
| [Work] |     (pinned Apps, drag     | [Work] Teamwork      |
| [Fin]  |      to reorder #13236)    | [Fin]  Finance       |
| [CRM]  |                            | [CRM]  CRM           |
| [Mkt]  |                            | [Mkt]  Marketing     |
| [:::]  |  <- Workplace launcher     | [:::]  Tat ca ung... |
+--------+                            +----------------------+
| [Gear] |  <- Bottom Utility Cluster | [Gear] Cai dat       |
| [A]    |  <- Avatar + Org Popover   | [A]    Cong ty ABC v |
| [>>]   |  <- Expand/Collapse Rail   | [<<]   Thu gon       |
+--------+                            +----------------------+
```

Implementation details for the bottom utility cluster:
1. **Settings (`data-testid="rail-settings-link"`):**
   - Preserves existing plain-anchor behavior (`aria-current={settingsSelected ? 'true' : undefined}`) so Settings sub-pages hold `aria-current="page"` without TanStack Router fuzzy conflict (`#4499`, `#10087`).
2. **User Avatar & Org Switcher (`AccountPopover`, `variant="rail"`, `data-testid="account-menu-trigger"`):**
   - Collapsed rail (`76px`): centered `size-8` circular initial avatar with subtle org/account tooltip (`email · orgName`), opening `PopoverContent` to `side="right" align="end" sideOffset={8}`.
   - Expanded rail (`200px`): full-width row with `size-7` circular avatar + 2-line truncated `orgName` / `email` + chevron, opening `PopoverContent` to `side="right" align="end" sideOffset={8}`.
   - **Zero-CLS skeleton (`#13280`):** When `identityPending && !current && !email`, render a fixed-size `size-8` (`size-7` expanded) circle skeleton (`data-testid="account-menu-skeleton"`, `aria-busy="true"`) matching the resolved trigger height/width to the exact pixel so `AppRail` bottom cluster never shifts vertically after `me.get` resolves.
   - **Keyboard & ARIA:** Participates in `AppRail`'s existing `ArrowUp`/`ArrowDown`/`Home`/`End` roving keyboard loop; `Escape` inside `AccountPopover` or nested `OrgMenu` restores focus cleanly to `account-menu-trigger`.
3. **Compact viewport height discipline (`<= 900px` tall, e.g. `1366x768`):**
   - Bottom utility cluster uses compact `min-h-[42px]` icon-only rows (with right-side `Tooltip`) in collapsed stacked mode, ensuring the scrollable middle Apps list keeps maximum vertical room above the fold on `768px` height screens.
4. **Mobile (`< md`, `375px`) untouched:**
   - [PhoneHeader](../../apps/app/src/components/phone-header.tsx) (`60px` / `min-h-15`) keeps its existing menu button, `LogoMark`, org name, Vy button, `+` Quick Create, and search button (`>= 44px` touch targets).
   - Mobile `NavDrawer` ([ShellNav](../../apps/app/src/components/app-nav.tsx) `mode="drawer"`) already places Bell, Settings, and `AccountPopover` at the bottom of the drawer; no regression on mobile.

### 2.4 Seamless Outer L-Frame & Rounded Top-Left Inset Workspace Sheet (Owner Decision 2026-12-28, #13348)

Following visual review of the shipped Navigation & Shell v2 chrome against DingTalk on 2026-12-28, the owner approved refining the desktop frame and secondary sidebar geometry while preserving `AppRail` labels:

1. **Keep `AppRail` labels intact:** Collapsed `AppRail` (`76px` stacked icon + label) and expanded `AppRail` (`200px` row icon + label) remain unchanged so every app destination stays immediately scannable without tooltips.
2. **Seamless outer L-frame (`bg-sidebar`):** Desktop [GlobalTopBar](../../apps/app/src/components/global-top-bar.tsx) removes its `border-b`, and desktop [AppRail](../../apps/app/src/components/app-rail.tsx) uses `bg-sidebar` without `border-r`, merging top bar and left rail into one continuous outer L-frame with zero intersecting cross border lines. Mobile drawer `AppRail` keeps its drawer styling untouched.
3. **Smooth rounded top-left inset workspace sheet (`desktop-workspace-sheet`):** In [OrgLayout](../../apps/app/src/routes/org-layout.tsx), the desktop shell pins to the viewport (`md:h-dvh md:overflow-hidden md:bg-sidebar`) and wraps the inner workspace (secondary sidebar + scrollable `<main>` column + docked `VyDrawer`) inside `<div data-testid="desktop-workspace-sheet" className="app-shell-workspace-sheet ... md:overflow-hidden md:rounded-tl-2xl md:border-t md:border-l md:border-border/70 md:bg-background">`.
   - Desktop page scrolling moves onto the inner `<main>` column (`md:overflow-y-auto`, resetting `scrollTop` on pathname change) so the `rounded-tl-2xl` top-left corner and top hairline stay permanently pinned during scrolling without double scrollbars.
   - Inside `.app-shell-workspace-sheet` at `min-width: 768px`, `--shell-topbar-h` cascades to `calc(2.5rem + 1px)` to account for the sheet's `1px` top border, ensuring full-bleed `calc(100dvh - var(--shell-topbar-h))` routes (`Vy`, `Chat`, `Calendar`, `CRM Inbox`, `Deals`) fit with exact `0px` vertical overflow.
   - Sticky desktop sub-headers inside `<main>` anchor cleanly against the inner scroll container (`md:top-0` on Projects and My Work; `md:top-4` / `lg:top-4` / `md:top-3` on Inbox split queues and Meeting detail/mini-player).
   - Mobile (`< md`) keeps window scrolling and flat edge-to-edge layout untouched.
4. **Harmonized secondary sidebars (`rounded-xl`, seamless `bg-background`):** Desktop secondary sidebars (`ShellNav`, `MessengerChannelSidebar`, `CalendarSidebar`, `VyLeftSidebar`) sit on `bg-background` with a soft internal `border-r border-border/60` divider that never pierces `GlobalTopBar`, no square tinted box bleeding past the `rounded-tl-2xl` corner, and unified `rounded-xl` semantic hover/active pills across all secondary sidebars and `InboxFacetRail`.

---

## 3. Complete Per-App Flat Subsidebar Audit (All 9 Apps + Settings)

### 3.1 Subsidebar Width, Truncation Fix & Structural Rules

1. **Unified width (`w-56` / `224px`):** `DESKTOP_SUB_SIDEBAR_WIDTH_CLASS` in [apps/app/src/lib/sidebar-rail.ts](../../apps/app/src/lib/sidebar-rail.ts) is already `w-56` (`224px`), matching `MessengerChannelSidebar` (`DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS`). Slice 1 cleans up all stale `192px` / `240px` comments and verifies `224px` across every app.
2. **Why `Email Marketing` truncated even in `224px`:** Inside `w-56`, each `AppSidebarTree` row with `NavItemPinMenu` spent `24px` outer padding + `20px` inner padding + `16px` icon + `10px` gap + `24px` pin menu trigger + `24px` expand chevron = `118px`, leaving `106px` for text. **Flattening removes the `24px` expand chevron**, AND changing `NavItemPinMenu` on desktop (`md:`) to overlay cleanly on hover/focus (`md:absolute md:right-1 md:opacity-0 md:group-hover/nav-item:opacity-100`) instead of permanently reserving `24px` of flex width recovers **`50px` of label width** (`156px` available for text), eliminating `Email Marketi...` truncation completely!
3. **Hard flat subsidebar rules:**
   - **Max 4-6 primary daily jobs at level 1** per app.
   - **Zero `defaultExpanded = true` static feature trees.** Static sub-views of a workflow move into **horizontal in-page tabs** (using `TAB_GROUPS` in [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) or route-level `Tabs` synced with URL query/path so every existing URL and every `⌘K` `FIND_ITEMS` entry keeps working 100%).
   - **Bottom-pinned `Cài đặt <App>` footer entry** inside each app's subsidebar (`mt-auto shrink-0 border-t border-sidebar-border/60 pt-2`, DingTalk `Calendar Settings` pattern) for one-time / technical setup screens (`Kênh đã kết nối`, `Tên miền gửi`, `Email API`, `Nhật ký gửi`, `Cài đặt chữ ký`, accounting/CRM/HR/calendar settings).
   - **Dynamic user objects stay purposeful:** Dynamic working-memory trees that list **user-created objects** (Teamwork's active `Dự án` list, personal `Danh sách việc`, `Sổ tay` notebooks; eSign's user `Thư mục`; Messenger's `Kênh & DM`; Vy's `Đã ghim` & `Gần đây` threads in [vy-workspace-v2.md](./vy-workspace-v2.md)) are NOT static feature bloat. They stay supported as clean, capped, collapsed-by-default-when-inactive object lists.
   - **Single-route apps skip the empty secondary sidebar:** Apps with `<= 1` visible primary route and no dynamic working-memory sidebar (e.g., `Analytics`, and `HRM` for non-manager members who see only `Cổng nhân viên`) return `hasSecondaryNav === false`, reclaiming `224px` of horizontal space automatically.

### 3.2 Shared Horizontal Route Tab Strip (`RouteTabStrip`)

Currently, `TAB_GROUPS` in [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) powers `currentMenuItem()` active-state resolution for 11 route groups (`tasks`, `contacts`, `deals`, `social`, `inbox`, `sales-invoices`, `journal`, `stock`, `vat`, `hr/payroll`, `ads`), while individual routes render tabs inconsistently (or relied on the bloated sidebar tree to reach sibling routes like `social/campaigns`, `social/ideas`, `accounting/tax-calendar`, `accounting/month-end`, `accounting/risk-control`).

Slice 2 introduces a lightweight shared **`RouteTabStrip`** component (`apps/app/src/components/route-tab-strip.tsx`) backed directly by `TAB_GROUPS`:
- Renders a horizontal `variant="line"` tab strip (`scroll-fade-x overflow-x-auto`, `min-h-11 md:min-h-9`) at the top of any screen whose route belongs to a `TAB_GROUPS` entry.
- Automatically filters tabs through `isShellItemHidden` and `installedModules()` (so Global pack hides VN-only tax/declaration tabs, and non-managers never see restricted tabs).
- Supports optional live count badges (e.g., `Chờ duyệt (3)` on `Chứng từ`, `Thông báo bài đăng (2)` on `Bài đăng`) and an overflow `DropdownMenu` (`Thêm...`) when a workflow has secondary utility routes so the primary horizontal tab bar stays calm (<= 5 visible tabs).
- Preserves 100% of existing canonical URLs and deep links; zero routes are deleted or broken.

### 3.3 Full App-by-App Audit Table (All 9 Apps + Settings)

| App (`AppId`) | Current Subsidebar State | Proposed Flat Level-1 Items (Daily Jobs) | Moved to Horizontal In-Page Tabs (`TAB_GROUPS` / URL `?tab=`) | Bottom-Pinned `Cài đặt <App>` Footer |
| :--- | :--- | :--- | :--- | :--- |
| **Marketing** (`marketing`) | **24 lines / 22 links**, depth 2 (`engage:social`, `engage:ads`, `engage:email` all `defaultExpanded = true`) | **4 items:**<br>1. `Bài đăng` (`/$slug/social`)<br>2. `Quảng cáo` (`/$slug/ads`)<br>3. `Email Marketing` (`/$slug/email`)<br>4. `Báo cáo` (`/$slug/reports`) | - **Bài đăng (`social`):** `Lịch đăng` (`/social`), `Chiến dịch đa kênh` (`/social/campaigns`), `Ý tưởng` (`/social/ideas`), `Thông báo bài đăng` (`/social/notifications`, badge), + `Công cụ` menu/tabs (`Trang bio` `/social/bio`, `Trang đích` `/social/landing-pages`, `QR chiến dịch` `/social/qr-studio`, `Nguồn tin` `/social/feeds`, `Lắng nghe MXH` `/social/listening`).<br>- **Quảng cáo (`ads`):** `Số liệu QC` (`/ads`), `Chiến dịch QC` (`/ads/campaigns`).<br>- **Email (`email`):** Top-level horizontal tabs inside `/$slug/email`: `Chiến dịch` (`?tab=campaigns` + `sequences`/`journeys`), `Đối tượng & Danh bạ` (`?tab=audiences` + `contacts`/`import`), `Mẫu thư` (`?tab=templates`), `Biểu mẫu & Chủ đề` (`?tab=topics`). | **`Cài đặt Marketing`** (popover/menu linking technical setup):<br>- `Kênh đã kết nối` (`/$slug/social/channels`)<br>- `Tên miền gửi` (`/$slug/email?tab=domains`)<br>- `Nhật ký gửi` (`/$slug/email?tab=messages`)<br>- `Email API` (`/$slug/email?tab=api`)<br>- `Mẫu văn bản` (`/$slug/social/snippets`)<br>- `Nhãn bài đăng` (`/$slug/social/labels`) |
| **CRM** (`crm`) | **11 lines / 9 links**, depth 2 (`engage:inbox` 3 buckets + `engage:contacts` 2 items auto-expanded) | **4 items:**<br>1. `Hộp thư` (`/$slug/social/inbox`)<br>2. `Liên hệ` (`/$slug/contacts`)<br>3. `Cơ hội` (`/$slug/deals`)<br>4. `Lịch hẹn` (`/$slug/bookings`) | - **Hộp thư:** Status buckets (`Mới`, `Đang chờ`, `Đã xong`) already live in `InboxFacetRail` (desktop `>= xl`) and mobile `Tabs` (`< xl`); remove duplicated sidebar tree.<br>- **Liên hệ (`contacts`):** `Người liên hệ` (`/contacts`), `Công ty` (`/companies`).<br>- **Cơ hội (`deals`):** `Cơ hội` (`/deals`), `Báo giá` (`/quotes`), `Đơn bán` (`/orders`), + secondary links (`Đổi trả` `/orders/returns`, `Thẻ quà tặng` `/gift-cards`, `CTV / Affiliate` `/affiliates`, `Đánh giá` `/feedback`). | **`Cài đặt CRM`** -> `/$slug/settings/sales` (Sales process, Quotes, Bookings, Custom fields, Loyalty, Referral, Rep mailbox, Inbox routing/FAQ/retention). |
| **Finance** (`finance`) | **6 primary + 2 `Thêm` + 19 nested children** across 5 accordions (`documents`, `sales`, `tax`, `stock`, `books`; expands to **28 lines**) | **6 primary + 2 compact `Thêm` (all depth 1, zero nested trees):**<br>1. `Tổng quan` (`/$slug/accounting`)<br>2. `Chứng từ` (`/$slug/inbox`, badge)<br>3. `Bán hàng` (`/$slug/sales-invoices`)<br>4. `Mua hàng` (`/$slug/vendors`)<br>5. `Ngân hàng` (`/$slug/bank`)<br>6. `Thuế` (`/$slug/vat`, VN pack)<br>*`Thêm` (collapsible, 2 flat items):* `Hàng hóa` (`/$slug/stock`), `Sổ sách` (`/$slug/journal`) | - **Chứng từ (`inbox`):** `Chờ duyệt` (`/inbox`), `Tất cả chứng từ` (`/documents`), `Phiếu thu chi` (`/vouchers`), `Tạm ứng (141)` (`/accounting/advances`), + `Phục hồi` (`/accounting/recovery`).<br>- **Bán hàng (`sales-invoices`):** `Hóa đơn bán ra` (`/sales-invoices`), `Khách hàng` (`/customers`), `Nhắc thu nợ` (`/payment-reminders`), `Hóa đơn định kỳ` (`/sales-invoices/recurring`).<br>- **Thuế (`vat`, VN pack):** `Lịch nghĩa vụ thuế` (`/accounting/tax-calendar`), `Thuế GTGT` (`/vat`), `Hóa đơn Cổng thuế` (`/portal-invoices`), `Thuế nhà thầu` (`/accounting/fct`), `Hộ kinh doanh` (`/household`), `Bảng kê 01/TNDN` (`/accounting/form-01-tndn`).<br>- **Hàng hóa (`stock`):** `Tồn kho` (`/stock`), `Sàn TMĐT` (`/marketplace`).<br>- **Sổ sách (`journal`):** `Bút toán` (`/journal`), `Sổ cái` (`/ledger`), `Tài sản cố định` (`/fixed-assets`), `Ngân sách` (`/budgets`), `Chốt sổ tháng` (`/accounting/month-end`), `Kiểm soát rủi ro` (`/accounting/risk-control`), `Báo cáo kế toán` (`/accounting/reports`), `Giá thành` (`/accounting/costing`). | **`Cài đặt Tài chính`** -> `/$slug/settings/accounting` (Books regime, Chart of accounts, Account rules, Accounting partner; with direct sub-link to `/$slug/settings/connections` for Bank Feeds & E-Invoices). |
| **HRM** (`hr`) | **5 roots + 3 nested children** under `Bảng lương` + 1-item `Thêm` (`Tuyển dụng`) = 8 lines | **5 flat items (managers):**<br>1. `Nhân viên` (`/$slug/hr/employees`)<br>2. `Chấm công` (`/$slug/hr/attendance`)<br>3. `Bảng lương` (`/$slug/hr/payroll`)<br>4. `Tuyển dụng` (`/$slug/hr/recruiting`)<br>5. `Cổng nhân viên` (`/$slug/hr/my`)<br>*(Non-manager members see only `Cổng nhân viên` -> rail-only, no redundant 1-item sidebar!)* | - **Bảng lương (`hr/payroll`):** `Bảng lương` (`/hr/payroll`), `Tờ khai BHXH/TNCN` (`/hr/declarations`, VN pack), `Mẫu ngân hàng` (`/hr/bank-templates`, VN pack). Remove `hr:payroll` sidebar tree chevron.<br>- **Nhân viên:** Keeps existing internal tabs (`Danh bạ`, `Hồ sơ`, `Duyệt yêu cầu`, `Cài đặt`). | **`Cài đặt Nhân sự`** (managers only) -> `/$slug/hr/employees?tab=settings` (Departments, HR chat rules, approval & kiosk setup). |
| **Teamwork** (`teamwork`) + **Calendar** (`/$slug/calendar`) | **5 roots** + 3 deep trees (`my-work` up to 25 lines, `projects` up to 20 projects x 11 accordion tabs, `notes` up to 23 lines) + `Tùy chỉnh điều hướng` | **5 flat items:**<br>1. `Việc` (`/$slug/tasks`)<br>2. `Lịch` (`/$slug/calendar`)<br>3. `Dự án` (`/$slug/projects`)<br>4. `Ghi chú` (`/$slug/notes`)<br>5. `Cuộc họp` (`/$slug/meetings`)<br>*Dynamic user object lists* (active Projects, personal Lists, Notebooks) default to **collapsed** when inactive, capped at 6 visible rows + `Xem tất cả`. | - **Việc (`tasks`):** `Cả nhóm` (`/tasks`), `Của tôi` (`/my-work`). Remove static `Cả nhóm` / `Của tôi` children from the sidebar tree when inactive.<br>- **Lịch (`calendar`):** Keeps its dedicated collapsible `CalendarSidebar` (mini-month, layer toggles, Google Calendar sync). | - Teamwork footer: **`Cài đặt Cộng tác`** (opens `ProjectNavCustomizeDialog` + link to `/$slug/settings/connections#meeting-platforms`).<br>- `CalendarSidebar` footer: bottom-pinned **`Cài đặt Lịch`** (promoting `googleManageLink` -> `/$slug/settings/sales#booking-settings` to a clean sticky footer matching DingTalk's `Calendar Settings`). |
| **eSign** (`sign`) | CTA + 4 roots + 6 `Lối tắt trạng thái` + up to 12 `Thư mục` = **12-24 lines** | CTA (`+ Tạo hợp đồng`, when `canWrite`) + **3 flat items:**<br>1. `Hợp đồng` (`/$slug/sign/envelopes`)<br>2. `Mẫu tài liệu` (`/$slug/sign/templates`)<br>3. `Xác minh tệp` (`/$slug/sign/verify`)<br>+ Dynamic `Thư mục` list (only when `folders.length > 0`, collapsible). | - **Hợp đồng (`sign/envelopes`):** All 6 status views (`Cần xử lý`, `Chờ ký`, `Đã hẹn giờ`, `Hoàn tất`, `Bản nháp`, `Yêu thích`) already render as horizontal tabs/filters inside `sign/envelopes`; remove the 6 duplicated sidebar shortcut rows. | **`Cài đặt eSign`** -> `/$slug/sign/settings` (moved cleanly from main nav list into bottom-pinned footer). |
| **Ludy AI** (`ai`) | **3 flat items** (`Đồng nghiệp AI`, `Ngân sách AI`, `Kết nối AI`), depth 1 | **2 primary items:**<br>1. `Đồng nghiệp AI` (`/$slug/agents`)<br>2. `Ngân sách AI` (`/$slug/ai-usage`, managers only) | None required (already flat). Note: `/$slug/vy` is rail-only (`app === null`) and uses its own Vy Workspace v2 thread sidebar ([vy-workspace-v2.md](./vy-workspace-v2.md)). | **`Kết nối AI & MCP`** -> `/$slug/ai-connections` (shown in bottom-pinned footer when `showAiConnections` is true). |
| **Chat** (`messenger`) | Rail-only (`hasSecondaryNav === false`); own `MessengerChannelSidebar` (`lg:w-56`) | Keep rail-only (`hasSecondaryNav === false`). `MessengerChannelSidebar` holds dynamic user objects (Channels, DMs, Object threads). | None required. | Optional bottom-pinned **`Cài đặt Chat`** (Webhooks / channel management trigger) at foot of `MessengerChannelSidebar` for managers. |
| **Analytics** (`analytics`) | **1 item** (`/$slug/analytics`) in a `224px` sidebar | **Rail-only (`hasSecondaryNav === false`):** drop redundant 1-item sidebar so dashboards get full `224px` extra width. | In-page dashboard tabs remain inside `/$slug/analytics`. | None required. |
| **Settings** (`settings`) | **8 flat items** in 2 groups (`Cá nhân`: 1; `Tổ chức`: 7), depth 1 | Keep **8 flat items** (already 1-level, clean, zero nested trees). | Settings pages keep single-column `SettingsFrame` (`max-w-4xl`) with `SettingsSection` disclosures (`#4799`). | Not applicable (is Settings itself). |

### 3.4 Preserving `currentMenuItem()`, `TAB_GROUPS`, and `⌘K` Discovery

- **Zero broken URLs:** Every sub-route moved from a sidebar tree into horizontal tabs or a bottom-pinned `Cài đặt <App>` entry keeps its exact TanStack Router path (`/$slug/social/channels`, `/$slug/email?tab=domains`, `/$slug/accounting/tax-calendar`, `/$slug/hr/declarations`, etc.).
- **`TAB_GROUPS` expansion in [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts):**
  - Extend `social` group to include `social/campaigns`, `social/ideas`, `social/notifications`, `social/bio`, `social/landing-pages`, `social/qr-studio`, `social/feeds`, `social/listening` so `currentMenuItem()` continues highlighting `Bài đăng` cleanly.
  - Extend `vat` group to include `accounting/tax-calendar`, `vat`, `portal-invoices`, `accounting/fct`, `household`, `accounting/form-01-tndn`.
  - Extend `journal` group to include `journal`, `ledger`, `fixed-assets`, `budgets`, `accounting/month-end`, `accounting/risk-control`, `accounting/reports`, `accounting/costing`.
  - Extend `inbox` group to include `inbox`, `documents`, `vouchers`, `accounting/advances`, `accounting/recovery`.
- **`⌘K` Command Palette (`ALL_NAV` + `FIND_ITEMS`):** Add `find` labels in [packages/kernel-contract/src/screens.ts](../../packages/kernel-contract/src/screens.ts) for any moved setup routes that lack one (`social/channels`, `social/ideas`, `social/bio`, `social/feeds`, `social/listening`, `social/snippets`, `social/labels`) so typing `"kênh"`, `"tên miền"`, or `"email api"` in `⌘K` still jumps straight there in 1 keystroke.

---

## 4. Zero Dead Page Headers & Full-Width Workspace Container

### 4.1 Eliminating Dead Headers on Multi-Pane Workspaces

| Route | Current Top Chrome Above Content | Navigation v2 Change | Vertical Pixels Reclaimed (Desktop) |
| :--- | :--- | :--- | :--- |
| **CRM `Hộp thư`** (`/$slug/social/inbox`) | `GlobalTopBar` (`48px`) + `<header data-inbox-intro>` (`min-h-12`, `48px-56px`, holding `crm-inbox-top-nav`, `AvailabilityControl`, `Cài đặt hộp thư`) = **`96px-104px`** | Remove desktop (`>= xl`) full-width `<header data-inbox-intro>`. Render inline **`Hộp thư`** title + compact CRM quick-nav / expand-CRM-sidebar button at the top of **Col 1 (`InboxFacetRail`)**, and dock `AvailabilityControl` + `Cài đặt hộp thư` button cleanly in **Col 1 footer** (sticky bottom of `InboxFacetRail`, matching DingTalk's bottom-pinned settings pattern). Keep mobile (`< xl`) compact header intact (`data-reading=true` still hides it while reading a thread). | **`56px+`** (`8px` TopBar + `48px` dead header) |
| **Chat** (`/$slug/messenger`) | `GlobalTopBar` (`48px`), zero page title strip (`<h1 className="sr-only">`) | Switch container height to `calc(100dvh-var(--shell-topbar-h))`. | **`8px`** |
| **Vy** (`/$slug/vy`) | `GlobalTopBar` (`48px`), zero page title strip (per [vy-workspace-v2.md](./vy-workspace-v2.md)) | Switch container height to `calc(100dvh-var(--shell-topbar-h))`. | **`8px`** |
| **Calendar** (`/$slug/calendar`) | `GlobalTopBar` (`48px`) + functional calendar toolbar (`Today`, `< >`, range, `Day/Week/Month`, `Pin`) | Switch container height to `calc(100dvh-var(--shell-topbar-h))`; pin `Cài đặt Lịch` cleanly to foot of `CalendarSidebar`. | **`8px`** |

Note on **CRM `Hộp thư` subsidebar auto-collapse:** [sidebar-rail.ts](../../apps/app/src/lib/sidebar-rail.ts) already auto-hides the CRM secondary sidebar on `xl+` (`inboxSplitUp && isSocialInboxPath(pathname)` returns `false`) so the 3-pane Inbox (`210px` facets + `304-320px` list + `1fr` thread + optional CRM drawer) gets maximum horizontal width. Moving the CRM sibling jump links (`Hộp thư`, `Liên hệ`, `Cơ hội`, `Lịch hẹn`) into a compact `CRM` popover/switcher button at the top of `InboxFacetRail` preserves 1-click CRM navigation without sacrificing `48px` of vertical height across all three panes.

### 4.2 Three-Tier Content Container Width Matrix

Replace the binary `fullBleed ? 'max-w-none px-0 py-0' : 'max-w-6xl px-4 py-6 md:px-8 md:py-8'` rule in [apps/app/src/routes/org-layout.tsx](../../apps/app/src/routes/org-layout.tsx) with an explicit `resolveShellWidthMode(pathname)` helper in `apps/app/src/lib/project-nav-prefs.ts` (or `apps/app/src/lib/shell-layout.ts`):

| Width Tier | `<main>` Classes | Target Routes | Rationale |
| :--- | :--- | :--- | :--- |
| **`full-bleed`** | `max-w-none px-0 py-0` | Multi-pane / edge-to-edge interactive canvases managing internal scroll areas: `/$slug/vy`, `/$slug/messenger`, `/$slug/social/inbox`, `/$slug/calendar`, `/$slug/projects/$id`, `/$slug/notes`, `/$slug/my-work`, `/$slug/deals`, `/$slug/contacts/$contactId`, `/$slug/companies/$companyId` | Edge-to-edge split panes fill `100%` of viewport height and width cleanly. |
| **`fluid`** *(new default)* | `max-w-none px-4 py-4 md:px-6 md:py-4` | All data tables, lists, grids, boards, dashboards, and reports: `/$slug/overview`, `/$slug/tasks`, `/$slug/projects`, `/$slug/meetings`, `/$slug/contacts`, `/$slug/companies`, `/$slug/quotes`, `/$slug/orders`, `/$slug/orders/returns`, `/$slug/gift-cards`, `/$slug/affiliates`, `/$slug/feedback`, `/$slug/bookings`, `/$slug/social`, `/$slug/social/campaigns`, `/$slug/social/ideas`, `/$slug/social/notifications`, `/$slug/social/channels`, `/$slug/social/feeds`, `/$slug/social/listening`, `/$slug/ads`, `/$slug/ads/campaigns`, `/$slug/email`, `/$slug/reports`, `/$slug/accounting`, `/$slug/accounting/*`, `/$slug/inbox`, `/$slug/documents`, `/$slug/vouchers`, `/$slug/sales-invoices`, `/$slug/sales-invoices/recurring`, `/$slug/customers`, `/$slug/payment-reminders`, `/$slug/vendors`, `/$slug/bank`, `/$slug/vat`, `/$slug/portal-invoices`, `/$slug/household`, `/$slug/stock`, `/$slug/marketplace`, `/$slug/journal`, `/$slug/ledger`, `/$slug/fixed-assets`, `/$slug/budgets`, `/$slug/hr/employees`, `/$slug/hr/attendance`, `/$slug/hr/payroll`, `/$slug/hr/declarations`, `/$slug/hr/bank-templates`, `/$slug/hr/recruiting`, `/$slug/hr/my`, `/$slug/sign/envelopes`, `/$slug/sign/templates`, `/$slug/sign/bulk`, `/$slug/analytics`, `/$slug/agents`, `/$slug/ai-usage`, `/$slug/ai-connections` | Eliminates 30% wasted side gutters on `1440px+` and `1920px` displays; trims top padding from `32px` (`md:py-8`) to `16px` (`md:py-4`), reclaiming another `16px` above the fold! |
| **`readable`** | `<main>` stays `fluid` (`px-4 py-4 md:px-6 md:py-4`), while the screen wraps content in `SettingsFrame` (`max-w-4xl`) or `PageCanvas variant="narrow"` (`max-w-4xl`) / `variant="readable"` (`max-w-5xl`) | Narrow forms, single-column settings, single-document editors, and long-form pages: `/$slug/settings/*`, `/$slug/audit`, `/$slug/personal-data`, `/$slug/notifications`, `/$slug/guide`, `/$slug/social/new`, `/$slug/social/$id`, `/$slug/social/bio`, `/$slug/social/import`, `/$slug/contacts/import`, `/$slug/companies/import`, `/$slug/inbox/$id`, `/$slug/intake`, `/$slug/sign/verify`, `/$slug/sign/settings`, `/$slug/sign/envelopes/$id`, `/$slug/meetings/$id`, `/$slug/meetings/record`, `/$slug/tasks/$id` | Keeps forms, settings cards, and reading lines at comfortable `65-80ch` / `896px-1024px` measure without artificially boxing data tables. |

Also update [RoutePendingSkeleton](../../apps/app/src/components/route-pending-skeleton.tsx) to drop hardcoded `max-w-6xl` in favor of `max-w-none px-4 py-4 md:px-6 md:py-4` (matching `fluid` routes) so route transitions cause zero horizontal skeleton snap.

---

## 5. `Workplace / Tất cả ứng dụng` Launcher & Personal AppRail Pin/Unpin

### 5.1 Separating Org Module Toggles from Personal Rail Preferences

Ludy keeps three distinct, non-overlapping layers of customization:
1. **Org-level module enablement (`/$slug/settings/apps`, ADR-0053):** Owners/admins turn technical modules on or off for the whole organization (`orpc.org.setApp`). Turning a module off removes its screens and routes for everyone.
2. **Sub-app route shortcuts (`apps/app/src/lib/app-rail-pins.ts`, `#12161`):** Any member pins specific sub-app pages (such as `/$slug/calendar`, `/$slug/tasks`, `/$slug/deals`) into the `Đã ghim` section above the Apps list, synced via `orpc.navPrefs.get/set`. Unchanged by Navigation v2.
3. **Personal `AppRail` App Pin/Unpin + `Workplace` Launcher (Slice 3):** Any member chooses which of the org's installed top-level Apps (`AppId`) appear pinned directly on their personal `AppRail` vs stay neatly tucked inside **`Workplace / Tất cả ứng dụng`**.

### 5.2 Launcher Trigger & Categorized Grid UX

- **Entry on `AppRail`:** Render a dedicated `Ứng dụng` (`Workplace`, grid icon, `data-testid="rail-workplace-trigger"`) button immediately below the visible Apps list in desktop `AppRail` (and in mobile `NavDrawer`).
- **Desktop presentation:** Opens a clean, fast `Popover` (`side="right" align="start"`, `w-[520px] max-w-[calc(100vw-6rem)] max-h-[min(640px,80dvh)] overflow-y-auto`, `data-testid="workplace-launcher-popover"`) so users launch or pin/unpin apps without leaving their current page. On mobile (`< md`), opens as a full-height `Sheet` (`data-testid="workplace-launcher-sheet"`) with `>= 44px` tap targets.
- **Header:** Compact search filter input (`Tìm ứng dụng...`, Vietnamese diacritic-insensitive) + optional `Đặt lại mặc định` button when custom order or unpinned apps exist.
- **4 Categorized SME Groups:**

| Category (vi / en) | Apps Included | Notes |
| :--- | :--- | :--- |
| **Giao tiếp & Cộng tác** (`Collaboration`) | `Chat` (`messenger`), `Teamwork` (`teamwork`), plus optional 1-click pin chip for `Lịch` (`/$slug/calendar`) | Shows only apps installed & visible to the user's role. |
| **Kinh doanh & Khách hàng** (`Growth & Revenue`) | `CRM` (`crm`), `Marketing` (`marketing`) | Shows live attention dot/badge count when present. |
| **Vận hành & Tài chính** (`Finance & Operations`) | `Finance` (`finance`), `HRM` (`hr`), `eSign` (`sign`) | `HRM` hidden for viewers; members see `Cổng nhân viên` description. |
| **Thông minh & Phân tích** (`AI & Intelligence`) | `Ludy AI` (`ai`), `Analytics` (`analytics`) | `Vy` stays permanently pinned at top of `AppRail` and is never unpinnable. |

- **Per-App Card Anatomy:**
  - Click card body -> navigate to `app.home` and close the launcher.
  - Top-right Pin/Unpin toggle button (`data-testid="workplace-pin-toggle-<appId>"`, `aria-pressed={isPinned}`, `aria-label="Ghim <app> lên thanh trái"` / `"Bỏ ghim <app> khỏi thanh trái"`).
  - Unpinning an app removes it immediately from the personal `AppRail` while keeping it 1 click away inside `Workplace` and `⌘K`.
  - **Active unpinned app orientation rule:** If the user navigates to an unpinned app (via `Workplace`, `⌘K`, or deep link), `AppRail` renders that single active app temporarily in a subtle dashed/active transient slot above `Ứng dụng` (with right-click / context action `Ghim lên thanh trái`) so the user always sees where they are. Leaving that app removes the transient slot cleanly.
- **Footer link (owners/admins only):** Compact footer link `Quản lý ứng dụng tổ chức ->` pointing to `/$slug/settings/apps` so admins can enable/disable org modules without confusing personal rail pins with org module toggles.

### 5.3 Persistence, Drag-to-Reorder Integration & Zero-CLS (`#13280`)

Extend [apps/app/src/lib/app-rail-prefs.ts](../../apps/app/src/lib/app-rail-prefs.ts) and [apps/app/src/lib/shell-cache.ts](../../apps/app/src/lib/shell-cache.ts):

1. **Store unpinned (hidden) `AppId[]` per org:**
   - Storage key: `APP_RAIL_HIDDEN_STORAGE_PREFIX = 'ludy-app-rail-hidden:'` (`ludy-app-rail-hidden:<encodedSlug>`), validated strictly against `VALID_APP_IDS` (`APP_ORDER`), zero PII stored.
   - **Why store unpinned IDs instead of pinned IDs:**
     - Zero migration for existing users: every installed app remains visible on day 1.
     - When an admin later enables a new org module (e.g., `Analytics` or `eSign`), it automatically appears on the user's `AppRail` without getting silently hidden by a stale whitelist.
2. **Seamless integration with Batch 102 drag-to-reorder (`useAppRailOrder`):**
   - `AppRail` filters `orderedApps` by `!hiddenSet.has(app.id)` (plus the active unpinned app if currently viewing it).
   - Dragging or keyboard-reordering (`Alt+ArrowUp`/`Alt+ArrowDown`) calls `mergeVisibleAppRailOrder(savedOrder, nextVisibleIds)`, which already preserves the relative saved positions of temporarily hidden apps when they are re-pinned later!
   - Also expose `Bỏ ghim khỏi thanh trái` inside `AppRailItem`'s existing right-click context menu (`data-testid="rail-app-unpin-<appId>"`) right next to `Di chuyển lên`, `Di chuyển xuống`, and `Đặt lại thứ tự mặc định`.
3. **Synchronous zero-CLS hydration & logout hygiene:**
   - Expose `useAppRailHidden(orgKey)` via `useSyncExternalStore` (matching `useAppRailOrder`) with cross-tab `storage` event sync and private-mode memory fallback.
   - Call `resetAppRailHidden()` inside `clearShellChromeCache()` in [apps/app/src/lib/shell-cache.ts](../../apps/app/src/lib/shell-cache.ts) so signing out or switching authenticated users (`reconcileShellCacheUser`) wipes personal rail preferences completely.
   - Zero DB migration required for Slice 3; optional cross-device Postgres sync (`member_nav_prefs.hidden_app_ids`) can follow as a P3 enhancement if requested.

---

## 6. Incremental Implementation Slices & Verification Plan

Deliver via three focused, independently testable PRs targeting `dev` (zero DB migrations across all 3 slices; zero protected-path backend changes):

### Slice 1: Slim DingTalk TopBar (`40px`) + AppRail Bottom Cluster + Zero-Dead-Header CRM Inbox + Fluid Workspace Container

- **Scope:**
  1. Introduce `--shell-topbar-h` CSS token (`2.5rem` on `md+`, `3.75rem` on `< md`) and update all 12 coupled routes/components listed in §2.1.
  2. Slim [GlobalTopBar](../../apps/app/src/components/global-top-bar.tsx) to `h-10` (`40px`), keeping Logo + `[` toggle (left), centered `⌘K` search (`h-7`), and right conditional compact `AI meter` pill (warn/stop) + slim icon-only `Vy` trigger (non-`/vy`) + `+` Quick Create + Notifications bell (`topbar-notifications-link`, restored to top-right per 2026-12-28 owner decision `#13345`).
  3. Move `AccountPopover` (`variant="rail"` with `#13280` zero-CLS fixed-size skeleton) into the bottom utility cluster of desktop [AppRail](../../apps/app/src/components/app-rail.tsx) alongside `rail-settings-link` and expand/collapse toggle (Notifications bell returned to `GlobalTopBar` top-right in `#13345`).
  4. Keep `DESKTOP_SUB_SIDEBAR_WIDTH_CLASS = 'w-56'` (`224px`) and make `NavItemPinMenu` desktop trigger overlay on hover/focus so labels never lose `24px` of resting width.
  5. Remove desktop (`>= xl`) `<header data-inbox-intro>` from [SocialInboxPage](../../apps/app/src/routes/social-inbox.tsx) and move `Hộp thư` title, compact CRM quick-switcher, `AvailabilityControl`, and `Cài đặt hộp thư` cleanly into `InboxFacetRail` ([conversation-inbox-screen.tsx](../../apps/app/src/components/conversation-inbox-screen.tsx)).
  6. Upgrade [OrgLayout](../../apps/app/src/routes/org-layout.tsx) `<main>` and [RoutePendingSkeleton](../../apps/app/src/components/route-pending-skeleton.tsx) to the 3-tier width system (`full-bleed` / `fluid` `px-6 py-4` / `readable` `max-w-4xl` via `SettingsFrame` & `PageCanvas`).
- **Primary Files Touched:** `apps/app/src/index.css`, `apps/app/src/routes/org-layout.tsx`, `apps/app/src/components/global-top-bar.tsx`, `apps/app/src/components/app-rail.tsx`, `apps/app/src/components/app-nav.tsx`, `apps/app/src/components/route-pending-skeleton.tsx`, `apps/app/src/routes/social-inbox.tsx`, `apps/app/src/components/conversation-inbox-screen.tsx`, `apps/app/src/lib/project-nav-prefs.ts`, `apps/app/src/lib/sidebar-rail.ts`, plus the remaining `--shell-topbar-h` height files in §2.1.
- **Visual QA:** `1440px` (`Hộp thư`, `Bài đăng`, `Chứng từ`, `Vy`, `Calendar`, `Settings`) + `1280x768` (verify bottom cluster fits cleanly above fold) + `375px` (`PhoneHeader` + `NavDrawer`, zero horizontal overflow, `>= 44px` touch targets), light & dark mode.

### Slice 2: Flat Subsidebars + Horizontal In-Page Tabs (`RouteTabStrip`) + Bottom-Pinned `Cài đặt <App>`

- **Scope:**
  1. Add shared `RouteTabStrip` (`apps/app/src/components/route-tab-strip.tsx`) and expand `TAB_GROUPS` in [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts) + `FIND_ITEMS` in [packages/kernel-contract/src/screens.ts](../../packages/kernel-contract/src/screens.ts).
  2. Flatten Marketing, CRM, Finance, HRM, eSign, and Ludy AI subsidebars in [apps/app/src/components/app-nav.tsx](../../apps/app/src/components/app-nav.tsx): remove static `AppSidebarTree` expansions (`engage:inbox`, `engage:contacts`, `engage:social`, `engage:ads`, `engage:email`, `finance:*`, `hr:payroll`) and eSign's 6 duplicated `Lối tắt trạng thái` rows.
  3. Keep Teamwork's dynamic object lists (active Projects, personal Lists, Notebooks) collapsed by default when inactive and capped at 6 visible rows + `Xem tất cả`; keep eSign user `Thư mục` collapsible.
  4. Add consistent bottom-pinned **`Cài đặt <App>`** footers across Marketing, CRM, Finance, HRM (managers), Teamwork, Calendar (`CalendarSidebar`), eSign, and Ludy AI (`Kết nối AI & MCP`).
  5. Suppress the redundant 1-item desktop secondary sidebar when an app has `<= 1` visible primary item and no dynamic working-memory sidebar (`Analytics`, and `HRM` for non-manager members).
  6. Update [apps/app/src/routes/email.tsx](../../apps/app/src/routes/email.tsx) top-level tabs (`Chiến dịch`, `Đối tượng & Danh bạ`, `Mẫu thư`, `Biểu mẫu & Chủ đề`) so every daily Email workflow is 1 click away horizontally while `Tên miền gửi`, `Nhật ký gửi`, and `Email API` stay accessible both via `Cài đặt Marketing` and their existing `?tab=` deep links.
- **Primary Files Touched:** `packages/kernel-contract/src/screens.ts`, `apps/app/src/lib/apps.ts`, `apps/app/src/lib/sidebar-rail.ts`, `apps/app/src/components/route-tab-strip.tsx` (new), `apps/app/src/components/app-nav.tsx`, `apps/app/src/components/calendar/calendar-sidebar.tsx`, `apps/app/src/routes/social.tsx`, `apps/app/src/routes/email.tsx`, `apps/app/src/routes/ads.tsx`, `apps/app/src/routes/hr-payroll.tsx`, `apps/app/src/i18n/messages/vi.ts`, `apps/app/src/i18n/messages/en.ts`.
- **Visual QA:** `1440px` and `375px` across all 9 Apps verifying <= 6 flat items per app, zero label truncation (`Email Marketing` fully readable), working horizontal tabs, and bottom-pinned `Cài đặt <App>` footer.

### Slice 3: `Workplace / Tất cả ứng dụng` Categorized Launcher + AppRail Pin/Unpin

- **Scope:**
  1. Add `APP_RAIL_HIDDEN_STORAGE_PREFIX`, `useAppRailHidden`, `toggleAppRailHidden`, and `resetAppRailHidden` to [apps/app/src/lib/app-rail-prefs.ts](../../apps/app/src/lib/app-rail-prefs.ts) and wire `resetAppRailHidden()` into `clearShellChromeCache()` in [apps/app/src/lib/shell-cache.ts](../../apps/app/src/lib/shell-cache.ts).
  2. Build `WorkplaceLauncher` (`apps/app/src/components/workplace-launcher.tsx`): 4-category SME app grid, instant Vietnamese/English filter, 1-click launch, per-app Pin/Unpin toggle (`aria-pressed`), transient active-app rail slot when opening an unpinned app, and admin-only footer link to `/$slug/settings/apps`.
  3. Wire `rail-workplace-trigger` into desktop `AppRail` and mobile `NavDrawer`, plus add `Bỏ ghim khỏi thanh trái` to `AppRailItem`'s right-click context menu.
- **Primary Files Touched:** `apps/app/src/lib/app-rail-prefs.ts`, `apps/app/src/lib/shell-cache.ts`, `apps/app/src/components/workplace-launcher.tsx` (new), `apps/app/src/components/app-rail.tsx`, `apps/app/src/routes/org-layout.tsx`, `apps/app/src/i18n/messages/vi.ts`, `apps/app/src/i18n/messages/en.ts`.
- **Visual QA:** `1440px` (Popover launcher, pin/unpin + drag-to-reorder persistence across reload, zero CLS, active unpinned app transient slot) + `375px` (Sheet launcher, `>= 44px` targets).

---

## 7. E2E & Unit Test Compatibility Plan

An audit of `apps/app/test/` and `e2e/tests/` identifies every existing test affected by selector moves or flattened subsidebars so each slice updates tests cleanly in the same PR (zero flaky selectors):

### 7.1 Preserved Selectors (Zero Changes Required in 25+ Unrelated E2E Specs)

- `data-testid="rail-settings-link"` (used by 26+ E2E specs including `auth.spec.ts`, `org-apps.spec.ts`, `inbox.spec.ts`, `customers.spec.ts`, `hr-departments.spec.ts`, `sign-slice6.spec.ts`): stays in desktop `AppRail` bottom cluster and mobile `NavDrawer`.
- `data-testid="account-menu-trigger"` and `data-testid="account-popover"`: stay identical, simply mounted inside `AppRail` bottom cluster on desktop instead of `GlobalTopBar`.
- `data-testid="global-top-bar"`, `data-testid="topbar-home-link"`, `data-testid="sidebar-toggle-btn"`, `data-testid="topbar-search-btn"`, `data-testid="shell-quick-capture-btn"`, `data-testid="topbar-notifications-link"`, `data-testid="topbar-notifications-badge"`, `data-testid="topbar-ai-meter"`, `data-testid="topbar-vy-btn"`: preserved in `GlobalTopBar` (Notifications bell restored to top-right per 2026-12-28 owner decision `#13345`).
- `data-testid="rail-apps-list"`, `data-testid="rail-app-link-<id>"`, `data-testid="rail-vy-link"`, `data-testid="rail-pinned-section"`: preserved in `AppRail`.

### 7.2 Relocated / Updated Selectors by Slice

| Slice | Affected Test Files | Required Update |
| :--- | :--- | :--- |
| **Slice 1 (+ `#13345`)** | `e2e/tests/layout.spec.ts`, `e2e/tests/shell-home-regression.spec.ts`, `e2e/tests/layout-a11y-data.spec.ts`, `apps/app/test/global-top-bar.test.tsx`, `apps/app/test/app-rail.test.tsx`, `apps/app/test/vy-fullpage-nav.test.tsx`, `apps/app/test/shell-3588.test.tsx` | Assert `global-top-bar` height is `40px` (`h-10`); keep `topbar-notifications-link` / `topbar-notifications-badge` in `GlobalTopBar` top-right next to `+` (owner decision 2026-12-28, `#13345`) and assert `rail-notifications-link` is absent from `AppRail`; keep `account-menu-trigger` parent in `AppRail` bottom footer; keep horizontal/vertical zero-shift stability assertions intact. |
| **Slice 1** | `apps/app/test/social-inbox-crm-top-nav.test.tsx` | Update assertions from full-width `<header data-inbox-intro>` to inline `InboxFacetRail` header + bottom-pinned availability/settings controls (`>= xl`), keeping mobile (`< xl`) compact header checks. |
| **Slice 2** | `e2e/tests/email-campaigns.spec.ts`, `e2e/tests/engage-fold.spec.ts`, `apps/app/test/engage-sidebar-tree.test.tsx`, `apps/app/test/nav-more-group.test.tsx`, `apps/app/test/module-screens.test.ts` | Replace retired `sidebar-engage-email-*` / `sidebar-engage-social-*` / `sidebar-finance-*-toggle` clicks with the new horizontal `RouteTabStrip` / in-page `Email` tabs and bottom-pinned `Cài đặt <App>` footer links (`data-testid="sidebar-app-settings-link"` / `data-testid="sidebar-marketing-settings-trigger"`); add flat-depth regression tests ensuring zero auto-expanded static trees and verifying `currentMenuItem()` + `TAB_GROUPS` parity. |
| **Slice 3** | `apps/app/test/app-rail.test.tsx`, new `apps/app/test/workplace-launcher.test.tsx`, `apps/app/test/shell-cache.test.ts` (or equivalent), `e2e/tests/layout.spec.ts` | Add unit + E2E coverage for `rail-workplace-trigger`, category rendering, pin/unpin + drag-to-reorder persistence, transient active unpinned app slot, logout/user-switch wipe in `shell-cache.ts`, and `>= 44px` mobile sheet targets. |

---

## 8. Guardrails & Six-Pillar Review Checklist

Every PR across Slices 1, 2, and 3 must satisfy all six pillars of [AGENTS.md](../../AGENTS.md):

1. **Correctness:** Every existing route URL, deep link, `?tab=` query, `currentMenuItem()` highlight, and `⌘K` search entry remains 100% functional after flattening. Zero broken navigation for solo vs team orgs (`ORG_KIND_APPS_OFF`) or Global vs VN localization packs (`VN_ONLY_SHELL_ROUTES`).
2. **Security & Authorization:** Role visibility (`manager`, `hrMember`, `showAiConnections`, `viewer`) is enforced identically in flat subsidebars, `RouteTabStrip`, bottom-pinned `Cài đặt <App>` links, and `WorkplaceLauncher`. Personal `AppRail` pin/unpin never exposes or mutates org-disabled modules, and `clearShellChromeCache()` wipes all local rail keys on logout/user-switch.
3. **Tenancy:** Per-org `AppRail` order and hidden-app keys are scoped cleanly per org and store only allowlisted `AppId` strings (zero PII, emails, names, or business records in `localStorage`). Switching orgs resets transient shell state synchronously.
4. **Money:** Not applicable to navigation chrome (zero monetary math or ledger mutations).
5. **Performance & Zero CLS (`#13280`):**
   - Fixed-dimension placeholders on `GlobalTopBar` (`topbar-quick-create-slot`) and `AppRail` bottom cluster (`account-menu-skeleton`) guarantee `CLS = 0` while `me.get` / `org.apps` resolve.
   - `RoutePendingSkeleton` width matches `fluid` routes to prevent skeleton-to-content horizontal jump.
   - `WorkplaceLauncher` popover renders zero network queries of its own (reads already-loaded `apps` and `badges` props from `OrgLayout`).
   - All transitions use CSS GPU-composited `transform`/`opacity` with `motion-reduce:transition-none`.
6. **Accessibility (WCAG 2.2 AA):**
   - Full keyboard roving focus (`ArrowUp`/`ArrowDown`/`Home`/`End`) spans all `AppRail` items including `Workplace`, Settings, and Account Avatar; `Escape` restores focus to the opener on every popover/sheet.
   - Every icon-only button carries an explicit `aria-label` and `Tooltip`; badges include screen-reader counts (`Thông báo (3)`).
   - Mobile `PhoneHeader`, `NavDrawer`, `RouteTabStrip`, and `WorkplaceLauncher` Sheet enforce `>= 44px` touch targets (`min-h-11 min-w-11`) and zero horizontal overflow at `360px` / `375px`.
   - Vietnamese labels with full diacritics (`vi.ts`) and full English parity (`en.ts`) verified by `i18n-copy-ratchet.mjs`.
