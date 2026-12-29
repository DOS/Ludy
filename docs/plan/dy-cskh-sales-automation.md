<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Dy AI CSKH & Sales Automation

> Plan for Epic [#13364](https://github.com/DOS/Ludy/issues/13364) and Slice 1 [#13371](https://github.com/DOS/Ludy/issues/13371). Owner approval recorded on 2026-12-28 (Decisions A1 and A2): invest in proactive AI automation for CSKH and Sales, auto-execute safe internal CRM triage/scoring/tagging/drafting, and keep every outbound customer message and quote behind explicit 1-tap human approval. Open-source AGPL architecture running on `docker compose up` with zero DOS-only services.

## 1. Product Fit and Smallest Slice

Vietnamese one-person companies and SMEs receive repetitive support questions and sales inquiries every day across Zalo, Facebook, Instagram, Telegram, WhatsApp, Email, and Website Help Center inquiries (`web_inquiry`). Staff lose time searching policy articles, retyping answers, and manually sorting hot buying leads from routine support questions.

Dy AI CSKH & Sales Automation upgrades **Dy** (`crm` coworker) into an autonomous background triage and grounded-draft engine while keeping a one-person business productive out of the box with zero mandatory configuration:

- **Monthly SME fit:** Serves daily/weekly customer support reply drafting, lead qualification, and follow-up workflows.
- **Zero-setup defaults:** Works immediately once an org has Inbox messages and published Help Center articles (`ludy_crm.help_article`, `#13306`-`#13308`). No pipeline setup or prompt engineering is required.
- **AI-off deterministic core:** With AI turned off (or budget exhausted / kill-switched), Inbox still displays matched published Help Center articles as 1-click quick-insert links and still computes deterministic keyword/signal lead intent, score (`0-100`), and internal tags.
- **Coworker boundary (DESIGN.md 1.1 and AGENTS.md):** Vy (`gm`) remains the single user-facing conversational Q&A and task-dispatch interface across Ludy. Dy operates autonomously in the background and surfaces cited drafts, lead triage badges, and proposals directly inside Inbox, Deals, and the approval queue. No screen adds `"Hỏi Dy"` buttons, coworker chat drawers, or chat switchers.

## 2. Owner Decision A2 Safety Boundary

Every capability in this epic follows a strict two-tier autonomy boundary:

| Category | Examples | Execution Policy |
|---|---|---|
| **Safe internal writes (`R1`, internal)** | Inbound intent classification (`support`, `sales_lead`, `pricing_quote`, `complaint`, `other`), lead fit score (`0-100`), tier (`hot`/`warm`/`cold`), concise non-PII rationale, internal triage tags, staging reply/follow-up/quote drafts | **Automatic** through `Runtime.execute()` under tenant RLS, audited with zero customer PII |
| **External customer communication & money (`R2`/`R3`, external)** | Sending Inbox replies, outbound emails, Zalo OA/ZNS messages, sending quotes, issuing discounts | **Human-gated** behind explicit 1-tap human insert/send or approval queue confirmation; AI NEVER auto-sends |

## 3. Three-Slice Architecture

| Slice | Scope | Key Guardrails |
|---|---|---|
| **Slice 1 (`#13371`)** | **Help Center RAG Cited Reply Drafts + Automatic Internal Lead Intent/Score Triage:** Strictly org-scoped retrieval over published `ludy_crm.help_article`, metered Dy cited reply drafts (`crm.help_center_reply_draft`), deterministic AI-off quick-insert article links, automatic internal lead intent/score/tags (`crm.lead_triage`) persisted on `ludy_kernel.conversation.dy_triage` via `Runtime.execute()`, and Inbox UI card + header badge. | Cross-tenant RAG isolation invariant test; published-only and non-archived-collection SQL + RLS filter; ADR-0018 `<<< >>>` fencing; fail-closed citation `articleId` allowlist validation; AI budget meter (`AI_FEATURES`); zero auto-send. |
| **Slice 2** | **Stale-Deal & High-Score Lead Automation Rules:** Org-configurable idle thresholds and trigger rules that automatically apply safe internal updates (tags, priority bump, follow-up tasks) and stage personalized follow-up drafts into the 1-tap human approval queue. | Respects email sequence pause guards (`#13305`), opt-out/suppression lists, AI kill switches, and human send approval. |
| **Slice 3** | **AI Quote Draft Prefill & Pipeline/CSKH Health Digest:** Prefill draft CRM quote line items from inquiry/meeting threads (NUMERIC / `decimal.js`, human review before send) plus Vy weekly pipeline & CSKH SLA digest. | Zero JS floating-point money math; ungrounded prices remain empty for human entry; Vy remains the sole digest/Q&A interface. Built: the prefill is `crm.quote.suggest` (#2698, #5889); customer care figures join the weekly sales summary Vy reads and the "Tuần rồi" card in #13654. |

## 4. Slice 1 Technical Design (`#13371`)

### 4.1 Strictly Org-Scoped Help Center RAG Retrieval

- Query `crm.dy_cskh.help_rag_source` executes inside the authenticated caller's tenant transaction (`ludy_tenant` + PostgreSQL RLS).
- SQL filters strictly by:
  - `a.org_id = ctx.orgId`
  - `a.status = 'published'`
  - `(a.collection_id IS NULL OR col.archived_at IS NULL)`
- Draft articles, archived articles, articles in archived collections, and rows from any other organization can never enter retrieval results or LLM prompts.
- Retrieval combines PostgreSQL accent-insensitive Vietnamese FTS (`ludy_kernel.search_vector` / `ludy_kernel.search_query`) with deterministic Vietnamese/English accent-folded token ranking over a bounded candidate set (`LIMIT 40` from SQL, top `5` excerpts passed to the model, top `3` matched links returned for UI quick-insert).

### 4.2 Metered Dy Cited Reply Draft (`crm.help_center_reply_draft`)

- Registered in `AI_FEATURES` (`packages/agent/src/meter.ts`) under the `crm` module budget and invoked strictly inside `withAiScope` + `metered('crm.help_center_reply_draft', ...)`.
- Both customer messages and Help Center excerpts are fenced inside `<<< >>>` per ADR-0018 with fence-run escaping (`escapePromptFences`).
- Model output is parsed strictly via Zod (`{ draft, citedArticleIds }`) and validated fail-closed:
  - Rejects empty/oversized drafts, stealth controls, invisible format characters, prompt markup leaks, autonomous action directives, raw HTML, and ungrounded URLs outside the retrieved org Help Center articles.
  - Deterministically verifies that every returned `articleId` in `citedArticleIds` exists in the exact org-scoped retrieved set. Any hallucinated, malformed, or cross-org `articleId` causes fail-closed refusal (`INVALID_CITATION`), and the caller gracefully falls back to deterministic matched article quick-insert links.
- Respects global AI kill switch, org kill switch, module (`crm` / `conversation`) kill switches, and `conversation_setting.auto_draft`.
- AI-off fallback: returns `draft: null` and `citations: []`, while still returning up to 3 `matchedArticles` (`articleId`, `slug`, `title`, `summary`, `publicPath`) so the human agent can 1-click insert verified Help Center links into the reply box.

### 4.3 Automatic Safe Internal Lead Triage (`crm.lead_triage`)

- Persisted in nullable `ludy_kernel.conversation.dy_triage jsonb` (object check constraint, column-level `GRANT UPDATE (dy_triage) TO ludy_tenant`), completely separate from human-applied `intent`/`intent_set_by`/`intent_set_at` so `conversation_intent_guard()` remains unchanged.
- Stores strictly non-PII structured triage state: `intent` (`support`, `sales_lead`, `pricing_quote`, `complaint`, `other`), `score` (`0-100`), `tier` (`hot`, `warm`, `cold`), concise non-PII `rationale` (`<= 240` chars), bounded allowlisted `tags` (`<= 5`), `source` (`ai` or `deterministic`), `lastSeq`, and `triagedAt`.
- Deterministic baseline classifier runs first (Vietnamese + English intent/buying/urgency/complaint signals), so triage always works even with AI off or budget exhausted.
- When AI is active, metered `crm.lead_triage` refines intent, score, tags (strict closed allowlist), and concise rationale (fail-closed against digits/phones/emails/links/HTML/prompt leaks), then persists through `Runtime.execute('crm.dy_cskh.triage_save', ...)` (`risk: 'R1'`, `sideEffect: 'internal'`, idempotent per `lastSeq`). Zero outbound messages are ever sent.

### 4.4 Inbox UI Integration (`apps/app`)

- **Header (`DyTriageBadge`):** Displays Dy's intent label and lead fit score pill (`0-100` + Hot/Warm/Cold) with a popover showing rationale, internal tags, and an optional refresh action.
- **Conversation list (`HotLeadBadge`, #13721):** Marks the hot buying leads (tier `hot`, intent `sales_lead` or `pricing_quote`) without opening the thread. One bounded read (`crm.dyCskh.hotLeads`, up to 50 threads per call) uses Dy's saved triage while no newer customer message arrived, else the signal rules on read: no model call, no write, the same with AI off. Resolved threads and threads a person labelled as something else get no mark.
- **Reply Composer (`DyHelpReplyCard`):** Positioned above the reply textarea using `ProposalSurface` and `CoworkerAttribution` (`coworker="sales"`). Shows Dy's cited reply draft with clickable Help Center citation links and a 1-tap **"Chèn vào ô trả lời"** button (populates textarea; human explicitly clicks Send). When AI is off, displays matched Help Center articles as 1-click quick-insert chips.
- Designed with semantic UI tokens for Light/Dark mode, responsive `1440px` desktop and `375px` mobile layouts, >= 44px touch targets, and full Vietnamese/English i18n parity.
