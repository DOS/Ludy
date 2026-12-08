# Projects & Notes Wave 15F: Project Custom Fields Pro Upgrade

Status: Approved by owner (2026-12-08)
Product Line: `line:projects` (Projects & Notes / Cộng tác)
Epic: `#7603` (Slices: `#7604`, `#7605`, `#7606`)
Target Base: `dev` (promoted to `main` via periodic release batches)

## 1. Context & Existing Baseline (Do Not Duplicate)

Wave 13 Slice 2 (`#6620`, PR `#6685`, ADR-0066 D-2, `docs/plan/projects-pro-goals-fields-automations.md`) already ships:
- `ludy_projects.project_custom_field` (8 typed columns: `text`, `number`, `money`, `date`, `select`, `multi_select`, `url`, `checkbox`; `show_on_card`, `show_in_portal`, `position`, max 15 active fields per project) and `ludy_projects.project_task_field_value` (`numeric(18,4)` + `currency_code`, `text_value`, `date_value`, `bool_value`, `option_keys`), with full tenant RLS, `briefing_sealed_closed`, `#2604` `project_visibility`, and `owner_insert/update/delete` guards.
- CRUD commands (`projects.custom_field.list/create/update/archive`, `projects.task.set_custom_field`), board filtering, bulk updates, saved views, Client Portal fail-closed projection, and automation `custom_field` conditions / `set_custom_field` actions.

Wave 15F builds directly on this foundation with **0 migrations, 0 protected paths, and 0 shared-core changes** across all 3 slices.

## 2. OPC / SME & AI-First Gate

- **Fit:** Vietnamese OPCs and SMEs track budgets (VND/USD), client codes, contract deadlines, release versions, and order statuses inside every project every week.
- **Smallest slice:** 1-click Vietnamese SME field packs let one person set up structured tracking in seconds with zero manual schema engineering; every feature works deterministically with AI off.
- **AI part named:** `@Vy` Coworker recommends tailored project custom field schemas (`projects.custom_fields_schema_suggest`) and extracts candidate values for empty task custom fields (`projects.custom_fields_fill_suggest`), both metered in `packages/agent/src/meter.ts`, ADR-0018 `<<< >>>` fenced, deterministic when AI is off, and always requiring human review and Apply before writing.

## 3. Scope & 3-Slice Delivery Plan

### Slice 1 (`#7604`): VN SME Field Packs, Field Reorder, Create-Time Custom Fields & Inline List Editing
- **Migrations / Protected paths:** 0 migrations, 0 protected paths, 0 shared-core.
- **Backend (`packages/kernel-contract/src/projects-custom-fields.ts`, `modules/projects/src/custom-fields.ts`, `modules/projects/src/projects.ts`, `apps/kernel/src/rpc.ts`):**
  - Add `projects.custom_field.reorder` command (`WRITERS` + project owner write guard, `assertNotArchived`, caller RLS) updating `position` atomically in one transaction.
  - Accept optional `customFields?` on `projects.task.create` (strictly `.optional()`, validated via `validateAndNormalizeCustomFieldWrite` in the same transaction, `decimal.js` money, safe `https?://` URL).
- **Frontend (`apps/app/src/lib/project-custom-field-presets.ts`, `project-custom-fields-dialog.tsx`, `project-board.tsx`, `project-task-dialog.tsx`, `vi.ts`, `en.ts`):**
  - Add 4 1-click VN SME Field Packs (`Agency / Khách hàng`, `Phần mềm / Phát hành`, `Marketing / Chiến dịch`, `Đơn hàng / Vận hành`) with preview and dedupe against existing keys (`<= 15` active cap).
  - Add accessible Up/Down reorder buttons in `ProjectCustomFieldsDialog` (`min-h-11` on mobile).
  - Render active custom fields in the Create Task dialog.
  - Upgrade List view custom field cells to click-to-edit inline controls (instant checkbox toggle; popover editor for select, multi-select, text, number, money, date, url).

### Slice 2 (`#7605`): Custom Field Sorting, Exact `decimal.js` Rollups & Safe CSV Export
- **Migrations / Protected paths:** 0 migrations, 0 protected paths, 0 shared-core.
- **Backend (`packages/kernel-contract/src/projects-custom-fields.ts`, `packages/kernel-contract/src/contract-ads-projects-sign.ts`, `modules/projects/src/projects.ts`, `modules/projects/src/custom-fields.ts`):**
  - Add optional `sortByCustomFieldId?` and `sortDirection?` (`asc | desc`) on `projects.board` (single `LEFT JOIN` on `project_task_field_value` scoped by `org_id` + `project_id` + `field_id`, deterministic nulls-last ordering, zero N+1).
  - Return optional `customFieldRollups?` on `projects.board`: exact `decimal.js` `sum`, `avg`, and `count` (as decimal strings, never JS floats) for active `money` (per currency) and `number` fields across matching filtered tasks.
- **Frontend (`apps/app/src/lib/project-csv-export.ts`, `project-board.tsx`, `routes/projects.tsx`, `vi.ts`, `en.ts`):**
  - Add Custom Field Sort selector in board/list toolbar and compact Rollup Summary Bar showing live exact totals/averages.
  - Add 1-click **Xuất CSV** for filtered tasks + all active custom field columns with UTF-8 BOM, `decimal.js`-formatted money, and strict CSV formula-injection neutralization (`^[=+\-@\t\r]` prefixed with `'`).

### Slice 3 (`#7606`): `@Vy` AI Custom Field Schema Advisor & Smart Empty-Field Auto-Fill
- **Migrations / Protected paths:** 0 migrations, 0 protected paths, 0 shared-core.
- **AI & Kernel (`packages/agent/src/project-custom-fields.ts`, `packages/agent/src/meter.ts`, `apps/kernel/src/project-custom-fields-ai.ts`, `apps/kernel/src/rpc.ts`, `apps/app/src/routes/agents.tsx`):**
  - Register `projects.custom_fields_schema_suggest` and `projects.custom_fields_fill_suggest` (`app: 'projects'`), enforcing `WRITERS` + `assertNotArchived` BEFORE any metered LLM call.
  - Fence all user text with `ADR-0018` `<<< >>>`, validate every LLM suggestion against strict typed contracts (`decimal.js` money, real ISO dates, safe URLs, active `fieldId` / `optionKeys`), and fall back cleanly to deterministic heuristics when AI is off or over budget.
  - Expose read-only oRPC endpoints `projects.customField.suggestSchema` and `projects.customField.suggestFill` (never auto-write).
- **Frontend (`project-custom-fields-dialog.tsx`, `project-task-dialog.tsx`, `vi.ts`, `en.ts`):**
  - Add `"Nhờ @Vy gợi ý trường"` in `ProjectCustomFieldsDialog` with review checkboxes + 1-click `"Áp dụng"`.
  - Add `"Nhờ @Vy điền trường trống"` in task custom fields sections showing tainted `"Đề xuất"` chips with 1-click `"Áp dụng"` / `"Bỏ qua"` per field.
