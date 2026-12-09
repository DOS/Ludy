# Cross-App UI/UX & Design-System Audit (2026-12)

- **Date:** 2026-12-09
- **Commissioned by:** Owner JOY
- **Baseline:** `origin/dev` (`68cbdc3ef8`), `DESIGN.md` v4.5
- **Scope:** Full read-only audit of **686** non-test UI source files (`packages/ui/src`: 34, `apps/app/src/routes`: 133, `apps/app/src/components`: 519), **30,781** Vietnamese i18n keys (`apps/app/src/i18n/messages/vi.ts`, 2.50 MB / 1,266,542 chars; `en.ts`, 2.13 MB / 1,304,374 chars), and all 8 functional areas.
- **Executive Vietnamese report for owner JOY:** [ui-ux-cross-app-audit-2026-12.vi.md](ui-ux-cross-app-audit-2026-12.vi.md)
- **Design system reference:** [DESIGN.md](../../DESIGN.md)

---

## 1. Executive Diagnosis

Owner JOY's three observations are confirmed quantitatively across the entire codebase, with an important architectural root cause that explains why the app feels fragmented despite high atomic adoption:

1. **The missing layer is the Composite Pattern Layer, not basic atoms.**
   At the low-level atom layer (`Button`, `Input`, `NativeSelect`, `Textarea`, `Table`), `apps/app` adopts `@ludy/ui` at **93.0%** (5,549 `@ludy/ui` atomic usages vs. 417 raw HTML `<button>`, `<input>`, `<select>`, `<textarea>`, and `<table>` elements). Yet screens still look hand-coded separately because **`packages/ui/src/components/` stops at 22 raw shadcn primitives** (plus 7 fragmented icon files). It lacks `Tooltip`, `InfoPopover`, `StatCard`, `FilterBar`, `CopyField`, `AppSidebarTree`, `EntityHeaderBar`, `DisclosureCard`, `RadioGroup`, `Avatar`, `Kbd`, and `Separator`. As a result, feature teams re-invented those exact patterns dozens of times with divergent spacing, borders (`ring-1` vs. `border`), radii (`rounded-md` / `lg` / `xl`), heading sizes (`text-sm` to `text-2xl`), and native `title="..."` crutches (**716 occurrences across 262 files**).
2. **Severe text sprawl ("specification prose in the UI") affects every single app.**
   `vi.ts` contains **30,781 keys totaling 1,266,542 characters**: **3,875 strings exceed 80 chars** (12.6%), **976 exceed 140 chars**, **342 exceed 200 chars**, and **81 exceed 300 chars**. Because there is no `InfoPopover` or help-drawer pattern, legal citations (TT133, TT99, TT152, ND68, ND123, BLLD 2019), AI safety boilerplate, OAuth/MCP scopes (up to **1,475 chars** in one string), and developer caveats are rendered permanently inline as muted paragraphs (`social-post.tsx`: 82 muted `<p>`, `proposal-detail.tsx`: 79, `sales-invoices.tsx`: 37, `household.tsx`: 33, `hr-payroll.tsx`: 32). Worse, **6 live Vietnamese strings leak internal GitHub issue numbers (`#2520`, `#2535`)**, and multiple HR/Engage/Projects strings leak internal engineering terms (`decimal.js`, `SubjectVault`, `Stage 8A`, `Haversine`, `SQL`, `SHA-256`, `R2`, `Tang 1/2`, `tac tu AI`).
3. **Navigation and information architecture split into two incompatible worlds.**
   `apps/app/src/components/app-nav.tsx` (1,424 lines) hardcodes 6 copy-pasted collapsible trees for Teamwork and Engage while Finance, HR, eSign, Ludy AI, and Settings remain flat lists. Meanwhile, `my-work.tsx` and `notes.tsx` render a **second duplicate sidebar inside the page**, `hr-employees.tsx` stacks **19 vertical panels** (and `hr-my.tsx` stacks **24 cards**) because HR has no sub-nav, `accounting-overview.tsx` stacks **15 vertical sections**, `meeting-detail.tsx` stacks **25 to 33 cards**, and Ludy AI opens a **208px sidebar for a single link**. Conversely, **Cong tac / Projects** (`projects.tsx` + `app-nav.tsx`) proves that Ludy already has a strong modern SaaS pattern (nested collapsible sidebar tree + sticky 1-line `EntityHeaderBar` with inline tabs, filter popover, and overflow menu) ready to be cleaned up and generalized across all 6 apps.

---

## 2. Quantitative Audit Evidence

### 2.1 Raw HTML Primitives vs. `@ludy/ui` Adoption Across All 8 Areas

Counts cover all **686 non-test source files** (`packages/ui/src` wrappers are counted in Area 0 file totals, while raw HTML counts exclude `packages/ui/src` where native element wrapping is intentional).

| Area | Files (R/C/UI) | Raw `<button>` | Raw `<input>` | Raw `<select>` | Raw `<textarea>` | Raw `<table>` | Raw `<details>` | Raw `<dialog>` | `@ui` Button | `@ui` Input | `@ui` Select | `@ui` Textarea | `@ui` Table+DT | Raw Ratio (5 core) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **0. Design System & Shell** | 74 (12/28/34) | 27 | 8 | 0 | 0 | 0 | 2 | 2 | 60 | 8 | 6 | 0 | 6 | 30.4% |
| **1. Overview & My Work** | 23 (5/18/0) | 13 | 0 | 0 | 0 | 0 | 0 | 0 | 142 | 14 | 16 | 2 | 1 | 6.9% |
| **2. Cong tac (Teamwork)** | 136 (11/125/0) | 89 | 14 | 2 | 0 | 9 | 0 | 0 | 788 | 185 | 211 | 68 | 6 | 8.3% |
| **3. Tai chinh (Finance)** | 123 (45/78/0) | 17 | 7 | 0 | 0 | 15 | 13 | 0 | 500 | 159 | 127 | 9 | 83 | 4.3% |
| **4. Ludy Engage** | 172 (29/143/0) | 49 | 34 | 1 | 1 | 11 | 11 | 1 | 727 | 210 | 151 | 57 | 11 | 7.7% |
| **5. Nhan su (HR)** | 65 (9/56/0) | 4 | 53 | 0 | 0 | 15 | 1 | 0 | 564 | 332 | 185 | 33 | 45 | 5.8% |
| **6. eSign** | 62 (9/53/0) | 23 | 17 | 1 | 0 | 2 | 2 | 0 | 417 | 176 | 54 | 24 | 5 | 6.0% |
| **7. Ludy AI & Settings** | 31 (13/18/0) | 3 | 2 | 0 | 0 | 0 | 5 | 0 | 110 | 23 | 28 | 1 | 5 | 2.9% |
| **TOTAL** | **686** | **225** | **135** | **4** | **1** | **52** | **34** | **3** | **3,308** | **1,107** | **778** | **194** | **162** | **7.0%** |

**Raw `<input>` type breakdown (135 total):**
- **80 raw `<input type="checkbox">`** bypassing `@ludy/ui/components/checkbox`: **48 in HR**, **19 in Engage**, 6 in Cong tac, 4 in eSign, 1 each in Shell, Finance, Settings.
- **17 raw `<input type="radio">`** (no `@ludy/ui` `RadioGroup` exists): 5 Cong tac, 3 Shell, 2 each in Finance, Engage, HR, eSign, 1 Settings.
- **29 `<input type="file">`** (mostly hidden file pickers, though several lack a unified dropzone/file-button wrapper): 10 eSign, 9 Engage, 4 Finance, 3 Cong tac, 2 HR, 1 Shell.
- **9 remaining raw inputs** (`text`, `color`, `range`, `date/num`): 4 Engage (`color`/`range`), 3 Shell, 1 HR, 1 eSign (`color`).

### 2.2 Copy Bloat Metrics (`apps/app/src/i18n/messages/vi.ts`)

| Area | Total Keys | Total Chars | Avg Len | > 80 chars | > 140 chars | > 200 chars | > 300 chars | Hint/Desc Keys | Hint Avg Len | Subtitle Keys | Subtitle Avg Len |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **0. Design System & Shell*** | 6,001 | 328,878 | 54.8 | 894 | 137 | 49 | 12 | 307 | 59.2 | 11 | 143.1 |
| *0a. Shell UI (excl. kernelErrors)* | *3,692* | *179,792* | *48.7* | *377* | *72* | *-* | *-* | *-* | *-* | *-* | *-* |
| *0b. `kernelErrors` catalog* | *2,309* | *149,086* | *64.6* | *517* | *65* | *-* | *-* | *-* | *-* | *-* | *-* |
| **1. Overview & My Work** | 1,087 | 47,433 | 43.6 | 158 | 53 | 22 | 8 | 413 | 58.4 | 7 | 93.3 |
| **2. Cong tac (Teamwork)** | 5,397 | 191,727 | 35.5 | 565 | 102 | 33 | 8 | 1,070 | 44.5 | 20 | 105.1 |
| **3. Tai chinh (Finance)** | 5,058 | 229,223 | 45.3 | 861 | 321 | 115 | 22 | 497 | 81.7 | 72 | **164.7** |
| **4. Ludy Engage** | 5,772 | 225,212 | 39.0 | 751 | 244 | 86 | 23 | 540 | 66.0 | 33 | 110.2 |
| **5. Nhan su (HR)** | 4,146 | 127,631 | 30.8 | 300 | 63 | 14 | 2 | 376 | 56.2 | 69 | 117.0 |
| **6. eSign** | 2,461 | 83,536 | 33.9 | 233 | 18 | 4 | 1 | 196 | 49.4 | 19 | 98.2 |
| **7. Ludy AI & Settings** | 859 | 32,902 | 38.3 | 113 | 38 | 19 | 5 | 63 | **94.1** | 13 | **155.3** |
| **TOTAL (`vi.ts`)** | **30,781** | **1,266,542** | **41.1** | **3,875** | **976** | **342** | **81** | **3,462** | **59.7** | **244** | **132.5** |

*\*`en.ts` has identical key count (30,781) and 1,304,374 total chars. Hint/Desc keys match semantic prose suffixes (`hint`, `desc`, `description`, `subtitle`, `intro`, `help`, `note`, `explain`, `summary`, `guide`, `empty`, `warning`, `notice`, `disclaimer`, `disclosure`).*

### 2.3 Top 20 Longest / Noisiest Visible UI Copy Blocks (`vi.ts`, excluding `kernelErrors`/`legal`/`privacy`)

| # | Chars | `vi.ts` Key | Rendered In (`file:line`) | Noise Pattern |
| :---: | :---: | :--- | :--- | :--- |
| 1 | **1,475** | `oauthConsent.scope.engage` | `routes/oauth-consent.tsx:18` | 15-clause OAuth wall-of-text instead of scannable bullet permissions |
| 2 | **753** | `oauthConsent.scope.engageReads` | `routes/oauth-consent.tsx:127` | Unformatted 1-paragraph list of 9 read surfaces |
| 3 | **673** | `oauthConsent.scope.readWriteOn` | `routes/oauth-consent.tsx:122` | Duplicated data-export disclaimer repeated across 4 scope keys |
| 4 | **621** | `workingHours.externalReadEventsHintMicrosoft` | `routes/calendar-connections.tsx:163` | 4-sentence legal disclosure under a single toggle switch |
| 5 | **586** | `oauthConsent.scope.read` | `routes/oauth-consent.tsx:122` | Identical 586-char wall duplicated verbatim in #6 |
| 6 | **586** | `orgMcpGrants.pairing.dataRead` | `components/org-mcp-grants.tsx:106` | Duplicate of #5, stacked directly above #10 (>1,100 chars) |
| 7 | **549** | `financeOverview.unusual.threshold` | `routes/unusual-entries-card.tsx:135` | Inline accounting formula specification on Overview card |
| 8 | **539** | `hrPayroll.bankFileHint` | `routes/hr-payroll.tsx:848` | 6-sentence bank-export manual printed inline |
| 9 | **537** | `social.channelAccess.hint` | `components/social-channel-access.tsx` | 5-sentence RBAC edge-case matrix under a channel setting |
| 10 | **517** | `orgMcpGrants.pairing.dataEngage` | `components/org-mcp-grants.tsx:108` | Stacked immediately after #6 in MCP pairing dialog |
| 11 | **515** | `meetings.platform.settings.teamsNote` | `components/meeting-platforms.tsx:195` | 4-sentence Microsoft 365 IT admin guide inline |
| 12 | **512** | `bookings.prepSetting.hint` | `components/booking-prep-setting.tsx:42` | Detailed AI data-boundary essay beside one toggle |
| 13 | **490** | `notifications.weeklyNotice.hint` | `components/weekly-notice-setting.tsx` | Full enumeration of weekly digest metrics under a switch |
| 14 | **479** | `ads.change.campaignLaunchHeldDetail` | `components/ads-*.tsx` | 4-sentence server-flag & hold-budget explanation |
| 15 | **475** | `vat.payment.hint` | `routes/vat.tsx:190` | 5M/20M VND statutory cutoff law printed above VAT table |
| 16 | **465** | `oauthConsent.scope.draft` | `routes/oauth-consent.tsx:17` | Exhaustive negative list ("khong duyet, khong dat lich, khong xoa...") |
| 17 | **460** | `ads.write.platformNote` | `components/ads-write.tsx` | Meta Business Integrations OAuth revocation manual |
| 18 | **458** | `personalData.meetingTextHint` | `routes/personal-data.tsx:549` | 24h notice + derived-copy deletion mechanics inline |
| 19 | **448** | `stock.counts.hint` | `components/stock-counts.tsx` | Accounts 632 / 1381 / 3381 debit/credit tutorial inline |
| 20 | **441** | `social.import.howToMedia` | `routes/social-import.tsx:193` | Stacked right after `howTo` (282 chars = 723 chars total) |

**Top 10 longest `PageHeader` subtitles (every single one exceeds a 75-char budget by 1.8x to 4.0x):**
1. `ads.campaigns.subtitle` (**302 chars**, `routes/ads-campaigns.tsx:139`)
2. `marketplaceBalance.subtitle` (**176 chars**, `routes/marketplace-balance.tsx`)
3. `hrDeclarations.subtitle` (**176 chars**, `routes/hr-declarations.tsx:274`)
4. `documents.subtitle` (**170 chars**, `routes/documents.tsx`)
5. `household.subtitle` (**162 chars**, `routes/household.tsx`)
6. `ledger.subtitle` (**153 chars**, `routes/ledger.tsx`)
7. `vat.subtitle` (**148 chars**, `routes/vat.tsx`)
8. `hrBankTemplates.subtitle` (**139 chars**, `routes/hr-bank-templates.tsx`)
9. `vouchers.subtitle` (**137 chars**, `routes/vouchers.tsx`)
10. `meetings.record.subtitle` (**136 chars**, `routes/meeting-record.tsx`)

**Top files by inline muted/subtle `<p>` wall-of-text count:** `routes/social-post.tsx` (**82**), `components/proposal-detail.tsx` (**79**), `routes/sales-invoices.tsx` (**37**), `routes/household.tsx` (**33**), `routes/hr-payroll.tsx` (**32**), `routes/payment-reminders.tsx` (**24**), `routes/ads.tsx` (**24**), `components/project-automation-studio.tsx` (**23**), `routes/vat.tsx` (**23**), `routes/bank-feeds.tsx` (**21**).

### 2.4 Critical Copy Leaks, Policy Violations & Terminology Drift

1. **6 internal GitHub issue numbers leaked into live Vietnamese UI (`vi.ts`):**
   - `hrEmployees.jobLoss.lyNoExcess` (`vi.ts:4565`): `...(chờ kế toán xác nhận #2535).`
   - `hrEmployees.overtimeQueue.subtitle` (`vi.ts:4705`): `...Chờ kế toán xác nhận #2535).`
   - `hrMy.overtime.commentaryNote` (`vi.ts:6309`): `...(#2535).`
   - `marketplaceActions.gate` (`vi.ts:7259`): `Chờ kế toán xác nhận bảng tài khoản sàn (#2520)`
   - `marketplaceActions.returnsHint` (`vi.ts:7279`): `...Chưa chắc (#2520): phiếu nhập kho ghi ngày hôm nay...`
   - `marketplaceActions.adjustIncentiveNote` (`vi.ts:7311`): `Chưa chắc (#2520): khoản thưởng của sàn tính vào thu nhập khác (711)...`
2. **Internal engineering / architecture jargon exposed to SME owners:**
   - `decimal.js` (`vi.ts:3490`, HR raise simulator), `SubjectVault` (`vi.ts:2754, 2818`, HR contractors), `(Stage 8A)` (`vi.ts:4856`, HR expense approval title), `SQL` (`vi.ts:3793`, HR recruiting analytics), `Haversine` (`vi.ts:7138`, HR geofence), `SHA-256` (`vi.ts:2675, 4887, 33835`), `R2` (`vi.ts:14603, 14658, 14665`, Email campaigns), `Tầng 1 / Tầng 2 / khóa tác vụ của tác nhân` (`vi.ts:21884`, Project automations), `Crove` (`packages/ui/package.json:7`), and raw internal URL path rendered in `today-list.tsx:419-420`.
3. **Policy violations & contradictory copy:**
   - `"tác tử AI"` instead of `"đồng nghiệp AI"` (`DESIGN.md` 1.1) in `myWork.handOverHint` (`vi.ts:22702`), `myWork.handOverAgentHeld` (`vi.ts:22711`), and `proposalSurface.agentRole` (`vi.ts:34959`).
   - `settings.inviteScopedHint` (`vi.ts:18883`) leaks unfinished roadmap text (*"việc tách riêng theo pháp nhân sẽ có sau"*) and contradicts `memberRoles.hints.external_accountant` (`vi.ts:15717`).
   - **Terminology drift:** 3 names for My Work Inbox (`Hộp thư` vs. `Hộp thu` vs. `Hộp thư đến`); 3 names for Overview (`Tổng quan` vs. `Trang chủ` vs. `Trang tổng quan`); Engage sidebar `Khách hàng` vs. `ScreenTabs` `Người liên hệ` on the exact same screen.

---

## 3. Inventory of Duplicated Hand-Rolled UI Patterns

| Pattern | Existing Shared Usage | Hand-Rolled Drift Count | Representative File Citations |
| :--- | :--- | :--- | :--- |
| **Page Headers (`<h1>`)** | 79 `<PageHeader>` (`ui.tsx:23`) | **30 files / 41 `<h1>`** across 5 sizes (`text-sm` to `text-2xl`) | `routes/my-work.tsx:2349` (`text-lg`), `routes/notes.tsx:1301` (`text-base`), `routes/projects.tsx:1666` (`text-sm`), `routes/social-inbox.tsx:46` (`text-base`), `routes/notifications.tsx:326` (`text-xl`), `routes/settings/frame.tsx:62` (repeats generic `"Cài đặt"` on all 8 sub-pages) |
| **Filter Toolbars** | None in `@ludy/ui` | **50 files** (14 Cong tac, 14 Engage, 13 HR, 4 Finance, 4 eSign, 1 Shell) | `routes/contacts.tsx:375` & `components/deal-filter-bar.tsx:114` (best pattern), vs. `routes/social.tsx:815-860` (5 bare selects), `routes/vouchers.tsx:997`, `routes/vat.tsx:888`, `routes/audit.tsx:141-207`, `routes/hr-employees.tsx:3044-3114`, `routes/meetings.tsx:844-1030` |
| **Empty States** | 180 `<Empty>` (`ui.tsx:44`) | **146 files** (36 Engage, 34 Cong tac, 27 Finance, 27 HR, 16 eSign, 3 Overview, 2 Shell, 1 Settings) | `routes/accounting-overview.tsx:161`, `components/proposal-detail.tsx:1659`, `routes/ads-campaigns.tsx:200`, `components/hr-approval-hub-panel.tsx:347`, `routes/audit.tsx:236`, `components/project-automation-studio.tsx:1039` |
| **Stat / KPI Cards** | None in `@ludy/ui` | **37 files** (11 HR, 9 Engage, 7 Cong tac, 6 Finance, 2 Shell, 1 Overview, 1 eSign) | `components/money-tiles.tsx:17`, `routes/accounting-overview.tsx:45`, `routes/vat.tsx:776`, `components/ads-committed.tsx:28`, `components/social-metrics.tsx:106`, `components/hr-executive-dashboard.tsx:318`, `components/hr-recognition-discipline-panels.tsx:745`, `routes/sign-envelopes.tsx:2963` (raw `<button>`), `components/project-workload-panel.tsx:1065` |
| **Copy-to-Clipboard** | None in `@ludy/ui` | **33 files / 34 boxes** (12 Engage, 7 Finance, 6 Cong tac, 3 HR, 3 eSign, 1 Overview, 1 Settings) | `components/todo-feed-dialog.tsx:96`, `routes/inbox.tsx:293`, `routes/bank-feeds.tsx:509`, `components/booking-link.tsx:36`, `components/social-share.tsx:23`, `routes/sign-envelope-detail.tsx:3685`, `routes/settings/members-card.tsx:169` (never resets `copied`, swallows errors) |
| **Status Badges** | 1,515 `<Badge>` | **17 files / 20 custom pills** + heavy `<Badge>` override drift | `components/app-nav.tsx:536,653`, `components/conversation-inbox-screen.tsx:590`, `routes/social.tsx`, `routes/projects.tsx`, `components/project-board.tsx`, `components/cash-forecast-card.tsx` |
| **Sidebars & Trees** | 1 `app-nav.tsx` (6 copy-pasted trees) | **7 in-page sidebars** (2 duplicate the shell!) | `app-nav.tsx:297-909` (6 duplicated trees), duplicate in-page lists in `routes/my-work.tsx:2434-2516` and `routes/notes.tsx:1465` (`note-notebooks.tsx:231`), `components/conversation-contact-panel.tsx`, `components/note-inspector-pane.tsx` |
| **Modals / Drawers** | `Dialog`, `Sheet`, `FormDialog`, `FormPanel`, `PeekSheet` | **3 raw `<dialog>`** + **4 inline `role="alertdialog"`** | Raw `<dialog>`: `components/command-palette.tsx:110`, `components/app-nav.tsx:1399`, `components/social-calendar.tsx:585`. Inline `alertdialog`: `routes/agents.tsx:137`, `routes/settings/members-card.tsx:83`, `routes/settings/offboarding.tsx:155`, `components/org-mcp-grants.tsx:247` |
| **Tabs / Segmented** | `Tabs`, `SegmentedControl`, `ScreenTabs` | **12 files** with raw `role="tablist"` + 3 custom toggle groups | `routes/email.tsx:1268`, `routes/hr-payroll.tsx:1646`, `routes/hr-attendance.tsx:428`, `components/hr-team-directory-panel.tsx:303`, `routes/projects.tsx:1709`, `routes/sign-bulk.tsx:562`, `components/sign/sign-bulk-wizard.tsx:933` (**WCAG bug: non-tab button inside `role="tablist"`**), `routes/my-work.tsx:2350,2587,2658` |
| **Disclosures (`<details>`)** | None in `@ludy/ui` | **34 raw `<details>`** across 29 files (4 incompatible styles) | `routes/vat.tsx:956` (hides `<NativeSelect>` inside `<details>`!), `routes/sign-envelope-detail.tsx:388` & `sign-settings.tsx:1497` (copy-pasted accordion with CSS override hack), `routes/settings/frame.tsx:100`, `components/org-mcp-grants.tsx:264`, `routes/ads.tsx:306` |
| **Tooltips (`title=`)** | **0** (`tooltip.tsx` missing) | **262 files / 716 native `title=`** | `components/global-top-bar.tsx` (7), `routes/social-channels.tsx` (18), `routes/social-post.tsx` (14), `components/app-nav.tsx`, `components/money-tiles.tsx` |
| **Micro-Fonts (<12px)** | Floor is `text-xs` (12px) | **67 files / 333 `text-[10px]` / `text-[11px]`** | Concentrated in Area 2 (**201** across 30 files: `project-board.tsx` 42, `project-task-github-links.tsx` 22) and Area 6 (**100** across 29 files: `envelope-kyc-card.tsx` 26, `sign-envelope-detail.tsx` 12) |
| **Card & Icon Drift** | `<Card>` (`ring-1`), `NavIcon` + `ProjectIcon` | **83 hand-rolled card divs** + `p-3`/`p-4`/`p-5`/`p-6` chaos + **37 raw `<svg>`** | `packages/ui/src/components/card.tsx:14` (`ring-1` forces `block p-0`/`p-4` overrides everywhere), `menu.tsx:43` (**36px mobile touch-target violation**), 5 orphan icon wrappers, 29 raw `<svg>` in eSign |
| **Load Error Retries** | `<LoadError>` (`ui.tsx:83`) | **13 raw `<button>` retries** inside `<ErrorText>` | `components/money-tiles.tsx:84`, `routes/accounting-overview.tsx:276`, `routes/year-closing.tsx:74`, plus 10 Finance overview cards |

---

## 4. Per-App 8-Area Scorecard & Deep Findings

Scale: **1 = severe fragmentation / sprawl**, **3 = workable but uneven**, **5 = cohesive Linear/Stripe/Attio-grade polish**.

| Area | Component Uniformity | Copy Conciseness | Visual Hierarchy & Polish | Sidebar / Nav Consistency | Overall | Primary Root Cause |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **0. Design System & Shell** | 2.5 | 3.0 | 3.0 | 2.0 | **2.6** | `packages/ui` stops at 22 atoms; `Card` ring vs `border`; `Menu` vs `DropdownMenu` (36px bug); 6 copy-pasted trees & flipped chevrons in `app-nav.tsx` |
| **1. Overview & My Work** | 2.0 | 2.0 | 2.5 | 2.0 | **2.1** | Overview stacks 9 zones & repeats global nav/create; My Work renders **triple nav** (shell tree + `ScreenTabs` + 176px duplicate in-page sidebar) & hand-rolls 3 toggles |
| **2. Cong tac (Teamwork)** | 2.5 | 2.0 | 3.0 | **4.0** | **2.9** | Projects `$id` (`4.5/5`) is the gold standard, but sibling drift hurts: `meeting-detail.tsx` stacks 25 to 33 cards, `meetings` has 219 verbose strings, 201 micro-fonts, 89 raw `<button>`, duplicate Notes sidebar |
| **3. Tai chinh (Finance)** | 2.0 | **1.5** | 2.0 | 2.5 | **2.0** | Worst text sprawl (72 subtitles avg 164.7 chars, 79 muted `<p>` in `proposal-detail.tsx`, 3 `#2520` leaks); 15 stacked cards on Overview, 14 on Stock & VAT; 15 raw `<table>`; flat sidebar hides 10+ screens |
| **4. Ludy Engage** | 2.2 | 1.8 | 2.6 | 2.0 | **2.2** | Largest surface (172 files) stitched from 5 styles: CRM is Attio-clean (`3.8/5`), while `social-post.tsx` (82 muted `<p>`), `ads-campaigns.tsx` (302-char subtitle), `email.tsx` (8 raw tabs, `max-w-4xl`), and `ONE_LIST_APPS` 3-layer nav conflict drag it down |
| **5. Nhan su (HR)** | 2.0 | **1.7** | 2.1 | 2.2 | **2.0** | 48 raw checkboxes, 15 raw `<table>`, 6 raw `role="tablist"`, "Stage landfill" (`hr-employees.tsx` stacks 19 panels, `hr-my.tsx` stacks 24 cards), leaks `decimal.js`, `SubjectVault`, `#2535`, `Stage 8A`, `Haversine`, `SQL` |
| **6. eSign** | 2.5 | 2.5 | 2.5 | 2.5 | **2.5** | 100 micro-fonts, 29 raw `<svg>`, WCAG tablist bug (`sign-bulk-wizard.tsx:962`), 8 to 10 `defaultOpen` accordions on `sign-envelope-detail.tsx`, double horizontal padding on `sign-templates`/`sign-bulk`, flat 4-item sidebar |
| **7. Ludy AI & Settings** | 2.5 | 2.0 | 2.5 | 2.0 | **2.3** | 1-item Ludy AI sidebar; `SettingsFrame` repeats `<h1>Cài đặt</h1>` on all 8 pages & drops sidebar on `/audit`; 13 raw `<details>`; `integrations.tsx` breaks 1-col grid; 1,100-char MCP pairing copy |
| **Suite Average** | **2.28** | **2.06** | **2.53** | **2.40** | **2.32** | **Strong functional depth and OKLCH/a11y base held back by missing composites, prose walls, and nav drift** |

### 4.1 Reference Pattern Extraction (Cong tac / Projects -> Suite Standard)

JOY highlighted Cong tac / Projects as the visual and navigational benchmark. Two concrete patterns should be extracted, cleaned of internal raw elements/micro-fonts, and adopted suite-wide:

1. **`AppSidebarTree` (from `apps/app/src/components/app-nav.tsx:301-908` + `lib/project-nav-prefs.ts`):**
   - **Geometry:** 64px/80px fixed primary rail + contextual 208px/224px secondary pane (`border-r`), sticky `top-12 h-[calc(100dvh-3rem)]`.
   - **Tree grammar:** Parent row (`<Link>` + uniform right/down chevron toggle button), indented child branch (`ml-4 border-l border-sidebar-border pl-2`), subtle sub-section headers (`text-xs font-medium text-subtle-foreground`, no `text-[10px]`), optional 3rd-level accordion mode, right-aligned `tabular-nums` count pill, and **single active pill** (fix `hasActiveNestedChild` so `my-work` and `notes` never double-highlight parent + child, and fix `MoreGroup` chevron rotation so all chevrons point right when closed and down when open).
   - **Cross-app rollout:**
     - **Teamwork:** Keep `Việc`, `Dự án`, `Ghi chú` trees; delete duplicate in-page sidebars in `my-work.tsx:2434` and `notes.tsx:1465`.
     - **Finance:** Group sub-screens directly under `Chứng từ` (Chờ duyệt, Tất cả, Phiếu thu chi), `Bán hàng` (Hóa đơn, Khách hàng, Nhắc nợ), `Thuế` (GTGT, Cổng hóa đơn), `Kho & Sàn` (Tồn kho, Sàn TMĐT), and `Sổ sách` (Nhật ký, Sổ cái, Tài sản) so 10+ screens become discoverable without relying on hidden `TAB_GROUPS`.
     - **Engage:** Retire `ONE_LIST_APPS = ['engage']` and group cleanly into `Hộp thư`, `CRM` (`Liên hệ`, `Công ty`, `Cơ hội`, `Lịch hẹn`), `Marketing` (`Bài đăng`, `Quảng cáo`, `Email`), and `Báo cáo`; eliminate sidebar-vs-`ScreenTabs`-vs-`"Công cụ"` triple duplication.
     - **HR:** Expose `Nhân viên` (Hồ sơ, Hiệu suất & OKR, Tài sản & Giấy tờ), `Chấm công & Duyệt` (Chấm công, Duyệt đơn tập trung), `Bảng lương` (Kỳ lương, Bảng kê thuế/BHXH, Mẫu ngân hàng), `Tuyển dụng`, and `Của tôi`.
     - **eSign:** Nest Folders (`SignFoldersBar`) and status buckets under `Hồ sơ ký`, and `Gửi hàng loạt` under `Mẫu tài liệu`.
     - **Ludy AI & Settings:** Give Ludy AI a direct 3-item sidebar (`Đồng nghiệp AI`, `Ngân sách & Mức dùng`, `Kết nối AI`) instead of a 1-item pane; group Settings into **Cá nhân** vs. **Tổ chức**, keep `/audit` and `/personal-data` inside Settings chrome, and render each sub-page's real title in `<h1>`.
2. **`EntityHeaderBar` (from `apps/app/src/routes/projects.tsx:1650-2506`):**
   - Sticky 1-line bar (`min-h-11.5`, `top-12`, `border-b bg-background/95 backdrop-blur-sm`) combining Back button + Entity icon + truncated `<h1>` + conditional non-default badge + divider + `@ludy/ui` inline `Tabs` (replacing raw `role="tab"` buttons) + right view switcher (`SegmentedControl`) + Filter `Popover` with active count badge + `...` overflow `DropdownMenu` (using `@ludy/ui` icon, never raw `<svg>`) + 1 primary CTA.
   - **High-impact migration targets:** `meeting-detail.tsx` (collapse 25 to 33 stacked cards into 4 tabs), `notes.tsx` (collapse 8 header buttons into `...` overflow), `sign-envelope-detail.tsx` (collapse 8 to 10 `defaultOpen` accordions into 4 tabs), `hr-employees.tsx` (split 19 stacked panels into 4 tabs), `hr-my.tsx` (split 24 vertical cards into 4 tabs), `accounting-overview.tsx` (split 15 sections into `Tổng quan` + `Khóa kỳ & Rà soát`), `stock.tsx` (split 14 sections into 4 tabs), `vat.tsx` (split 14 sections into 3 tabs), and `email.tsx` (replace 8 raw tabs + `max-w-4xl`).

---

## 5. Missing & Upgraded Design-System Primitives (`packages/ui`)

### 5.1 New Primitives & Composites to Add to `packages/ui/src/components/`

| Primitive | Purpose & API Surface | Replaces Across Repo |
| :--- | :--- | :--- |
| **`Tooltip`** | Base UI Tooltip wrapper (`TooltipProvider`, `Tooltip`, `TooltipTrigger`, `TooltipContent`), 300ms delay, keyboard + focus accessible, concise <= 60-char label | **716** native `title="..."` attributes across **262 files** |
| **`InfoPopover`** | Compact `i` / `?` icon trigger (`min-h-11 min-w-11 md:size-6`) wrapping `@ludy/ui` `Popover` for statutory rules (TT133/TT99/TT152/ND123/BLLD), AI boundaries, and privacy disclosures | Permanently inline 200 to 621-char prose walls across Finance, HR, Engage, Meetings, Settings |
| **`PageHeader` & `EntityHeaderBar`** | Promote `PageHeader` from `apps/app/src/components/ui.tsx` to `packages/ui`, adding `badge`, `inlineControls`, `infoPopover`, and `compact`/`sticky` (`EntityHeaderBar`) mode with strict `text-xl` (standard) / `text-sm` (sticky 1-line) `<h1>` scale | **30 files / 41 hand-rolled `<h1>`**, `projects.tsx`, `notes.tsx`, `my-work.tsx`, `notifications.tsx`, `social-inbox.tsx`, `settings/frame.tsx` |
| **`FilterBar` & `ActiveFilterChips`** | Standard horizontal toolbar (`search`, `filtersPopover` with active count badge, `viewSwitcher` slot, `actions` slot, `onReset`) + removable chip strip (`min-h-11` mobile tap targets) | **50 files** with bespoke search/filter bars (generalizes `contacts.tsx` + `deal-filter-bar.tsx` + `project-active-filters.tsx`) |
| **`DataTable`** | Promote `DataTable` (`ui.tsx:417`) into `packages/ui`, adding optional sortable headers, row selection (`Checkbox`), row action menu, compact/comfortable density, and `stacked` mobile card mode | **52 raw `<table>`** + 1 div-table (`journal.tsx`) + fake div table (`my-work.tsx`) |
| **`StatCard` & `StatStrip`** | Uniform KPI tile (`label`, `value` in `tabular-nums`, optional `delta`/`tone`, `href`/`onClick`, `infoPopover`) in a responsive grid (`grid-cols-2 lg:grid-cols-4`) | **37 files** with 4+ incompatible KPI card implementations (`money-tiles`, `accounting-overview`, `vat`, `ads`, `social-metrics`, `hr-executive-dashboard`, `sign-envelopes`, `project-workload`) |
| **`CopyField`** | Read-only mono field or inline token with 1-click Copy button, 2s Check icon feedback, toast/live announcement, and error fallback | **33 files / 34 copy boxes** across Engage (12), Finance (7), Cong tac (6), HR (3), eSign (3), Overview (1), Settings (1) |
| **`AppSidebarTree`** | Declarative multi-level tree (`items`, `sections`, `activeId`, `expandedIds`, `onToggle`, `count`, `accentDot`, optional `accordionChildren`) with one chevron rule (right = closed, down = open) and single `aria-current="page"` | **~520 lines** of 6 copy-pasted trees in `app-nav.tsx` + unlocks consistent trees for Finance, HR, eSign, AI, Settings |
| **`DisclosureCard` / `Collapsible`** | Base UI Collapsible wrapper with standard hairline border, `NavIcon` chevron, `defaultOpen = false` default, and optional summary badge | **34 raw `<details>`** across 29 files (incl. copy-pasted `DetailSidebarSection`/`SettingsCollapsibleSection` in eSign & 13 in Settings/AI) |
| **`EmptyState`** | Promote `Empty` (`ui.tsx:44`) to `packages/ui` with `default` and `compact` (inline card/table empty row) variants + icon + 1 primary CTA | **146 files** with hand-rolled dashed boxes or bare muted `<p>` empty text |
| **`RadioGroup` / `RadioCard`** | Base UI Radio Group primitive + selectable card variant (replacing raw `<input type="radio">` and custom CSS circles) | **17 raw radio inputs** + `org-kind-picker.tsx` + `project-nav-customize-dialog.tsx` |
| **`Avatar`, `Kbd`, `Separator`** | Initial/image avatar (`sm`/`md`), unified `<kbd>` chip for shortcuts, hairline horizontal/vertical `Separator` | Hand-rolled avatar spans (`app-nav.tsx`), 3 divergent `<kbd>` styles, ad-hoc `<span className="w-px bg-border">` |

### 5.2 Consolidations & Bug Fixes Inside Existing `packages/ui`

1. **Retire `packages/ui/src/components/menu.tsx` into `dropdown-menu.tsx`:** Fixes the **36px (`min-h-9`) mobile touch-target violation** in `menu.tsx:43` and eliminates dual visual styling (`ring-1` + zoom vs. `border` + `shadow-sm`).
2. **Unify `Card` (`packages/ui/src/components/card.tsx:14`) on `border border-border`:** Replace `ring-1 ring-foreground/10` with `border border-border` and add `padding="none" | "sm" | "md"` (`p-0` / `p-3` / `p-4`, default `p-4`) so screens stop overriding `<Card className="block p-0">` or hand-rolling `rounded-xl border bg-card` (83 divs).
3. **Unify icon exports into one `<Icon name={...} />`:** Merge `nav-icon.tsx` (71), `project-icon.tsx` (41), and the 5 orphaned single-icon wrappers (`calendar-icon`, `clock-icon`, `document-icon`, `repeat-icon`, `visibility-icon`); remove all 37 raw inline `<svg>` in `apps/app` (29 in eSign, 8 in Cong tac/My Work).
4. **Add `variant="inline"` to `Tabs`** (`packages/ui/src/components/tabs.tsx`) for `EntityHeaderBar` and sub-section tab strips, retiring all 12 hand-rolled `role="tablist"` files.
5. **Add `flush` / `embedded` variant to `ProposalSurface`** (`apps/app/src/components/proposal-surface.tsx`) to delete the brittle CSS child-selector override in `today-list.tsx:257-264`.
6. **Migrate all 3 raw `<dialog>` overlays** (`command-palette.tsx:110`, `app-nav.tsx:1399`, `social-calendar.tsx:585`) onto `@ludy/ui` `Dialog` / `Sheet`, and standardize inline `role="alertdialog"` blocks onto `ConfirmDialog`.
7. **Fix `packages/ui/package.json:7`:** Update stale `"Crove design system"` description to `"Ludy design system"`.

---

## 6. Strict Microcopy & Anti-Text-Sprawl Budget Rules

### 6.1 Quantitative Copy Budgets (for `DESIGN.md` v4.6)

| UI Slot | Hard Budget (VI) | Target (VI) | Overflow Pattern (when more detail is required) |
| :--- | :---: | :---: | :--- |
| **`PageHeader` subtitle** | **<= 80 chars** (1 line) | 35 to 65 chars | Omit if title is self-explanatory; put rules/caveats in `InfoPopover` beside title |
| **Card / section subtitle** | **<= 90 chars** (1 line) | 40 to 70 chars | Move multi-sentence accounting/AI policy into `InfoPopover` (`?` / `i`) |
| **Toggle / form field hint** | **<= 90 chars** | 35 to 75 chars | Move data-privacy / OAuth / statutory detail into `InfoPopover` or Help link |
| **Empty state hint** | **<= 110 chars** | 45 to 85 chars | State what appears + 1 CTA button; never explain edge cases |
| **Dialog / confirmation body** | **<= 160 chars** (max 2 short sentences or 3 bullets) | 60 to 120 chars | Use structured bullet list (`ul`) for multi-item permissions (OAuth/MCP) |
| **Keyboard shortcut legends** | **0 chars inline** on canvas | Hidden behind `?` button / `Cmd+K` | Remove permanent footer shortcut lines (`my-work.tsx:3345`, `notifications.tsx:564`) |
| **Repeated AI approval disclaimers** | **Once per workflow** (badge + confirm CTA) | Badge `Đề xuất · Cần duyệt` | Never repeat *"Ludy không tự gửi / không tự ghi sổ; người duyệt..."* on every card |

### 6.2 Plain-Vietnamese Terminology & Zero-Leak Rules

- **Zero internal identifiers in `vi.ts`/`en.ts`:** Never expose GitHub issue numbers (`#2520`, `#2535`), dev stages (`Stage 8A`), libraries (`decimal.js`), internal class names (`SubjectVault`), risk-tier codes (`R2`), algorithms (`Haversine`, `SHA-256`, `SQL`), or legacy brand (`Crove`).
- **One canonical term per concept across the entire suite:**
  - AI team: **`đồng nghiệp AI`** everywhere (never `tác tử AI`, `tác nhân`); **`trợ lý`** only for **Vy** (`DESIGN.md` 1.1).
  - Global home: **`Tổng quan`** everywhere (retire `Trang chủ`, `Trang tổng quan`).
  - My Work inbox bucket: **`Hộp thư đến`** or **`Hộp thư`** (pick one; retire `Hộp thu`).
  - Engage CRM people tab: **`Người liên hệ`** in both sidebar and `ScreenTabs` (retire conflicting `Khách hàng` in `app-nav.tsx` when `ScreenTabs` says `Người liên hệ`).
  - Permissions / audit note on HR/Finance screens: replace repeated 100-char sentence *"Chỉ chủ và quản trị viên xem được; mỗi lần mở đều được ghi lại"* with a compact header badge `Chỉ quản trị` + `InfoPopover`.

### 6.3 Concrete Before -> After Microcopy Examples (Across Areas)

| Area & Key (`vi.ts`) | Before (Current) | After (Budget-Compliant) | Savings |
| :--- | :--- | :--- | :---: |
| **Engage** `ads.campaigns.subtitle` (`:15023`) | *"Soạn một chiến dịch, nhờ {marketing}, đồng nghiệp AI về marketing, viết bản đầu, rồi gửi chủ sở hữu hoặc quản trị duyệt. Trước khi được duyệt, chưa gửi gì lên nền tảng quảng cáo. Duyệt xong, Ludy giữ số tiền trong hạn mức, tạo chiến dịch ở trạng thái tạm dừng trên nền tảng, rồi tự bật từ ngày bắt đầu."* (302 chars) | *"Soạn chiến dịch, duyệt hạn mức rồi tự bật đúng ngày chạy."* + `InfoPopover` (57 chars) | **-81%** |
| **Finance** `vat.payment.hint` (`:16213`) | *"Hóa đơn mua vào từ 5 triệu đồng trở lên (tính cả thuế GTGT; 20 triệu đồng với hóa đơn trước ngày 01/07/2025), kể cả trường hợp nhiều hóa đơn của cùng một người bán trong cùng một ngày có tổng từ mức này trở lên, chỉ được khấu trừ thuế GTGT khi có chứng từ thanh toán không dùng tiền mặt..."* (475 chars) | *"Hóa đơn cần xác nhận thanh toán không tiền mặt để khấu trừ [25]."* + `InfoPopover` (66 chars) | **-86%** |
| **Finance** `marketplaceActions.gate` (`:7259`) | *"Chờ kế toán xác nhận bảng tài khoản sàn (#2520)"* (47 chars, **leaks `#2520`**) | *"Đang chờ kế toán xác nhận tài khoản hạch toán sàn."* (50 chars, clean) | Leak purged |
| **HR** `hrPayroll.stage8c.kpiStatuses.simSubtitle` (`:3490`) | *"Mô phỏng tăng lương theo tỷ lệ % hoặc số tiền VND chính xác bằng decimal.js (BHXH doanh nghiệp, thuế TNCN, thực lĩnh, tổng chi phí năm). Mọi điều chỉnh chỉ ghi nhận sau khi người quản lý bấm áp dụng từng nhân sự."* (212 chars, **leaks `decimal.js`**) | *"Ước tính chi phí BHXH, thuế và thực lĩnh khi tăng lương trước khi áp dụng."* (75 chars) | **-65%** |
| **HR** `hrEmployees.overtimeQueue.subtitle` (`:4705`) | *"Duyệt cấp 1 hoặc duyệt chính thức đơn OT. Đơn đã duyệt tự đồng bộ vào bảng lương nháp (hệ số Điều 98 BLLĐ 2019 hiện đánh dấu Chờ kế toán xác nhận #2535)."* (153 chars, **leaks `#2535`**) | *"Duyệt đơn tăng ca; đơn đã duyệt tự chuyển vào bảng lương."* (57 chars) | **-63%** |
| **Overview** `taxCalendar.unconfirmed` (`:2209`) | *"Hạn theo Luật Quản lý thuế 108/2025/QH15 và Nghị định 252/2026/NĐ-CP (trước 2026-07-01: Luật 38/2019/QH14); bảng hạn chưa được kế toán xác nhận. Hạn rơi vào thứ Bảy, Chủ nhật..."* (268 chars) | *"Bảng hạn tham khảo (chưa xác nhận)"* + `InfoPopover` `"Xem căn cứ"` (34 chars) | **-87%** |
| **Teamwork** `projects.automations.dialogDesc` (`:21884`) | *"Quy tắc Tầng 1 chạy hoàn toàn định kỳ không tốn AI và nhường khóa tác vụ của tác nhân. Đề xuất Tầng 2 của @Vy luôn chờ người duyệt."* (131 chars, **leaks Tier 1/2 jargon**) | *"Quy tắc tự động chạy theo lịch; đề xuất từ Vy luôn chờ bạn duyệt."* (65 chars) | **-50%** |
| **Meetings** `meetings.platform.settings.teamsNote` (`:9135`) | *"Microsoft Teams: Ludy liệt kê bản ghi của các cuộc họp Teams do bạn tổ chức và bản chép lời của các cuộc họp bạn tham gia... Quản trị viên Microsoft 365 của bạn phải cho phép..."* (515 chars) | *"Chỉ liệt kê bản ghi và chép lời từ Microsoft 365; chỉ tải về khi bạn bấm Nhập."* + link hướng dẫn (78 chars) | **-85%** |
| **eSign** `sign.webhooks.privacyExclusionNotice` (`:33835`) | *"Nội dung gửi đi chỉ gồm mã định danh, trạng thái, thời điểm và mã băm SHA-256 (không bao giờ đính kèm PDF, email, số điện thoại, mã OTP hay liên kết ký). Hợp đồng lao động nhân sự và biên bản cuộc họp luôn được loại trừ tự động."* (228 chars) | *"Chỉ gửi mã hồ sơ, trạng thái và mã kiểm chứng (không kèm PDF hay thông tin cá nhân)."* + `InfoPopover` (84 chars) | **-63%** |
| **Settings** `settings.taxLookupSwitch.hint` + `disclosure` (`:18800`) | 2 stacked paragraphs totaling **337 chars** next to one toggle switch | *"Tự gợi ý tên và địa chỉ từ mã số thuế (gửi MST tới dịch vụ tra cứu ngoài)."* + `InfoPopover` (74 chars) | **-78%** |

---

## 7. Automated Lint & CI Guardrails to Prevent Future Drift

Extending the fast, zero-dependency pattern of `tools/ui-colors.mjs` and `tools/docs-check.mjs` keeps checks under 300ms locally and in CI (respecting the no-local-typecheck/vitest rule):

1. **`tools/ci/ui-primitives-lint.mjs` (wired into `pnpm lint` with ratchet allowlist):**
   - Scans `apps/app/src/routes/**` and `apps/app/src/components/**` (excluding `packages/ui/src/**`).
   - **Hard fail on any new occurrence** (existing legacy entries listed in a shrinking `tools/ci/ui-primitives-allowlist.json` ratchet):
     - Raw `<input type="checkbox">` (must use `@ludy/ui/components/checkbox`).
     - Raw `<select>` and `<textarea>` (must use `NativeSelect` / `Textarea`).
     - Raw `<table>` outside print-only routes (`*-print.tsx`, `meeting-minutes.tsx`, `quote-document.tsx`) (must use `DataTable` / `@ludy/ui/components/table`).
     - Raw `<dialog>` and `<details>` (must use `Dialog` / `Sheet` / `DisclosureCard`).
     - Hand-rolled `role="tablist"` without `@ludy/ui/components/tabs`.
     - Arbitrary micro-fonts `text-[9px]`, `text-[10px]`, `text-[11px]`, `text-[13px]` (enforce `text-xs` 12px floor from `DESIGN.md` 3.2).
     - Raw `<button>` in new files outside explicit allowlist (prefer `<Button>` or `SegmentedControl`).
     - Native `title="..."` on interactive elements once `Tooltip` ships (ratchet down from 716 -> 0).
     - Hand-rolled `rounded-2xl` / `rounded-3xl` container radii (> 12px max per `DESIGN.md` 3.3).
2. **`tools/ci/i18n-copy-lint.mjs` (wired into `pnpm lint` and `Docs check`):**
   - Imports `apps/app/src/i18n/messages/vi.ts` and `en.ts` directly in Node (< 100ms).
   - **Hard fail (zero allowlist):**
     - Any string matching `/#\d{3,5}\b/` (blocks `#2520`/`#2535` issue leaks; ignores CSS hex colors).
     - Forbidden internal engineering / policy terms in user copy: `decimal.js`, `SubjectVault`, `Stage \d+[A-Z]?`, `Haversine`, `Crove`, `tác tử AI`, `khóa tác vụ`.
   - **Ratchet cap (shrinking allowlist for existing keys; hard fail on newly added keys):**
     - `*.subtitle` keys > **90 chars** (prevents new 150 to 302-char `PageHeader` subtitles).
     - Any new UI string > **140 chars** outside explicitly namespaced disclosure/legal objects (`*.disclosure`, `*.popoverBody`, `legal.*`, `privacy.*`, `kernelErrors.*`).
3. **`DESIGN.md` v4.6 contract update + `tools/test/design-tokens.test.ts`:**
   - Document the new composite primitives (`Tooltip`, `InfoPopover`, `EntityHeaderBar`, `FilterBar`, `StatCard`, `CopyField`, `AppSidebarTree`, `DisclosureCard`, `RadioGroup`), the unified `Card` border token (`border-border`), the single chevron rotation standard, and the Section 6 copy budgets so every coding agent follows one spec.

---

## 8. Prioritized Phased Execution Roadmap (P0 / P1 / P2)

Split cleanly between **Shared Foundation** (Platform & Frontend POs) and **Parallel Per-Line Adoption Waves** (no line blocked waiting on another line once Wave 0 lands).

### Phase P0 - Immediate Hygiene & Shared Foundation (Weeks 1 to 2)

| Track | Owner Line | Concrete Scope | Exit Criteria |
| :--- | :--- | :--- | :--- |
| **P0.1 - Copy Leak & A11y Hotfixes** | Frontend + HRM + Accounting + eSign | Purge all 6 `#2520`/`#2535` leaks and `decimal.js`/`SubjectVault`/`Stage 8A`/`Haversine`/`SQL`/`R2`/`tác tử AI`/`Crove` from `vi.ts`, `en.ts`, and `packages/ui/package.json`; fix WCAG `role="tablist"` bug (`sign-bulk-wizard.tsx:962`), `menu.tsx:43` 36px touch target, `onboarding.tsx:90` missing `type="button"`, `todo-quick-add.tsx:370` 24px mobile dismiss, and `app-nav.tsx` double active-highlight bug. | 0 internal leaks; `i18n-copy-lint.mjs` live in CI; all 5 a11y/nav bugs closed. |
| **P0.2 - `@ludy/ui` Composite Foundation** | Frontend (`line:frontend`) | Ship `Tooltip`, `InfoPopover`, `DisclosureCard`, `CopyField`, `StatCard`/`StatStrip`, `FilterBar`/`ActiveFilterChips`, `RadioGroup`, `Avatar`, `Kbd`, `Separator`; promote `PageHeader` (+ `EntityHeaderBar`), `DataTable`, `EmptyState` to `packages/ui`; unify `Card` onto `border-border` (`padding` prop), merge `menu.tsx` -> `dropdown-menu.tsx`, unify `<Icon>`, add `Tabs variant="inline"`, add `ProposalSurface flush`. | Every composite exported from `@ludy/ui`, documented in `DESIGN.md` v4.6, and guarded by `ui-primitives-lint.mjs` ratchet. |
| **P0.3 - Unified Shell & `AppSidebarTree`** | Frontend + Platform | Extract declarative `<AppSidebarTree>` from `app-nav.tsx` (retire 6 copy-pasted trees, unify chevron direction, single persisted expand store); migrate `CommandPalette` & `NavDrawer` off raw `<dialog>`; remove duplicate in-page sidebars in `my-work.tsx:2434` and `notes.tsx:1465`; give Ludy AI 3 direct sidebar items; group Settings sidebar (`Cá nhân` / `Tổ chức`), render active sub-page `<h1>` in `SettingsFrame`, keep `/audit` in Settings chrome. | 1 sidebar tree engine across all 6 apps + Settings; 0 duplicate in-page sidebars; `app-nav.tsx` reduced by >450 LOC. |

### Phase P1 - High-Impact Per-Line Adoption Waves (Weeks 3 to 5, Parallel by Line)

Each line runs in parallel once P0.2 and P0.3 merge to `dev`:

| Wave | Owner Line | Structural & Component Unification | Copy Pruning Target |
| :--- | :--- | :--- | :--- |
| **Wave 1A - Tai chinh (Finance)** | Accounting (`line:accounting`) | Enable Finance `AppSidebarTree` groups (`Chứng từ`, `Bán hàng`, `Thuế`, `Kho & Sàn`, `Sổ sách`); de-stack `accounting-overview.tsx` (15 -> 2 tabs), `stock.tsx` (14 -> 4 tabs), `vat.tsx` (14 -> 3 tabs), `household.tsx` (book tabs); move `vat.tsx:962` `<NativeSelect>` out of `<details>`; migrate 14 raw `<table>` (`proposal-detail.tsx` x5, etc.) + `journal.tsx` div-table -> `DataTable`, 12 retry `<button>` -> `LoadError`, 6 `<details>` -> `DisclosureCard`, 7 copy boxes -> `CopyField`. | Cut all 72 Finance subtitles from 164.7 avg -> <= 75 chars; move TT133/TT99/TT152/ND123/5M-20M rules (`vat.payment.hint`, `stock.counts.hint`, `marketplaceActions.*`, `cit.*`) into `InfoPopover` (-55% inline prose). |
| **Wave 1B - Nhan su (HR)** | HRM (`line:hrm`) | Enable HR `AppSidebarTree` sub-sections; de-stack `hr-employees.tsx` (19 panels -> 4 tabs) and `hr-my.tsx` (24 cards -> 4 tabs); centralize all 6 legacy approval queues into one Approval Hub and remove duplicate `HrChatSettingsPanel` (`hr-attendance.tsx:690`); replace **48 raw checkboxes** -> `Checkbox`, 15 raw `<table>` -> `DataTable`, 6 raw `role="tablist"` -> `Tabs`, 4 KPI styles -> `StatCard`. | Cut 69 HR subtitles from 117.0 avg -> <= 75 chars; move `bankFileHint` (539 chars) and BLLD/BHXH notes into `InfoPopover` (-50% inline prose). |
| **Wave 1C - Ludy Engage** | Engage (`line:social-management`) | Retire `ONE_LIST_APPS = ['engage']` and group sidebar into `Hộp thư`, `CRM`, `Marketing`, `Báo cáo`; resolve sidebar-vs-`ScreenTabs`-vs-`"Công cụ"` conflicts; standardize `email.tsx` (drop `max-w-4xl`, replace 8 raw tabs -> `@ludy/ui` `Tabs`, 6 raw `<table>` -> `DataTable`); replace raw `<dialog>` (`social-calendar.tsx:585`), 19 raw checkboxes, 11 `<details>`, 12 copy boxes -> `CopyField`, unify filter bars on `FilterBar`. | Cut `ads.campaigns.subtitle` (302 -> <= 70 chars), `workingHours.*Hint` (621 -> <= 90 chars + `InfoPopover`), `social.import.howTo*` (723 -> compact checklist + `InfoPopover`), prune 82 muted `<p>` in `social-post.tsx` (-55% inline prose). |
| **Wave 1D - Cong tac & Meetings** | Projects (`line:projects`) + Meetings (`line:meetings`) | Migrate `projects.tsx` header onto `EntityHeaderBar` (drop 12 `text-[11px]` & raw `role="tab"`); de-stack `meeting-detail.tsx` (25 to 33 cards -> 4 tabs in `EntityHeaderBar`); streamline `notes.tsx` header (8 buttons -> overflow menu); standardize `my-work.tsx` (`PageHeader` + `SegmentedControl` for 3 custom toggles); eliminate **201 micro-fonts** (`project-board.tsx`, etc.) and 9 raw `<table>`. | Prune `meetings` (219 verbose strings, 515-char Teams/Google/Zoom notes -> `InfoPopover` + guide links) and `project-automation-studio` (23 muted `<p>`); unify Inbox & Overview terminology. |
| **Wave 1E - eSign** | eSign (`line:esign`) | Nest Folders & smart buckets under `Hồ sơ ký` and `Gửi hàng loạt` under `Mẫu tài liệu` in `AppSidebarTree`; migrate `sign-envelope-detail.tsx` (8 to 10 `defaultOpen` accordions -> 4 tabs in `EntityHeaderBar`); replace `sign-settings.tsx` 8-pill `#anchor` bar with `Tabs`; remove double padding on `sign-templates`/`sign-bulk`; eliminate **100 micro-fonts**, 29 raw `<svg>`, 3 raw tablists, 8 copy boxes -> `CopyField`. | Cut `sign` verbose strings (168 > 80 chars), move CA/webhook/Zalo technical explanations into `InfoPopover` (-45% inline prose). |
| **Wave 1F - Overview, AI & Settings** | Platform (`line:platform`) + Frontend | De-duplicate Overview chrome (`HomeCreateRow` vs TopBar `+`, `AppCards` vs rail); split `agents.tsx` into `Đồng nghiệp AI` vs `Sơ đồ & Quyền hạn` and move `StopAi` hint out of `PageHeader.actions`; fix `integrations.tsx` `lg:grid-cols-2` & dead `offboarding.tsx` `lg:col-span-2`; standardize Settings headings to `<h2>` & replace 13 raw `<details>` -> `DisclosureCard`. | Prune Overview disclaimers (`today.brief.byVy`, `taxCalendar.unconfirmed`), `VyDrawer` stacked notes, `notifications.*Hint` (490/354 chars), `orgMcpGrants.pairing.*` (1,100 chars -> bulleted list + `InfoPopover`), and `oauth-consent.tsx` (1,475 chars -> structured permission bullets). |

### Phase P2 - Polish, Tooltip Sweep & Ratchet Tightening (Weeks 6 to 7)

1. **Tooltip & EmptyState Sweep:** Replace remaining 716 native `title=` attributes on icon buttons/badges with `@ludy/ui` `Tooltip`, replace remaining hand-rolled empty states (146 files) with `EmptyState compact`, and replace remaining raw `<button>` controls (225 -> < 20 justified custom canvas/calendar hit areas).
2. **Card Padding & Radius Normalization:** Sweep ad-hoc `<Card className="p-3|p-5|p-6|p-8">` overrides onto standard `Card padding="sm" | "md"` and lock radius tokens (`6px` controls, `8px` cards, `12px` max dialogs).
3. **Ratchet Lock-In:** Shrink `ui-primitives-allowlist.json` and `i18n-copy-allowlist.json` to near-zero and turn warning tiers into hard CI merge gates across all lines.
