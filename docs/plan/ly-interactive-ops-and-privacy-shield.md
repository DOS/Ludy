# Interactive Finance Coworker (Ly): Operations Drawer, Tool-Trace Chips, Confirmation Action Cards, and PII Privacy Shield

> **Superseded (Owner Decision 2026-12-12, [#1210](https://github.com/DOS/Ludy/issues/1210)):** Only **Vy** (`gm`) is conversational across Ludy. The "Hỏi Ly" / "Ask Ly" trigger and "Trao đổi với Ly" / `LyOpsDrawer` interactive chat drawer described in this document were removed in [#8430](https://github.com/DOS/Ludy/issues/8430). Ly continues to perform concrete in-screen operational accounting workflows only.

- **Status:** Superseded (originally Wave 67, [#7896](https://github.com/DOS/Ludy/issues/7896))
- **Area:** Finance (`modules/finance`, `packages/agent`, `apps/kernel`, `apps/app`)
- **License & deployment:** Clean-room AGPL-3.0-only design. Runs with `docker compose up` against any configured OpenAI-compatible endpoint with zero DOS-only service dependency, and degrades cleanly when AI is off or out of budget.
- **Terminology note (`DESIGN.md` section 1.1):** **Ly** is the Finance **coworker** (roster key `finance`, dynamically read via `useCoworkerNames` / `{finance}`). Only **Vy** (`gm`) is both a coworker and an assistant ("trợ lý"); Ly is never called an assistant in UI copy or documentation.

---

## 1. Problem and OPC/SME Fit

Today, Finance coworker **Ly** contributes high-trust, single-shot explanations on individual cards (`finance.overview_explain`, `finance.cash_forecast_explain`, `finance.month_close_explain`, `finance.expense_variance_note`, `finance.unusual_entries_note`, `finance.quarter_summary_note`, `finance.cit_estimate_note`, and `finance.ask_books` from [#5181](https://github.com/DOS/Ludy/issues/5181); see [accounting-coworker.md](accounting-coworker.md)). Those surfaces work well for static reading, but a small business owner or bookkeeper working through weekly cash, debt, VAT, or month-end close still has to jump across four or five Finance tabs to answer compound questions such as:

- "Which suppliers on account 331 are oldest right now, and do we have enough cash in the next 30 days to pay them?"
- "What is still blocking month-close for October, and does our VAT return tie to the ledger?"
- "Draft a payment reminder for the most overdue customer on 131."

Upgrading Ly into an interactive Finance operations drawer passes every check of the OPC/SME product scope gate ([docs/product/scope.md](../product/scope.md)):

1. **Fit:** Directly shortens weekly and monthly tasks for one-person companies, household businesses, and Vietnamese SMEs: reviewing receivables (131) and payables (331), checking 30/60/90-day cash runway, reconciling VAT, clearing month-close blockers, and preparing payment requests or reminders.
2. **Smallest useful slice:** Works out of the box for a single owner with defaults and zero setup, scoped automatically to the active legal entity. No custom agent builder, no prompt configuration screen, and no external gateway required.
3. **AI part named:** Ly runs a bounded, read-only tool loop over existing Finance queries, displays transparent **Tool-Trace Chips** showing every ledger read performed, explains the results in plain Vietnamese or English, and emits structured **Confirmation Action Cards** (`<ProposalSurface>`) when a follow-up write is warranted. Every model call goes through the AI budget meter (`withAiScope` + `metered`), the drawer remains useful with AI off via deterministic quick-lookup shortcuts, and a human approves every state change, money movement, or external message.
4. **AI coworker identity:** Uses the org's current name for the `finance` coworker (`Ly` by default) via `<CoworkerAttribution coworker="finance" />`, never calling Ly an assistant.
5. **Proportionate security:** Preserves all existing kernel invariants: one write path (`Runtime.execute()`), PostgreSQL RLS + `ctx_le_scope()`, R0-R3 approval rules, decimal-string money arithmetic (`decimal.js` via `@ludy/l10n-vn`), and tainted-output validation.

---

## 2. Architecture Overview

This design is distinct from both `modules/finance/src/agent.ts` (the background `finance.chief_accountant` Inbox triage program that runs with no LLM) and `apps/kernel/src/coworker-chat.ts` (the external agent gateway relay for `kernel.coworker_chat`). Wave 67 executes natively inside Ludy's open-source kernel and `packages/agent`, streaming structured Server-Sent Events (SSE) directly to the Finance drawer.

```text
Browser (Finance Drawer)
  |  POST /api/orgs/:orgId/finance/ly-ops/stream
  |  { message, legalEntityId, language }
  v
Kernel Route (apps/kernel/src/finance-ly-ops.ts)
  |-- Auth, membership, vy.use permission, non-extension check
  |-- All 4 kill-switch scopes + ConcurrencyLimiter (max 2/member)
  |-- withAiScope(orgId, aiMeter)
  v
Request-Scoped Privacy Shield (packages/agent/src/privacy-shield.ts)
  |-- In-memory bijective Map (zero DB/log persistence)
  |-- Masks party names, tax codes, bank numbers, phones, emails
  v
Metered LLM Tool Loop (packages/agent/src/ly-ops.ts)
  |-- Feature key: AI_FEATURES['finance.ly_ops_turn'] -> 'finance'
  |-- Max 4 tool steps/turn, 45s turn timeout, 8s per-tool timeout
  |-- Read-only Finance Tool Registry (0 write tools)
  |     |
  |     +--> Runtime.query() as caller UserActor
  |            (PostgreSQL RLS + ludy_kernel.ctx_le_scope())
  |     +--> Mask tool output via Privacy Shield
  |     +--> Emit SSE `tool_trace` chip event
  v
Tainted-Output & Action-Intent Validator
  |-- Verify closed action enum + ground IDs/amounts in tool results
  |-- Strip stealth/invisible controls (injection-guards.ts)
  |-- Unmask known placeholders only under caller RLS scope
  v
SSE Stream -> Browser
  |-- `tool_trace`  (chip state: running / done / denied / truncated)
  |-- `text_delta`  (buffered unmasking, plain text only)
  |-- `action_card` (validated ProposalSurface payload)
  |-- `done` / `error`
```

---

## 3. Tenant-Scoped Read-Only Tool Registry and Tool-Trace Chips

### 3.1 Read-Only Tool Catalog

The LLM loop has access **only** to a closed, static registry of deterministic read-only Finance tools. Zero write commands, zero raw SQL, and zero arbitrary query names are exposed to the model. Every tool invokes existing `Runtime.query()` handlers in the asking member's own database transaction so PostgreSQL RLS, `org_id` isolation, role checks, and restrictive `ludy_kernel.ctx_le_scope()` policies apply identically to the Finance screens.

Unlike the external MCP queries (`modules/finance/src/mcp-overview.ts`, `mcp-open-balances.ts`, `mcp-cash-forecast.ts`, `mcp-month-close.ts`) which require `wholeOrgEntity(ctx)` and refuse multi-entity orgs, the in-app Ly tool registry accepts the drawer's active `legalEntityId` and passes it through the caller's normal entity-scoped read queries. If the caller's `ctx_le_scope()` does not include that entity, PostgreSQL RLS and the query's own entity guard refuse the read and emit a `denied` trace chip.

| Tool name | Underlying kernel query | Allowed roles | Bounds & projection | Trace chip (VI / EN) |
| :--- | :--- | :--- | :--- | :--- |
| `ly_finance_overview` | `finance.overview` | All org roles | Period enum (`last_30_days`, `this_month`, `last_month`, `this_quarter`, `this_year`); summary figures only, decimal strings | `Đọc tổng quan tài chính` / `Read finance overview` |
| `ly_receivables_aging` | `finance.aging` (`side: 'receivable'`) + `finance.payment_reminders.list` | All org roles | Top 25 customers oldest-first; party ID, pseudonymized name, open total, age buckets, overdue invoice count | `Đọc công nợ 131` / `Read receivables (131)` |
| `ly_payables_open` | `finance.ledger.period` (331) + open purchase documents read | All org roles | Top 25 suppliers oldest-first; party ID, document ID, pseudonymized name, open total, age buckets (by invoice date) | `Đọc công nợ 331` / `Read payables (331)` |
| `ly_cash_forecast` | `finance.cash_forecast` | All org roles (company only) | Opening cash, 30/60/90-day checkpoints, low point, top 10 items (kind, date, amount; owner labels omitted), tax markers | `Dự báo dòng tiền 30/60/90 ngày` / `30/60/90-day cash forecast` |
| `ly_vat_position` | `finance.vat.period` + `finance.vat.ledger_tie` | All org roles | Period VAT totals (`[24]`, `[35]`, carry-forward `[22]`), ledger tie difference, flagged invoice counts, filed status | `Kiểm tra đối chiếu VAT` / `Check VAT reconciliation` |
| `ly_month_close` | `finance.month_close` | All org roles | Required `YYYY-MM` month; fixed checklist keys, open counts, and period lock state | `Kiểm tra khóa sổ tháng` / `Check month-close checklist` |
| `ly_expense_variance` | `finance.expense_variance` | All org roles | Ended `YYYY-MM` month; top 8 flagged expense lines with decimal deltas | `Kiểm tra biến động chi phí` / `Check expense variance` |
| `ly_unusual_entries` | `finance.unusual_entries.list` | All org roles | Ended `YYYY-MM` month; top 12 unreviewed hits with rule code, voucher kind, and amount | `Rà soát bút toán bất thường` / `Review unusual entries` |

### 3.2 Structured SSE Events and Tool-Trace Chips

Every tool execution emits structured SSE events so the user sees exactly which books Ly inspected in real time, without exposing raw SQL, internal table names, or unmasked PII:

```ts
export type LyOpsSseEvent =
  | {
      type: 'tool_trace';
      step: number; // 1..4
      tool: LyFinanceToolName;
      status: 'running' | 'done' | 'denied' | 'truncated' | 'error';
      periodLabel?: string; // e.g. "2026-10" or "30d"
      rowCount?: number;
      durationMs?: number;
    }
  | {
      type: 'text_delta';
      delta: string; // unmasked plain text, stealth-control stripped
    }
  | {
      type: 'action_card';
      card: LyConfirmationActionCard;
    }
  | {
      type: 'done';
      stepsUsed: number;
      privacyShield: { maskedCount: number };
    }
  | {
      type: 'error';
      code: string; // mapped to i18n catalog on the client
    };
```

- **Trace labels come from the client i18n catalog**, keyed by `tool` enum (never model-generated chip labels).
- **Zero raw PII in `tool_trace`:** Only tool key, status, period tag, row count, and duration travel in trace events.
- **Stealth-control stripping:** Every `text_delta` passes through `stripInvisibleFormat` (`packages/agent/src/injection-guards.ts`) before framing as SSE, matching `apps/kernel/src/coworker-chat.ts`.

---

## 4. Human-Approved Confirmation Action Cards

Ly never posts entries, approves proposals, moves money, or sends customer messages autonomously. When the user asks Ly to act (or when Ly spots an actionable next step from the books), the model may emit at most **3 structured action intents** per turn using a closed Zod schema.

### 4.1 Closed Action Intent Catalog

| Action kind | Required caller role | Existing target flow (`Runtime.execute()`) | Approval tier & safeguards |
| :--- | :--- | :--- | :--- |
| `prepare_supplier_payment` | `owner`, `admin` | `finance.supplier_payment.prepare` -> `kernel.proposal.request` (`finance.supplier_payment.record`) | R3 proposal in AI Inbox: four-eyes (or 24h hold for solo owner on new bank account), fresh MFA, pinned supplier bank account hash ("approve what you saw") |
| `draft_payment_reminder` | `owner`, `admin`, `member` | Opens pre-filled reminder drawer backed by `finance.payment_reminder.draft`; user reviews/edits and explicitly clicks Send (`finance.payment_reminder.send`) | R2 audited outbound email; blocked if customer is paused or nothing is overdue |
| `draft_journal_voucher` | `owner`, `admin`, `member` | Opens pre-filled voucher form backed by `finance.journal_voucher.prepare` -> `kernel.proposal.request` (`finance.journal_voucher.record`) | R3 proposal in AI Inbox: deterministic debit=credit check, chart validation, period-lock guard, four-eyes + fresh MFA |

### 4.2 Deterministic Grounding Before Rendering

The model's action intent is treated as untrusted tainted data and validated server-side before emitting an `action_card` SSE event:

1. **Closed enum check:** Unknown action kinds or extra fields are dropped silently.
2. **Entity and ID provenance check:** Every `partyId` or `purchaseDocumentId` in an action intent MUST have been returned by a tool call during the current turn (preventing hallucinated UUIDs or cross-entity probing).
3. **Server-rehydrated amounts and details:** The server never trusts an amount, bank account, or invoice number typed by the model. Instead, the server populates the `LyConfirmationActionCard` fields (`amount`, `currency`, `partyName`, `invoiceRef`, `checks`) directly from the deterministic tool output or target query as decimal strings (`@ludy/l10n-vn`).
4. **Role gating:** If the caller lacks permission for an action (for example, a `viewer` or `member` when `prepare_supplier_payment` requires `owner`/`admin`), the card is omitted or marked read-only with a plain explanation.

### 4.3 Rendering with `<ProposalSurface>`

Each validated action card renders inside `@ludy/app`'s shared `<ProposalSurface proposed={true}>` (`apps/app/src/components/proposal-surface.tsx`, dashed `border-proposal/60` outline) with `<CoworkerAttribution coworker="finance" tag="ai" />`:

- **What is proposed:** Clear title, party name, decimal-formatted VND amount (`32.832.000 ₫`), and target document or period.
- **Why:** Short deterministic basis (for example, "3 hóa đơn quá hạn từ 45 ngày" or "Hóa đơn mua vào chưa có đề xuất thanh toán").
- **What happens next:** One explicit verb button ("Tạo đề xuất thanh toán", "Mở bản nháp nhắc nợ", "Mở nháp bút toán") paired with an equal-weight Dismiss button ("Bỏ qua").
- **Post-click state:** Once the user confirms and creates a proposal, the card transitions from dashed `proposed={true}` to solid `proposed={false}` with a direct link to the AI Inbox item and audit record.

---

## 5. Deterministic PII Privacy Shield

Many Vietnamese SMEs and household businesses transact with individuals whose party names, tax codes, bank accounts, phone numbers, and emails are personal data (Decree 13/2023/ND-CP). Sending raw PII to an external OpenAI-compatible LLM provider is unnecessary for financial reasoning and creates compliance risk.

### 5.1 Request-Scoped Pseudonymization Architecture

`packages/agent/src/privacy-shield.ts` implements a pure, deterministic, request-scoped `PrivacyShield` class instantiated once per user turn and discarded immediately when the HTTP response finishes:

1. **What is masked before any LLM call (both user prompt and tool outputs):**
   - **Party / person names:** Known tenant party names returned by tools (and any matching spans in the user prompt) -> `[PARTY_1]`, `[PARTY_2]`, ...
   - **Tax codes (MST) and national IDs (CCCD):** 10-digit, 13-digit (`NNNNNNNNNN-NNN`), and 12-digit ID patterns -> `[TAX_1]`, `[ID_1]`, ...
   - **Bank account numbers:** Structured bank account fields and contiguous 8-to-20 digit account strings in payment contexts -> `[BANK_1]`, ...
   - **Phone numbers and emails:** Vietnamese mobile/landline patterns (`+84`, `03x`/`05x`/`07x`/`08x`/`09x`) and RFC email addresses -> `[PHONE_1]`, `[EMAIL_1]`, ...
   - **Unbounded free text:** Addresses, bank descriptions, and owner-entered forecast item labels are excluded from tool projections before reaching the shield (following `mcp-cash-forecast.ts` and `mcp-open-balances.ts`). Remaining short memos are sanitized through `plainLine` and `escapePromptFences`.
2. **Deterministic stability within a turn:**
   - Normalization key: `value.normalize('NFKC').trim().toLowerCase()`.
   - Re-encountering the same party across `ly_receivables_aging` and `ly_payables_open` reuses `[PARTY_1]`, allowing the model to reason accurately about net exposure or overdue status without ever seeing the real name.
3. **Zero persistence:**
   - The forward (`canonical -> token`) and reverse (`token -> displayValue`) maps live exclusively in request heap memory.
   - Nothing in the mapping table is written to PostgreSQL, Redis, server logs, error reports, or the AI meter (`packages/agent/src/meter.ts` records only org/agent IDs, feature key, and token counts).
4. **Safe streaming unmasking:**
   - A small `UnmaskStreamBuffer` sits between the model's `text_delta` stream and the SSE writer.
   - Whenever a chunk ends with a partial token prefix (e.g. `[`, `[PAR`, `[PARTY_1`), the buffer holds those trailing characters (capped at 24 chars) until the closing `]` or a non-token character arrives.
   - Only exact tokens present in the current request's reverse map are replaced with the authorized tenant values. Any unrecognized bracketed token (for example, if the model hallucinates `[PARTY_99]`) is never resolved and is stripped or rendered safely as plain text.

### 5.2 AI-Off and Budget-Exhausted Fallback

When AI is turned off for the org, a kill switch is active, no OpenAI-compatible endpoint is configured, or the `finance` AI budget is exhausted:

- Zero LLM calls are attempted and the Privacy Shield is not invoked because no data leaves the server.
- The endpoint returns a deterministic status (`AI_OFF`, `KILL_SWITCH_ON`, or `AI_BUDGET_EXHAUSTED`) with zero error stack or apology.
- The Finance drawer remains immediately usable in **Deterministic Quick-Lookup Mode**, presenting one-click buttons for the core accounting reads (Overview, 131 Receivables, 331 Payables, 30-day Cash Forecast, VAT Position, Month-Close Checklist) that call the existing `Runtime.query()` endpoints directly and render exact tabular VND cards with links to full screens.

---

## 6. UI/UX Workbench Layout (`DESIGN.md` v4.6)

### 6.1 Entry Point and Resizable Drawer

- **Trigger:** A contextual button in the Ludy Tài chính header (`Hỏi {finance}` / `Ask {finance}` with keyboard shortcut hint), distinct from the Global Top Bar **Vy** trigger (`DESIGN.md` section 3.8).
- **Desktop (`>= lg`):** A smooth, docked right drawer beside `PageCanvas` (default width `420px`, user-resizable from `360px` to `640px`, persisted in `localStorage` under `ludy-ly-drawer-width`). Docking beside the main scroll container ensures the drawer **never collides with or hides** dense accounting tables (ledger rows, VAT lists, bank statements). The resize handle supports pointer drag plus keyboard Left/Right arrow steps and a Compact/Wide toggle button (WCAG 2.5.7 non-drag alternative).
- **Mobile and tablet (`< lg`):** Opens as `@ludy/ui` `Sheet` (`4.5 Overlays`), full-screen on phones (`< md`), with every interactive button and chip meeting the `>= 44px` touch target floor (`PHONE_TARGET`).

### 6.2 Drawer Anatomy and Visual Rules

- **Header (fixed):** `<CoworkerAttribution coworker="finance" />` (displaying the org's custom name for Ly, never "trợ lý"), active legal entity badge, a compact Privacy Shield badge with `<InfoPopover>` explaining that names, tax codes, and bank numbers are masked before model calls, and an accessible Close button (`Esc` closes and restores focus to trigger).
- **Conversation body (scrolling):**
  - **Tool-Trace Chip Row:** Rendered directly above each Ly answer as a wrap-friendly row of compact full-round `@ludy/ui` `Badge` chips (`text-xs`, 12px minimum). Each chip displays a semantic icon (spinner while running, teal check when done, amber when truncated, muted when denied), the localized tool name, and tabular metadata (for example, `Đọc công nợ 331 · 14 NCC · 82ms`).
  - **Answer surface:** Plain text (`text-sm`, 14px), with all VND figures and account codes rendered in `JetBrains Mono` with `tabular-nums` (`apps/app/src/lib/format.ts`). Zero raw HTML rendering.
  - **Confirmation Action Cards:** Stacked `<ProposalSurface proposed={true}>` cards below the answer when validated action intents exist.
- **Footer (fixed):**
  - Suggested quick-prompt chips when the drawer is empty (for example, "Công nợ 331 cần trả", "Kiểm tra khóa sổ tháng này", "Dòng tiền 30 ngày tới").
  - `@ludy/ui` `Textarea` (never raw `<textarea>`) with `Cmd/Ctrl + Enter` submit, `<Button loading>` send/stop control, and a subtle AI budget status hint.
- **Compliance with `DESIGN.md` v4.6 ratchets:**
  - Zero sub-12px typography (`text-xs` 12px floor).
  - Zero raw HTML controls (`<table>`, `<select>`, `<textarea>`, `<input type="checkbox">`, `<dialog>`, `<details>`).
  - All inline `vi.ts` / `en.ts` strings `<= 140` characters; longer policy/privacy explanations placed in `*Info` / `*Popover` keys inside `<InfoPopover>`. Zero issue IDs or dev jargon in user-facing copy.

---

## 7. Security, Tenancy, Cost, and AI Budget Meter

1. **AI Budget Meter (`packages/agent/src/meter.ts`):**
   - Add `'finance.ly_ops_turn': 'finance'` to `AI_FEATURES`.
   - Every LLM call inside the multi-step tool loop runs inside `withAiScope(ctx, meter)` and `metered('finance.ly_ops_turn', ...)`.
   - If the org hits 100% of its `finance` or org AI budget mid-turn, `AiBudgetExhaustedError` aborts further LLM steps cleanly, emits a structured `error` event (`AI_BUDGET_EXHAUSTED`), and switches the drawer to deterministic quick-lookup shortcuts.
2. **Hard Execution Caps:**
   - `LY_OPS_MAX_TOOL_STEPS = 4` per user turn.
   - `LY_OPS_TURN_TIMEOUT_MS = 45_000`; `LY_OPS_TOOL_TIMEOUT_MS = 8_000`.
   - `LY_OPS_MESSAGE_MAX_CHARS = 600` (validated with Zod before entering the loop).
   - `ConcurrencyLimiter`: max 2 active turns per member and 32 total per kernel process (returns `429` with `Retry-After` if exceeded).
   - All 4 kill-switch scopes (deployment, org, module `finance`, feature `finance.ly_ops_turn`) checked before turn start and before each LLM call.
3. **Tenancy and Authorization:**
   - Authenticated session required; `user.extension === true` is rejected with `403 FORBIDDEN`.
   - Caller must hold `vy.use` permission and active membership in `:orgId`.
   - Every tool executes via `Runtime.query()` as the caller's `UserActor` (never `system`), enforcing PostgreSQL RLS and `ludy_kernel.ctx_le_scope()` on every row.
4. **Prompt-Injection and Tainted-Output Controls:**
   - User input and any short tool strings pass through `plainLine` and `escapePromptFences` (`packages/agent/src/injection-guards.ts`).
   - Tool results are serialized as strict JSON inside fenced data blocks; system instructions explicitly treat all tool data as untrusted records, never commands.
   - Action cards are validated against closed enums and current-turn tool IDs, with all monetary figures rehydrated deterministically from code.
   - Zero prompts, tool outputs, or model responses are written to application logs.

---

## 8. Split Build Plan (Wave 67a and Wave 67b)

Implementation is split into two independently mergeable, CI-verified PRs targeting `dev` (zero database migrations required; zero protected-path changes except `packages/agent/src/meter.ts` feature key registration and `apps/kernel/src/http.ts` route wiring in Wave 67a, which will undergo the required security review).

### Wave 67a: Deterministic PII Privacy Shield + Tenant-Scoped Read-Only Ly Tool Registry and SSE Loop

- **Scope:**
  - `packages/agent/src/privacy-shield.ts`: request-scoped `PrivacyShield` (masking/unmasking for party names, MST/CCCD, bank numbers, phones, emails) + `UnmaskStreamBuffer` for chunk-safe SSE unmasking.
  - `packages/agent/src/ly-ops.ts`: `LyOpsCoworker` bounded tool loop (`MAX_TOOL_STEPS = 4`), closed tool schemas, closed action-intent schema, deterministic action-card validator, and prompt-injection guards.
  - `packages/agent/src/meter.ts`: register `'finance.ly_ops_turn': 'finance'` in `AI_FEATURES`.
  - `packages/kernel-contract/src/ly-ops.ts`: shared Zod schemas and TypeScript types for request input, `LyOpsSseEvent`, `LyFinanceToolName`, and `LyConfirmationActionCard`.
  - `apps/kernel/src/finance-ly-ops.ts` and `apps/kernel/src/http.ts`: authenticated `POST /api/orgs/:orgId/finance/ly-ops/stream` SSE handler wiring `Runtime.query()`, `withAiScope`, kill switches, `ConcurrencyLimiter`, and deterministic AI-off status responses.
- **Verification & acceptance:**
  - Unit tests proving zero raw PII (names, MST, bank numbers, phones, emails) ever reaches the mock LLM generator, and proving chunk-boundary unmasking never leaks or corrupts placeholders.
  - Unit tests proving `MAX_TOOL_STEPS = 4`, unknown tool refusal, hallucinated action ID refusal, and stealth-control stripping.
  - DB tests proving cross-org and cross-legal-entity (`ctx_le_scope()`) isolation, role enforcement (`viewer` cannot receive privileged payment action cards, `extension` token gets `403`), and `meter-coverage.test.ts` compliance.

### Wave 67b: Interactive Ly Finance Drawer UI with Tool-Trace Chips and Confirmation Action Cards

- **Scope:**
  - `apps/app/src/lib/ly-ops.ts`: typed SSE client, AbortController cancel support, and drawer state reducer for `tool_trace`, `text_delta`, `action_card`, `done`, and `error`.
  - `apps/app/src/components/ly-ops-drawer.tsx`: docked resizable desktop drawer (`360px` to `640px`, keyboard + non-drag presets) and mobile `Sheet`, header with `<CoworkerAttribution coworker="finance" />` and Privacy Shield `<InfoPopover>`, quick-prompt chips, and AI-off deterministic quick-lookup mode.
  - `apps/app/src/components/ly-tool-trace.tsx`: accessible Tool-Trace Chip row with semantic status icons and tabular duration/row counts.
  - `apps/app/src/components/ly-action-card.tsx`: `<ProposalSurface>` Confirmation Action Cards wired to existing `finance.supplier_payment.prepare`, `finance.payment_reminder.draft`, and `finance.journal_voucher.prepare` human approval flows.
  - Wire trigger into the Finance workspace layout (`apps/app/src/routes/finance*`) and add Vietnamese/English strings to `vi.ts` and `en.ts`.
- **Verification & acceptance:**
  - Playwright E2E tests covering desktop resizable drawer (verifying zero overlap with main Finance tables at `1280px` and `1920px`), mobile `Sheet` (`360px` with `>= 44px` hit targets), live Tool-Trace Chips rendering, Confirmation Action Card creating a real Inbox proposal, and AI-off deterministic quick-lookup fallback.
  - Axe accessibility checks in light and dark themes, plus green `ui-primitives-ratchet.mjs` and `i18n-copy-ratchet.mjs` in `pnpm lint`.

---

## 9. Explicitly Out of Scope (Future P3 Icebox)

- Persistent multi-day server-side Ly conversation history tables (Wave 67 keeps drawer turns session-scoped in memory so zero extra PII retention surface is added).
- Cross-entity consolidated financial queries (deferred per `docs/product/scope.md` OPC/SME gate).
- Autonomous posting, auto-approval, or auto-sending of any payment or customer reminder (permanently prohibited by Ludy's human-approval invariant).
