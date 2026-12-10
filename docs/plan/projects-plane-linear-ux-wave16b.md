# Projects Plane/Linear UX Polish (Wave 16B)

Epic: #7974
Status: Active (Slice 1: #7975)

## Goal

Refine the Project Detail workspace (`/o/$slug/projects/$id`) so Vietnamese OPC and SME teams see their Work Items immediately above the fold on desktop and mobile, with fast inline search, 1-click saved view switching, a compact Vy quick menu, and a swipeable horizontal-snap Kanban board on mobile.

## OPC and SME Fit

- **Monthly cadence fit:** Small businesses and one-person companies open active project boards daily or weekly to triage tasks, filter by keyword, and check progress. Reducing header chrome and surfacing inline search directly above the board saves clicks on every session.
- **Smallest slice:** Works out of the box with zero configuration and default columns. Custom fields toolbar collapses to 0 rows when a project has no custom fields or rollups.
- **AI coworker integration (Vy):** Vy is surfaced via a compact quick menu in the Work Items toolbar with 1-click access to:
  1. Weekly status and overdue summary (`ProjectWeeklyStatus`), which runs through the AI budget meter when AI is enabled and falls back cleanly when AI is off.
  2. Proposing tasks from notes or meetings (`ProjectTasksFromSourceDialog`, editors only), where a human reviews and approves every proposed task before creation.

## Scope by Slice

### Slice 1 (#7975): Compact 2-Tier Header, Unified Toolbar, Inline Search, Vy Quick Menu, and Mobile Snap Board

1. **2-Tier Sticky Header (`project-detail-header`):**
   - **Tier 1 (Navigation Row):** Back link, project icon/title/status badges, horizontal-scroll feature tabs rail (`flex-nowrap overflow-x-auto` on mobile/tablet so tabs never wrap into multiple tall rows), `...` actions menu, and `+ Add task`.
   - **Tier 2 (Work-Items Action Bar):** `<ProjectWorkToolbar />` rendered only on Work Items views (`board`, `list`, `timeline`).
2. **Unified Work Items Toolbar (`project-work-toolbar`):**
   - Left cluster: Inline quick search (`project-inline-search`, synced with `task-filter-search`, clear button, `/` keyboard shortcut) and 1-click Saved Views quick-switcher (`project-quick-saved-views`, shown when saved views exist).
   - Right cluster: `Board | List | Timeline` switcher, `Filter` popover trigger, `Display` popover trigger, compact `Vy` quick menu (`project-vy-quick-menu`), and compact CSV export trigger (`project-export-csv-button`, rendered here only when `project-custom-fields-toolbar` is collapsed).
3. **Collapsed Custom Fields Bar & Tidied Filter Popover:**
   - `project-custom-fields-toolbar` renders 0 rows when a project has 0 active custom fields and 0 rollups; CSV export moves into `ProjectWorkToolbar` so `project-export-csv-button` is always present once and never duplicated.
   - `project-filter-popover` groups quick filters, attribute filters, and saved views cleanly with bounded height (`overflow-y-auto`).
4. **Mobile (`< 768px`) Horizontal-Snap Board & Column-Jump Pills:**
   - Default mobile view remains `list` (`defaultProjectView`).
   - When switching to `board` on `< 768px`, a mobile-only horizontal-scroll column-jump pills bar (`board-mobile-column-pills`, `md:hidden`, `min-h-11` targets) scrolls the chosen column into view, and Kanban columns use CSS scroll snap (`snap-x snap-mandatory overflow-x-auto`) with 0 page-level horizontal overflow.

### Slice 2 (Planned): Card Density & Quick Inline Metadata Actions

- Compact card spacing, faster inline priority/status/assignee updates, and keyboard navigation refinements on Board and List views.

### Slice 3 (Planned): Timeline & Cross-View Polish

- Tighter Timeline toolbar alignment, responsive touch interactions, and final visual polish across all Work Items views.

## E2E `data-testid` Preservation Contract

All existing Projects Playwright and unit test selectors remain intact and unique (zero duplicates in the DOM):

- Header and tabs: `project-detail-header` (`data-nav-mode`), `project-tab-work-items`, `project-work-items-count`, `view-toggle-board`, `view-toggle-list`, `view-toggle-timeline`, `view-toggle-comms`, `view-toggle-triage`, `view-toggle-analytics`, `view-toggle-portal`, `view-toggle-automations`, `project-tab-cycles`, `project-milestones-button`, `project-header-add-task-button`, `project-header-add-task-dialog`, `project-actions-menu-trigger`, `project-settings-button`, `project-labels-button`, `project-custom-fields-button` / `open-custom-fields-button`, `project-automations-button`, `project-header-goal-alignment`.
- Filter and Display popovers: `project-filter-button`, `project-filter-count`, `project-filter-popover` (retaining `task-filter-status`, `task-filter-tainted`, `task-filter-search`, `task-filter-sort`, `task-filter-clear`, `project-label-filter`, `project-custom-fields-filter`, `project-saved-views-bar`, `project-saved-view-save`, `project-saved-view-all`, `project-seat-filter`), `project-display-button`, `project-display-active-dot`, `project-display-popover`.
- Export uniqueness: `project-export-csv-button` appears at most once in the DOM (in `project-work-toolbar` when custom fields toolbar is collapsed, or in `project-custom-fields-toolbar` when active custom fields or rollups exist).
- Board and list: `project-board`, `project-column`, `project-list`, `project-list-row`, `project-task-card`, plus new `project-work-toolbar`, `project-inline-search`, `project-quick-saved-views`, `project-vy-quick-menu`, and `board-mobile-column-pills`.
