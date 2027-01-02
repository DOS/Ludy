# Uy AI Ads Autopilot Plan

This plan extends [docs/plan/ads-write.md](ads-write.md) and defines the 3-slice roadmap for **Uy AI Ads Autopilot** (Epic `#13363`), turning Ludy Ads into an end-to-end AI-first campaign planning, creative, and optimization loop built for Vietnamese one-person companies (OPCs) and SMEs.

## 1. Product Fit and Coworker Boundary

- **Target users:** One-person companies and small businesses in Vietnam running Meta Ads, Google Ads, or TikTok Ads with small monthly budgets and no dedicated media buyer.
- **Smallest slice:** One person can enter a plain Vietnamese or English product brief, set a VND daily or total budget cap, get structured multi-variant ad copy with deterministic policy/URL/budget checks, save the draft, and submit for 1-tap human approval using defaults with zero extra setup.
- **Coworker boundary (`DESIGN.md` 1.1):** **Vy** (`gm`) is the only conversational Q&A and task-dispatch interface across Ludy. **Uy** (`marketing`) is a hired autonomous operational coworker who prepares campaign drafts, multi-variant copy, creative assets, and optimization proposals inside domain screens and the approval queue. The Ads UI never adds "Hoi Uy" buttons, separate coworker chat drawers, or coworker chat switchers.
- **AI-off parity:** Every screen and workflow works cleanly when AI is switched off, paused by a kill switch, or over the monthly AI budget. Deterministic fallback builders generate valid multi-variant campaign drafts and enforce the same URL, VND budget, and policy rules without calling an LLM.

## 2. Owner Decision A2 Safety Model

Uy operates under a strict two-tier boundary:

| Action tier | Examples | Execution policy |
| --- | --- | --- |
| **Safe internal and read-only** | Brief-to-campaign draft generation, multi-variant copy and creative briefs, deterministic URL/private-IP/policy/budget lint, creative template generation, anomaly and ROAS commentary | Runs automatically (subject to AI budget meter and org kill switches). Never writes external platforms and never spends money. |
| **Spend-bearing or external write** | Launching a campaign (`ads.campaign.launch`), raising budgets (`ads.budget.raise`), extending flight schedules (`ads.schedule.extend`), enabling ad write switches, activating spend-modifying autopilot policies (`ads.autopilot.policy_activate`) | Strictly requires explicit 1-tap human approval (`kernel.proposal.approve`) with MFA step-up (P11), four-eyes when applicable (P10), and server-side spend cap enforcement (`ludy_ads.ad_spend_cap`). |

### Non-Negotiable Technical Invariants

1. **One write path:** Every draft save, proposal request, approval, and launch commitment executes through `Runtime.execute()` with `org_id` tenancy, `le_scope` legal-entity RLS, and audit logging (no raw brief or customer text in audit metadata).
2. **Money safety:** All budgets, spend caps, and max-spend totals are `NUMERIC` in PostgreSQL and decimal strings computed via `decimal.js` (`@ludy/l10n-vn`). JavaScript floating-point numbers are never used for VND or any currency amounts.
3. **Metered AI and tainted output:** Every model call lives in `packages/agent/src/` behind `withAiScope` and `metered('<feature>', ...)` (`ads.campaign_draft`, `ads.autopilot_draft`, `ads.creative_copy`, `ads.creative_image`, `ads.conversion_signal_health`, `ads.autopilot_note`). Prompts fence untrusted user briefs with ADR-0018 markers (`<<< >>>`), parse LLM output via strict Zod schemas, reject ungrounded figures, unsafe links, injection directives, and prohibited ad policy claims, and fall back deterministically when refused or unavailable.
4. **Deterministic pre-flight checks:** Before any draft is saved or submitted for approval, deterministic code verifies:
   - **Destination URL safety:** `https://` only, zero credentials, rejecting `javascript:`, `http:`, `localhost`, `.local`, `.internal`, single-label hosts, and private/loopback/link-local/unspecified IPv4 and IPv6 addresses.
   - **VND budget bounds:** Positive decimal string respecting currency precision, platform Int64 micro ceilings, VND daily floor advisory (`25,000 VND`), and org/account daily and monthly spend caps.
   - **Ad policy and copy lint:** Flags prohibited miracle medical cures, guaranteed-profit claims, excessive all-caps/punctuation spam, and platform character limits (Meta 40/125 soft, Google 30/90 soft, TikTok 100/100 hard, X 280 combined hard).
   - **Human approval gate:** Drafts cannot execute or spend until saved in `ludy_ads.ad_campaign_draft` and approved through `ads.campaign.launch` (`risk: R3`, `sideEffect: 'financial'`, `access: 'proposal'`).

## 3. Existing Foundation (Waves W1-W6 and K2-K4)

Ludy Ads already provides the core write rails and storage tables on `dev`:

- **W1-W6 (`ads-write.md`):** `ludy_ads.ad_campaign_draft`, `ludy_ads.ad_campaign_request`, `ludy_ads.ad_campaign_launch`, `ludy_ads.ad_spend_cap`, `ads.campaign.draft_save`, `ads.campaign.prepare_launch`, `ads.campaign.launch`, multi-platform validation (Meta, Google, TikTok, X, Sandbox), and spend-reducing live management commands.
- **Wave K2 (`#13207`):** Creative Asset Studio (`ad_creative_asset`, `ad_creative_request`, deterministic branded template fallback, media library binding).
- **Wave K3 (`#13208`):** Multi-platform synchronized campaign bundles (`ads.campaign.bundle_save`), MCP campaign draft preparation, and inline 1-tap approval (`InlineCampaignApproval`).
- **Wave K4 (`#13209`):** Autonomous stop-loss and budget guardrail engine (`ad_autopilot_policy`, `ad_autopilot_action`, `ads.autopilot_note`).

## 4. Three-Slice Uy AI Ads Autopilot Roadmap (`#13363`)

### Slice 1 (`#13370`): Plan + Brief-to-Campaign Draft & Multi-Variant Copy Engine + 1-Tap Approval Handoff + UI

- **Plan:** Author `docs/plan/ads-autopilot.md` establishing the 3-slice roadmap and Owner Decision A2 safety model.
- **Metered Agent Engine (`packages/agent/src/ads-campaign-draft.ts`):** Register `'ads.autopilot_draft': 'ads'` in `AI_FEATURES`, build a brief-to-campaign draft generator accepting Vietnamese/English product brief, target audience, platform, objective, daily/total VND budget caps (decimal strings), duration, and destination URL. Generates 3-5 multi-variant ad copy options (headline, primary text, CTA, hook, creative brief) plus targeting, with ADR-0018 prompt fencing, strict Zod parsing, taint/policy verification, and a 100% deterministic AI-off fallback (`buildDeterministicAutopilotDraft`).
- **Deterministic Checks & Money Safety (`packages/kernel-contract`, `modules/ads`, `apps/kernel`):** Harden `isSafeAdsHttpsUrl` against private IPs and local/internal hosts, add `lintAdsCopyPolicy` and VND floor warnings (`25,000 VND`) into `validatePlan`, add read-only `ads.campaign.autopilot_draft_source` query and `ads.generateAutopilotDraft` RPC wired through `withAiScope` + `Runtime.execute()` for saving (`ads.campaign.draft_save`) and 1-tap approval submission (`requestChange` -> `ads.campaign.launch`).
- **Campaign Draft Builder UI (`apps/app`):** Add a responsive, AI-on and AI-off **Campaign Draft Builder** panel inside Marketing Ads (`/$slug/ads/campaigns`) supporting `1440px` and `375px` viewports, Light and Dark semantic tokens, 44px touch targets, editable multi-variant copy cards with hooks and creative briefs, VND daily/total budget cap summary, deterministic check badges, Save Draft, and 1-tap **Gui duyet chay Ads** CTA wired into inline human approval.

### Slice 2 (Follow-Up): Creative Studio & Brand-Kit Autopilot Wiring

- Bind org brand-kit colors, logo/tagline rules, and catalog product metadata directly into Slice 1 brief-to-draft and Creative Asset Studio generation.
- Support auto-attaching approved org media library or generated creative variants per ad copy variant during draft preview and multi-platform bundle export.
  - Draft preview (`#13638`): each ad text has a Creative Studio picture picker. Approved pictures whose description matches the brief are attached by a deterministic word match (no AI call), and the person can change or remove them.
  - Brand color (`#13858`): Creative Studio pictures use the accent color saved in the eSign branding settings, the only brand color an org can set today. Template pictures use it exactly; Uy's picture prompt asks for it and for no logo.
  - Logo (`#14089`): a picture made by Uy or from a template has an "Add logo" action. The browser draws the logo saved for Social posts (`social.watermark`) on a copy, in the saved corner, size and opacity; the copy is a new draft picture that a person approves, and once approved the builder attaches it in place of the first picture. No AI call.
  - Catalog input (`#13676`): the brief can start from a CRM quote preset. Its name, description and VAT-inclusive price are written into the brief, where the person edits them, so the drafter's figure check accepts that price. No AI call.

### Slice 3 (Follow-Up): Scheduled CPA/ROAS Loop & Creative Fatigue Refresh

- Extend Wave K4 (`ad_autopilot_policy` / `ad_autopilot_action`) with scheduled CPA/ROAS evaluation against org targets and conversion feedback (Wave J1 CAPI).
- Detect creative fatigue (CTR decay / rising frequency) and automatically draft refreshed multi-variant copy proposals in the draft queue for 1-tap human approval; spend-reducing pauses obey configured guardrails while any budget increase or relaunch requires human approval.
