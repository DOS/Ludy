<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Wave 16A: Modern Notes Editor UX, Selection-Aware @Vy & Comms Share

Owner approval: 2026-12-10 (`line:projects`, `po:agy`, Epic `#7871`).
Baseline already live on `dev`/`main`: [Wave 14D](notes-v2.md) (`#6954`, `#6953`, `#6955`), [Wave 15H](notes-calendar-meetings-wave15h.md) (`#7760`), [ADR-0037](../adr/0037-private-notes-and-todos.md), and [ADR-0049](../adr/0049-member-scoped-vy.md).

## Fit & OPC/SME Gate
- **Fit:** One-person companies and SMEs in Vietnam write meeting notes, SOPs, client briefs, and daily checklists every day. A fast keyboard-first Markdown editor with rich `/` commands, side-by-side preview, contextual selection actions, selection-level `@Vy` rewrites, and 1-click sharing to team chat saves hours weekly.
- **Smallest slice:** Works immediately with zero configuration and sensible defaults. Every formatting shortcut, `/` block command, split preview pane, and 1-click selection-to-todo action runs locally with no setup.
- **AI part named:** `@Vy` assists directly on highlighted text inside the editor (rewrite, summarize, expand, extract tasks) in Slice 2, routed through the existing AI budget meter (`notes.organize` with `subjectType: 'notes.note'`). All core editing, slash commands, split preview, selection formatting, and to-do creation run deterministically with AI off, and a person approves every `@Vy` apply and every external share to Comms.

## Security & Architecture Boundaries
- **Privacy by default (ADR-0037):** Private notes remain strictly private to their author (`owner_user_id`). In Slice 3, sharing a selection from a private note to Comms requires an explicit confirmation step before posting so private text is never leaked by accident.
- **AI safety & budget meter (ADR-0049):** Slice 2 reuses the existing `notes.organize` command and `subjectType: 'notes.note'` proposal pipeline through `packages/agent`. AI output is always treated as untrusted data and shown as a preview before human approval.
- **Zero protected-path & zero schema footprint:** Wave 16A introduces zero database migrations, zero protected-path changes, zero `shared-core` edits, and zero `apps/app/src/router.tsx` changes.

## Delivery Plan (3 Slices)

### Slice 1 (`#7872`): Expanded Slash Palette, Split View, Formatting Shortcuts & Selection Action Bar
- **Problem:** The Notes editor currently supports 8 basic `/` commands, 4 formatting shortcuts (`bold`, `list`, `task`, `link`), a binary Write/Preview toggle, and no contextual action bar when text is highlighted.
- **Scope (0 migrations, 0 protected paths, 0 shared-core, 0 `router.tsx` edits):**
  - Document Wave 16A in `docs/plan/notes-modern-editor-wave16a.md`.
  - Expand `apps/app/src/lib/note-editor-commands.ts` and `apps/app/src/components/note-slash-menu.tsx` with categorized commands (`blocks`, `format`, `templates`): `bullet`, `numbered`, `quote`, `divider`, `date` (deterministic `today` stamp), `italic`, `codeInline`, `meetingBrief`, and `sopSteps`, with Vietnamese diacritic-folded + English search keywords.
  - Extend `apps/app/src/lib/markdown-edit.ts` with `italic` (`Ctrl/Cmd+I`), `code` (`Ctrl/Cmd+E`), `quote`, and `hr` while keeping full backward compatibility.
  - Upgrade `apps/app/src/routes/notes.tsx` to a Write / Split / Preview switcher (`note-mode-write`, `note-mode-split`, `note-mode-preview`) with a live synced split preview pane on desktop (`lg+`) and clean Write fallback on mobile (`< lg`).
  - Add `apps/app/src/components/note-selection-bar.tsx` rendered above the textarea when text is selected, with char/word count, inline format buttons, 1-click personal to-do creation, and an extensible `extraActions` slot for Slices 2 and 3.
- **Verification:** Frontend unit and SSR component tests in `apps/app/test/notes-wave16a-slice1-editor.test.tsx`, `pnpm lint`, `node tools/ui-colors.mjs`, `pnpm docs:check`, `spdx-header`, `pii-scan`, `protected-paths`, and full CI.

### Slice 2 (`#7873`): Selection-Aware `@Vy` Inline Rewrite & Task Extraction
- **Problem:** Authors currently trigger `@Vy` only on the whole note in the inspector pane, with no way to polish or extract tasks from a single highlighted paragraph.
- **Scope (0 migrations, 0 protected paths, 0 shared-core):**
  - Plug `NoteSelectionVy` into `NoteSelectionBar`'s `extraActions` slot, reusing `notes.organize` (`subjectType: 'notes.note'`) with metered AI calls, deterministic AI-off fallback, and explicit human diff/apply confirmation.
- **Verification:** Unit and component tests covering selection rewrite preview, apply/discard, and AI-off behavior.

### Slice 3 (`#7874`): Share Selection to Comms + E2E Coverage
- **Problem:** Moving a decision or snippet from a note into a team Comms channel requires manual copy-paste and risks sharing private note excerpts without a privacy check.
- **Scope (0 migrations, 0 protected paths, 0 shared-core):**
  - Plug a Share-to-Comms action into `NoteSelectionBar`'s `extraActions` slot with an explicit private-note confirmation dialog (ADR-0037) before posting.
  - Add Playwright E2E coverage for the expanded `/` palette, split preview, selection action bar, `@Vy` selection flow, and Comms share confirmation.
- **Verification:** Component tests and Playwright E2E checks in CI.
