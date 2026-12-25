<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy AI Meeting Notes vs Top Global and Vietnam Competitors (2026-12-25)

Status: updated capability benchmark and **honest gap analysis** as of `2026-12-25` (Vietnamese edition: [meetings-competitors-and-ai-2026.vi.md](meetings-competitors-and-ai-2026.vi.md); earlier foundational research: [meetings-research.md](../plan/meetings-research.md)).

Evaluation lens: one-person companies (OPCs) and SMEs in Vietnam ([scope.md](../product/scope.md)). Every capability is judged by monthly small-business usefulness, zero-setup default UX, bot-free capture, open-source self-hostability (`docker compose up`, `AGPL-3.0`), AI budget transparency (`Vy` (`gm`) as the sole user-facing assistant, 100% core functionality with AI off, human approval for external messages, links, and money), and compliance with Vietnam Personal Data Protection Law `91/2025/QH15` and Decree `356/2025/ND-CP`.

> **Status legend:**
> - **LIVE (`v0.3.99`)**: shipped and verified live on Production (`6d7eadac45`, Batch 99, PR [#12941](https://github.com/DOS/Ludy/pull/12941))
> - **Merged `dev` (Batch 100)**: merged into `dev`, labeled `ready-for-prod`, awaiting next Production release
> - **In progress (4K)**: approved `2026-12-25`, currently in architecture/build
> - **Partial**: limited to paid tiers, beta, or partial coverage
> - **No**: not yet built or intentionally deferred to Icebox

---

## 1. Current Position of Ludy AI Meeting Notes (`2026-12-25`)

- **Shipped LIVE on Production (`v0.3.99`, `6d7eadac45`):**
  - **Bot-free multi-platform capture across all 4 clients:** Web (mic/tab), Chrome Extension (closed Shadow-DOM floating bar on Google Meet/Zoom/Teams + session retry queue, [#12817](https://github.com/DOS/Ludy/issues/12817)), Desktop App (macOS/Windows system audio including Zalo PC, Zoom/Teams desktop apps, smarter active-meeting detection, [#12818](https://github.com/DOS/Ludy/issues/12818)), Mobile App (in-person and offline recording + live scratchpad, [#12747](https://github.com/DOS/Ludy/issues/12747)), plus audio/video file import and post-meeting import from Google Meet, Zoom, and Microsoft Teams.
  - **Granola-style parallel live notes + Fathom-style 1-click moment markers:** Parallel user notes merged with transcript into grounded enhanced minutes (4H-2, [#12746](https://github.com/DOS/Ludy/issues/12746)) and canonical 5+1 live moment markers (`decision`, `pricing`, `action`, `risk`, `question` + `important`) synced across Web (`Alt+1..5`, [#12745](https://github.com/DOS/Ludy/issues/12745)), Mobile ([#12747](https://github.com/DOS/Ludy/issues/12747)), Extension ([#12817](https://github.com/DOS/Ludy/issues/12817)), and Desktop ([#12818](https://github.com/DOS/Ludy/issues/12818)).
  - **Native Business OS integration & post-meeting cockpit:** Auto-linking to Customer/Deal/Project (4F-2, [#12633](https://github.com/DOS/Ludy/issues/12633)), Post-Meeting Cockpit (4G-1, [#12685](https://github.com/DOS/Ludy/issues/12685)), Cross-Meeting Rollup by Customer/Deal/Project (4G-2, [#12686](https://github.com/DOS/Ludy/issues/12686)), Multi-Meeting Compilation Export Pack in A4 PDF / Markdown / Clean Share with linear-time PII and media-ticket redaction (4I-3, [#12819](https://github.com/DOS/Ludy/issues/12819) + [#12872](https://github.com/DOS/Ludy/pull/12872)), Smart Pre-Meeting Prep & 1-click Carryover Agenda on Web (4J-1, [#12886](https://github.com/DOS/Ludy/issues/12886)), and Mobile Today Meetings carryover summary & offline-friendly Action Checklist (4J-3, [#12888](https://github.com/DOS/Ludy/issues/12888)).
  - **Vietnamese-first AI, privacy & legal safety:** Live Copilot (4A), live translation reader, Highlight Reels & PDF export (4B), recording health & offline recovery (4F-1, [#12632](https://github.com/DOS/Ludy/issues/12632)), Vietnamese minutes templates, org glossary, transcript redaction, cross-meeting Q&A via `Vy` (`gm`) with grounded transcript citations, MCP server, approval-gated webhooks, explicit consent recording & 1-click Vietnamese recording notice, crypto-shredding deletion, AI budget meter, and 100% core functionality with AI off.
- **Merged on `dev` (awaiting Batch 100 `v0.3.100`):**
  - **4J-2 Web Centralized Post-Meeting Action Inbox** ([#12887](https://github.com/DOS/Ludy/issues/12887), [PR #12919](https://github.com/DOS/Ludy/pull/12919)): urgency quick filters (`All`, `Overdue`, `Today`, `This week`), specific member and meeting filters, inline Complete/Reopen with Undo, inline Due/Assignee quick edit, batched 1-click Push to Projects, and human-confirmable 1-click Push to CRM Follow-Up (strict RLS fail-closed on `taskId`).
- **In progress (Initiative 4K, approved `2026-12-25`):**
  - **4K-1:** Instant Full-Text Search with Vietnamese-friendly keyword highlighting and 1-click jump to exact audio second on Web.
  - **4K-2:** Highlight Clips Library filtered by Customer/Deal/Project and marker kind, with scrubbed citation copy and human-approved 1-click insert into Quote or Email drafts.
  - **4K-3:** Mobile Instant Search across meetings, transcripts, and marked moments with tenant-scoped offline cache search.

---

## 2. Ludy vs Top Global AI Meeting Notetakers

| Criterion | Ludy AI Meeting Notes | Granola | Fathom | Fireflies.ai | tl;dv | Krisp | Notion AI |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Core positioning** | Bot-free AI-first notetaker natively inside a full Business OS (CRM, Projects, eSign, Finance) | Premium bot-free notes expanded from human raw jottings | Best free unlimited Zoom/Meet/Teams recorder | CRM automation, company meeting memory, sales analytics | Clip sharing, multi-meeting reports, strict GDPR | #1 real-time noise cancellation + bot-free capture | Embedded inside Notion docs & project databases |
| **Bot-free capture (Web / Ext / Desktop / Mobile)** | **LIVE** (all 4 clients) | **Yes** (macOS, Win, iOS, Android, Watch) | **Partial** (bot-first; bot-free beta) | **No** (bot-first) | **No** (bot-first) | **Yes** (Desktop bot-free) | **Yes** (in-app bot-free) |
| **Zalo PC / In-person / Offline capture** | **LIVE** (Desktop Zalo PC + Mobile offline 4H-3/4J-3) | **Yes** (system audio + iPhone calls) | **No** (Zoom/Meet/Teams focus) | **Partial** (manual upload) | **No** (Zoom/Meet/Teams focus) | **Yes** (any desktop app) | **Partial** (mic capture) |
| **Parallel human notes expanded by AI (grounded)** | **LIVE** (4H-2) | **Market leader** | **No** | **No** | **Partial** (manual timestamp notes) | **No** | **Yes** |
| **1-click live moment markers during calls** | **LIVE** (5 canonical markers across all 4 clients) | **No** | **Yes** (strong highlight button) | **Partial** (post-call soundbites) | **Yes** (strong clip tagging) | **No** | **No** |
| **Vietnamese & VN-EN code-switching quality** | **LIVE** (Vietnamese-first templates + glossary; independent WER eval pending) | **Partial** (not VN-optimized) | **Partial** (basic) | **Partial** (VN listed; multi-language beta) | **Partial** (basic) | **Partial** (English-first) | **Partial** (16 languages; English-first diarization) |
| **Cross-meeting AI Q&A with grounded citations** | **LIVE** (via `Vy` (`gm`) + Customer/Project rollups) | **Yes** (workspace chat with citations) | **Yes** (Ask Fathom) | **Yes** (AskFred; consumes AI credits) | **Yes** (cross-meeting AI reports) | **Partial** (single-meeting focus) | **Yes** (Notion Q&A) |
| **Deep CRM / Projects / Quote / eSign / Finance workflow** | **LIVE** (native in 1 OS; 4J-2 1-click Projects/CRM push on `dev`) | **Partial** (external Zapier/MCP) | **Yes** (HubSpot/Salesforce/Close; full fields paid) | **Yes** (broad third-party CRM sync) | **Yes** (third-party CRM sync) | **Partial** (basic sync) | **Partial** (Notion-internal only) |
| **Multi-meeting compilation export by Customer/Project** | **LIVE** (A4 PDF, Markdown, Clean Share with PII scrub, 4I-3) | **Partial** (People/Company views) | **No** (single-call focus) | **Partial** (channel/topic views) | **Yes** (multi-meeting reports) | **No** | **Partial** (manual aggregation) |
| **Smart Pre-Meeting Prep & Carryover Agenda** | **LIVE** (Web 4J-1 + Mobile 4J-3) | **Partial** (past calendar notes) | **Partial** (basic list) | **Partial** (pre-call recap) | **Partial** | **No** | **Partial** (manual) |
| **Centralized Post-Meeting Action Inbox** | **Merged `dev`** (4J-2, Batch 100) + **LIVE** Mobile (4J-3) | **Partial** | **Partial** (basic list) | **Yes** (task tracker) | **Yes** (follow-up tracking) | **Partial** (per-meeting) | **Partial** (custom DB) |
| **Instant full-text search + Highlight Clips library** | **In progress (4K)** (basic search & reels LIVE) | **Yes** (search) | **Yes** (strong clips) | **Yes** (strong search & soundbites) | **Market leader** (clips & search) | **Partial** | **Yes** (workspace search) |
| **Hardware/DSP real-time noise cancellation** | **No** (relies on browser/OS AEC/NS) | **No** | **No** | **No** | **No** | **Market leader** | **No** |
| **Privacy, Law 91/2025 consent & Self-hosting** | **LIVE** (consent log, 1-click notice, crypto-shred, no AI training, AGPL self-host) | **Partial** (faced 2026 privacy suit) | **Yes** (US enterprise controls) | **Partial** (faced BIPA voiceprint suit) | **Yes** (strong EU GDPR) | **Yes** (on-device audio) | **Yes** (enterprise cloud) |
| **Pricing transparency & AI-off fallback** | **LIVE** (`0 VND`/seat open-source, AI budget meter, 100% AI-off core) | **Partial** (~`$14`/user; 30-day free cap) | **Yes** (free unlimited capture; Pro `$15-$25`/user) | **Partial** (`$10-$19`/user + AI credits) | **Partial** (paid seats) | **Partial** (2 free summaries/day; ~`$8`/user) | **Partial** (paid AI add-on/Business) |

---

## 3. Ludy vs Top Vietnam AI Meeting Solutions

| Criterion | Ludy AI Meeting Notes | MISA AMIS OneAI | 1Office AI Meeting | NoteX AI (Sota Labs) | MiRA / CIAXI | VAIS (Origin-M) / Viettel AI / FPT.AI / VNPT |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Product model** | Full end-user app + open-source SME/OPC Business OS (self-hostable) | Suite add-on inside MISA AMIS | Digital secretary inside 1Office suite | Standalone mobile/web AI meeting app | B2B enterprise demo-led product | Primarily **Speech-to-Text APIs/engines** for custom enterprise integration |
| **Zero-setup OPC / SME usability** | **LIVE** (1-person default, ready out of the box) | **Partial** (best if already on MISA) | **Partial** (best if already on 1Office) | **Yes** (`199k-499k VND`/month) | **Partial** (enterprise demo onboarding) | **No** (requires engineering team) |
| **Bot-free 4-client capture (Web/Ext/Desktop/Mobile)** | **LIVE** (all 4 clients + 5 live markers) | **Partial** (AMIS room/app) | **Partial** (inside 1Office) | **Yes** (Mobile + Web) | **Yes** (Desktop system audio + live translation) | **Partial** (depends on integrator) |
| **Vietnamese speech accuracy (3 regions + jargon)** | **LIVE** (VN-first + glossary; independent WER eval pending) | **Yes** (strong VN business context) | **Yes** (strong office VN) | **Partial** (self-reported `99.2%`, unverified independently) | **Yes** (VN + 60+ live translation) | **Market leaders in raw VN STT engines** |
| **Modern AI-first UX (parallel notes + live markers + cross-meeting Q&A + carryover prep)** | **LIVE** (4A-4J) + **4K in progress** | **Partial** (summary & basic task assignment) | **Partial** (summary & minutes) | **Partial** (summary, decisions, action items) | **Partial** (ChatGPT/Claude Q&A bridge) | **No** (STT layer only) |
| **Native CRM, Projects, Quotes, eSign, Finance integration** | **LIVE** (single OS + human approval) | **Yes** (MISA AMIS ecosystem) | **Yes** (1Office ecosystem) | **No** (standalone) | **No** (export-focused) | **No** (engine only) |
| **Open-source & self-hosted (`docker compose up`)** | **LIVE** (`AGPL-3.0`, customer-owned DB) | **No** (closed cloud) | **No** (closed cloud) | **No** (closed cloud) | **Partial** (enterprise on-premise quote) | **Yes** (enterprise on-premise contracts) |

---

## 4. Honest Gap Summary & Next Priorities

### Where Ludy already wins
1. **Native Business OS advantage:** Global leaders are standalone tools charging extra for brittle third-party CRM sync. Ludy connects approved meeting outcomes straight into CRM, Quotes, eSign, Projects, Finance, Calendar, and Inbox in one product with human approval.
2. **Global-grade UX built for Vietnam law and budgets:** Combines Granola's bot-free parallel notes, Fathom's 1-click live moment markers across all 4 clients, explicit consent & crypto-shredding aligned with Law `91/2025/QH15`, and self-hosted AGPL deployment.
3. **Predictable cost & AI-off reliability:** A 5-person SME paying for global tools spends roughly `2.0-2.6 million VND`/month for meeting notes alone; Ludy exposes an explicit AI budget meter and keeps 100% of core workflows usable with AI turned off.

### Real remaining gaps to close
1. **Instant full-text search & Highlight Clips library** *(actively being built in Initiative 4K)*: closes the remaining workflow gap with tl;dv and Fathom for 1-second quote retrieval and fast insertion into Quotes and Emails.
2. **Distribution polish (store & code signing):** publish updated Chrome Extension builds (`ext-v0.3.2` / `ext-v0.3.3` with 4I-1 floating bar) to Chrome Web Store, and obtain macOS/Windows code-signing certificates for frictionless Desktop App installation.
3. **Independent Vietnamese WER benchmark:** build a reproducible evaluation set on real Vietnamese SMB meetings (North/Central/South accents + English code-switching) to publish verified accuracy numbers instead of marketing claims.
4. **Hardware/DSP-grade real-time noise cancellation & sales coaching scorecards:** Krisp leads on raw audio denoising and Fireflies/tl;dv offer team sales scorecards; defer until core search, clips, and distribution polish are live.
