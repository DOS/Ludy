// SPDX-License-Identifier: AGPL-3.0-only
// The AI budget meter (#2382): every model call of Ludy goes through `metered`, which asks the deployment's meter
// whether the org may spend before the call and tells it what the call used after. At 100% of a budget the meter
// refuses a new call with AiBudgetExhaustedError; calls already in flight finish. The meter itself (the ledger, the
// budgets, the notices) lives in the kernel; this file is the one door to the model, so nothing can reach the endpoint
// without passing it:
//   - a call names its feature from AI_FEATURES, which also says which module's budget it counts against;
//   - the org (and the agent, when an agent run makes the call) and the meter that speaks for the caller's authority
//     (the API's user context, the worker's system context) come from the scope the caller entered with `withAiScope`,
//     never from a parameter the call could leave out; a call outside a scope is refused.
// packages/agent/test/meter-coverage.test.ts fails when a model call is made anywhere else, or a feature is not here.
// What the meter is given is ids, the feature key and the tokens the provider reported: never a prompt, the text of a
// document or a model's answer.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { NoObjectGeneratedError } from 'ai';
import { Decimal } from '@ludy/l10n-vn';

// Every use of a model, by feature key ('<module>.<what>'), with the module whose budget it counts against. A new use
// (Marketing's campaign drafts, Vy's reply drafts, the daily brief) is added here first.
export const AI_FEATURES = {
  'finance.invoice_extract': 'finance',
  'social.draft': 'social',
  'social.rewrite': 'social',
  'social.hashtags': 'social',
  'social.alt_text': 'social',
  'social.ideas': 'social',
  'social.summary': 'social',
  // Uy operational coworker triage for BYO social listening & review items (#9894): strict closed-enum sentiment, plain-text reason, optional reply draft, CRM follow-up suggestion; zero DB writes.
  'social.listening_triage': 'social',
  // Uy operational coworker label suggestions in Composer, QuickTagPopover, and LabelPicker (#10318): strict candidate ID intersection, max 3, zero DB writes.
  'social.label_suggest': 'social',
  // Uy operational coworker Inbox response-time bottleneck & workload imbalance digest + human-approved routing proposals (#12124, Wave D4): strictly PII-free aliases & aggregate counts, zero DB writes.
  'social.inbox_bottleneck_digest': 'social',
  // Uy operational coworker one-page campaign landing page copy draft (#12123): structured headline/benefits/offer/FAQ/CTA tainted draft, zero DB writes, human approves before Publish.
  'social.landing_page_draft': 'social',
  // Uy operational coworker grounded offer & FAQ copy draft for landing page mini-catalog (#12504, Wave G1): grounded strictly on attached catalog items, zero DB writes, always tainted=true.
  'social.landing_catalog_copy_draft': 'social',
  // Uy operational coworker grounded pre-drop teaser and last-call copy draft for flash sales & limited drops (#12849, Wave I5): grounded strictly on catalog prices/window/cap, zero DB writes, always tainted=true.
  'social.landing_flash_copy_draft': 'social',
  // Uy operational coworker promo & voucher campaign copy draft (#12387, Wave F1): margin-safe headline/post/chat/CTA tainted draft, zero DB writes or auto-sends.
  'social.promo_copy_draft': 'social',
  // Uy operational coworker workshop / group class invite & promo copy draft (#12628, Wave H2): tainted social/email draft, zero DB writes or auto-sends, deterministic AI-off fallback.
  'social.workshop_promo_draft': 'social',
  // Uy operational coworker Social quote post draft from an owner-approved 4-5 star verified testimonial (#12508, Wave G4): tainted draft, human approves before publishing.
  'social.testimonial_quote': 'social',
  // Uy operational coworker verified testimonials picker for Landing Page editor (#12508, Wave G4): strict allowlist ID intersection over owner-approved 4-5 star testimonials, deterministic AI-off fallback.
  'social.landing_testimonials': 'social',
  // Uy operational coworker placement-matched print-card headline and CTA copy draft for Offline-to-Online Campaign QR Studio (#12630, Wave H4): zero DB writes, always tainted=true, deterministic AI-off fallback.
  'social.campaign_qr_copy_draft': 'social',
  // Uy operational coworker starter multi-channel campaign kit draft (#12848, Wave I4): landing page + 3 social posts + email + promo suggestion strictly as tainted drafts for human review, zero auto-publish/send/spend, 100% AI-off fallback.
  'social.marketing_campaign_kit_draft': 'social',
  // Uy operational coworker post-campaign combined ROI brief (#12848, Wave I4): strictly zero-PII aggregates grouped by currency, grounded figures only, 100% deterministic AI-off fallback.
  'social.marketing_campaign_roi_brief': 'social',
  'crm.booking_schedule': 'crm',
  // Dy operational coworker grounded "Hàng đã về" restock notice draft (#12849, Wave I5): zero customer PII in prompt, grounded strictly on catalog price & org name, zero DB writes, always tainted=true.
  'crm.restock_waitlist_notice_draft': 'crm',
  // Dy operational coworker FAQ draft extraction from a resolved Inbox conversation (#13307, Help Center Slice 2): PII-scrubbed conversation messages only, zero DB writes, returns tainted draft for human editing and explicit publishing.
  'crm.help_article_draft': 'crm',
  // Dy operational coworker Help Center RAG cited reply draft for Inbox (#13371, Dy CSKH & Sales Slice 1): strictly org-scoped published Help Center excerpts fenced per ADR-0018, deterministic citation ID allowlist check, AI-off fallback to quick-insert links, zero auto-send.
  'crm.help_center_reply_draft': 'crm',
  // Dy operational coworker automatic safe internal lead intent classification, fit score (0-100), rationale, and tagging (#13371, Dy CSKH & Sales Slice 1): Owner Decision A2 safe internal write via Runtime.execute(), zero outbound sends, deterministic AI-off fallback.
  'crm.lead_triage': 'crm',
  // Dy operational coworker stale-deal personalized follow-up draft generator (#13463, Dy CSKH & Sales Slice 2): ADR-0018 fenced deal/activity/quote context, fail-closed Zod + anti-fabrication price/discount/link guards, 100% deterministic VI/EN AI-off fallback, strictly human-in-the-loop (zero auto-send).
  'crm.deal_followup_draft': 'crm',
  // The reply drafts of the conversation core (CV8, #2310).
  'conversation.draft': 'conversation',
  // Uy/Dy weekly repeated-question FAQ mining & suggestion drafting (#12306, Wave E4): PII-scrubbed cluster samples only, zero DB writes, tainted proposals require explicit owner/admin approval.
  'conversation.faq_mining': 'conversation',
  // Dy weekly/on-demand uncaptured high-intent comment rule suggestions (#12845, Wave I1): PII-scrubbed, phone-redacted comment clusters only, zero DB writes, tainted proposals require explicit owner/admin approval.
  'conversation.comment_rule_suggest': 'conversation',
  // Dy's voice-note transcription and PDF/Office file summary for customer inbox attachments (#9833).
  'conversation.attachment_transcribe': 'conversation',
  'conversation.attachment_summary': 'conversation',
  // Vy's daily brief on Home (#2383): it spans the apps, so it counts against the kernel's own budget line.
  'today.brief': 'kernel',
  // Vy's "Tuần này" on Home (#3257, Vy plan C5): the status of the last 7 days written from figures that code computed in the member's own context, and dropped sentence by sentence when it states a number they do not hold.
  'today.weekly': 'kernel',
  // Interactive coworker chat routed through an external agent gateway (#5681, #5673): counts against kernel budget and requires withAiScope.
  'kernel.coworker_chat': 'kernel',
  // Pillar 3 External MCP Connectors read-only tool invocation by Vy (gm) (#11758): counts against kernel budget and requires withAiScope.
  'kernel.external_mcp_tool': 'kernel',
  // Unified Calendar Slice 3 (#13333): metered Vy scheduling proposals (optimal shared slots, conflict reschedules, pre-meeting briefs) grounded strictly on deterministic candidates; always tainted, human approval required.
  'vy.calendar_schedule': 'kernel',
  // Vy Routines Slice 1 (#13418, Refs #13366): metered Vietnamese executive synthesis over deterministic routine reads with deterministic AI-off fallback; always tainted, human approval required for R2/R3 actions.
  'vy.routine_synthesize': 'kernel',
  // Vy Routines Slice 3 (#13556, Refs #13366): bounded zero-tool natural-language routine draft parser with deterministic Vietnamese/English AI-off fallback; pure preview, zero DB writes, always tainted=true.
  'vy.routine_draft_parse': 'kernel',
  // Ludy Flows Slice 2 (#13534, Refs #13365): zero-tool structured AI step runners (classify, extract, summarize, draft) with ADR-0018 nonce fencing, 4-level kill switches, and deterministic AI-off fallback; always tainted.
  'flows.classify': 'kernel',
  'flows.extract': 'kernel',
  'flows.summarize': 'kernel',
  'flows.draft': 'kernel',
  // The AI coworker's campaign drafts for running ads (W1b, #2295): the creative part only, never money.
  'ads.campaign_draft': 'ads',
  // Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): brief-to-campaign draft and 3-5 multi-variant copy engine with deterministic AI-off fallback; zero DB writes, human approval required before spend.
  'ads.autopilot_draft': 'ads',
  // Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363): CPA/ROAS optimization loop, creative fatigue detection & 1-tap VND proposal rationales with deterministic AI-off fallback; strictly grounded numbers, zero auto-spend.
  'ads.optimization_proposals': 'ads',
  // AI Creative Asset Studio (Wave K2, #13207): metered 3-variant Vietnamese ad copy and OpenAI-compatible image generation.
  'ads.creative_copy': 'ads',
  'ads.creative_image': 'ads',
  // Uy operational coworker outbound Conversions API signal-health & EMQ advisor (#13108, Wave J1): strictly zero-PII aggregates, deterministic AI-off fallback, zero DB writes.
  'ads.conversion_signal_health': 'ads',
  // Uy operational coworker plain-Vietnamese commentary for Uy Autopilot stop-loss, rebalance, and escalation log entries (#13209, Wave K4): strictly grounded numeric telemetry, deterministic AI-off fallback, zero DB writes.
  'ads.autopilot_note': 'ads',
  // The Inbox's suggestions (CV3, #2306): the intent of a conversation, and which contact a customer most likely is.
  'conversation.intent': 'conversation',
  'conversation.contact_rank': 'conversation',
  // Dy's task title suggestion in "Tạo việc" from a conversation (CV3, #6577): reads bounded thread facts only, returns an editable tainted title.
  'conversations.task_title_suggest': 'conversation',
  // The finance coworker's wording of a payment reminder (#2488): the lead-in and the closing only, never a fact of the books.
  'finance.payment_reminder': 'finance',
  // Ly's 3-stage, multi-channel (Email + Zalo OA) polite payment reminder wording (#7985, Wave 63b): lead-in and closing only, zero figures/PII.
  'finance.reminder_draft': 'finance',
  // The meetings coworker's wording of a follow-up email after a meeting (L3, #2590): the lead-in and the closing only, told none of the meeting's content.
  'meetings.followup_words': 'meetings',
  // The meetings coworker's wording of the reminder for an overdue action item (#6055 step 2): the greeting and the closing only, told no content of the meeting, the item or the business.
  'meetings.reminder_words': 'meetings',
  // The finance coworker's sentence on the Kế toán overview (#2631): written from the aggregated figures only, and dropped when it states a number they do not hold.
  'finance.overview_explain': 'finance',
  // The finance coworker's note on the month-close checklist: it puts the open items in the order to do them and says why, told which items are open and no count or date; refused when it states a number, a date, a link, a promise or a done step, or when its order is not exactly the open items.
  'finance.month_close_explain': 'finance',
  // Ly's 1-page month-end executive brief (#7930, Wave 64b; Refs #7891): reads aggregate counts, risk score, ratios, and closed codes only (zero PII), outputs hedged summary + 1-3 grounded topActions, with deterministic AI-off fallback.
  'finance.month_end_summary': 'finance',
  // Ly's Auto-Close Autopilot executive brief (#13374, Wave 31-1): strictly zero-PII aggregate counts, regime, account codes, and decimal totals only; deterministic fallback when AI is off or over budget.
  'finance.close_autopilot_brief': 'finance',
  // Ly's 3-way reconciliation discrepancy brief (Wave 36-2, #13684): strictly zero-PII bucket counts and severities only (no names, MSTs, emails, invoice numbers, or amounts); deterministic fallback when AI is off or over budget.
  'finance.portal_three_way_brief': 'finance',
  // Wave 31-3 Vy -> Ly draft-only action-proposal dispatcher (#13376): classifies task text into the 3 draft-only kinds and allowed read-only LY_FINANCE_TOOLS; deterministic fallback with AI off; zero ledger/send/bank side effect.
  'finance.vy_ly_dispatch': 'finance',
  // Ly's autonomous tax calendar priority brief (#9886, Wave 5A-1; Refs #9885): reads strictly PII-free counts, obligation codes, periods, daysLeft, and readiness states only (zero amounts/names/tax codes), outputs hedged summary + 1-3 grounded topActions, with deterministic AI-off fallback.
  'finance.tax_calendar_brief': 'finance',
  // The finance coworker's note on the year-end checklist (#5283): it puts the open items that can be done now in the order to do them and says why, told which items are open and no count, date or amount; refused when it states a number, a date, a link, a promise or a certainty, a done step or advice about money, or when its order is not exactly the open items.
  'finance.year_end_explain': 'finance',
  // The finance coworker's plain-words explanation of the household annual PIT worksheet 02/CNKD-TNCN-QTT (#5293): reads the worksheet result only (zero PII), explains where revenue, the six cost groups, rate band, withheld/prepaid tax, 30% cut memo and holds come from; refused on ungrounded figures/percentages/dates, links, legal/filing/payment commands, promises, urgency or formatting.
  'finance.household_qtt_explain': 'finance',
  // The finance coworker's possible reason per flagged expense line on the expense variance card (#4392): code found which costs moved and who is behind them; the model is told no figure at all (a fixed kind of expense, the direction, a supplier name when it may be told, the kind of voucher, single or several) and a note is dropped when it states any number, date or name it was not given, claims certainty or is not marked as a possibility. A read; a person decides.
  'finance.expense_variance_note': 'finance',
  // The finance coworker's possible thing to look at per hit of the monthly review of unusual posted entries (#5182): code found the entries by five deterministic rules and computed every figure; the model is told fixed labels only (no figure, date, account code, voucher number or name) and its note is refused when it states a number, a date or a name, says the entry is wrong, advises or is not marked as a possibility.
  'finance.unusual_entries_note': 'finance',
  // The finance coworker's sentences on the quarter card (#5183): code computed every figure and how each moved; the model is told only fixed row names and movement labels (rose, fell, steady, first time, none), never a figure, a date, a code or a name, and a sentence is dropped when it states any of those, a cause, a promise or advice. A read; a person decides.
  'finance.quarter_summary_note': 'finance',
  // The finance coworker's explanation of the quarterly CIT estimate worksheet (#6710): code computed every figure and the rate; the model is told only those and the two dates, and its text is refused as a whole when it states anything else, a promise, advice or a done-claim. A read; a person decides.
  'finance.cit_estimate_note': 'finance',
  // Ly coworker's in-screen Foreign Contractor Tax (Circular 103/2014 & Form 01/NTNN) classifier (#8574, FCT-2): reads PII-free structured candidate facts only (row alias, currency, tax-code flag, closed vendor hint), strictly validates against the 8 Circular 103 categories + net/gross, falls back deterministically when AI is off, never writes to DB/ledger.
  'finance.fct_classify': 'finance',
  // Ly coworker's in-screen TT45 Capitalization Guard classifier (#10815): reads PiiShield-sanitized item description, closed amount band, and 3-digit expense prefix only (zero vendor names, MST, bank/contact PII, or exact VND), validates closed verdicts and useful-life month bounds, falls back deterministically when AI is off, never writes to DB/ledger.
  'finance.capitalization_guard_classify': 'finance',
  // Ly coworker's in-screen tax-risk explanation drafter & supporting-document checklist (#8646, RISK-3): reads PII-free closed finding labels & structural buckets only (zero amounts, party names, MSTs, or memos), rejects digits/URLs/HTML/promises, falls back deterministically when AI is off, never writes to DB.
  'finance.tax_risk_explanation_draft': 'finance',
  // Ly coworker's in-screen 1-page Owner Tax Confirmation Brief readiness note (#8734, BRIEF-3; Refs #8572): reads PII-free booleans, risk bands, and counts only (zero raw VND amounts, party names, or tax codes), rejects digits/amounts/URLs/HTML/promises, <= 350 chars, falls back deterministically when AI is off, never writes to DB.
  'finance.owner_tax_brief': 'finance',
  // Ly coworker's optional zero-PII advisory note accompanying the 5-line Vietnamese CFO Flash Report draft (#13401): reads strictly PII-free booleans, risk band, and missing-source flags (zero raw VND amounts, party names, or tax codes), rejects digits/currency/URLs/HTML/promises, <= 280 chars, falls back deterministically when AI is off, never writes to DB.
  'finance.cfo_flash_report': 'finance',
  // Ly coworker's metered grounded AI prose helper for the monthly tax-to-GL variance explanation memo (Wave 39-3, #13831): masks outbound PII while preserving amounts/%, verifies every numeric token against server-computed facts, rejects HTML/links/promises, and falls back deterministically when AI is off.
  'finance.variance_memo_draft': 'finance',
  // Ly coworker's metered PII-free Supplier Risk & 5M Split-Invoice executive summary (Wave 7A-1A, #10814): reads strictly aggregate finding counts and total VAT/CIT exposure VND only (zero vendor names, zero MSTs, zero raw descriptions), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.supplier_risk_summary': 'finance',
  // Ly coworker's metered PII-free CIT Expense Evidence Checklist executive summary (Wave 8A-1, #11093): reads strictly aggregate counts by category/status and total CIT exposure VND only (zero vendor names, zero MSTs, zero invoice numbers, zero UUIDs), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.cit_evidence_summary': 'finance',
  // Ly coworker's metered strictly PII-free Tax-Audit Dossier readiness brief (Wave 8B-1, #11096): reads strictly scope/period, 5-folder file counts, 7-account closed statuses, and missing-source counts only (zero VND amounts, zero vendor names, zero MSTs, zero document IDs/UUIDs), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.tax_dossier_readiness': 'finance',
  // Ly coworker's metered PII-free Working Capital (DSO/DPO), AR/AP Aging & Concentration executive commentary (Wave 7C-2A, #10960): reads strictly aggregate aging buckets, DSO/DPO/gap days, Top-3 concentration percentages, and watchlist aggregate count/VND only (zero party names, zero MSTs, zero contact details), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.working_capital_commentary': 'finance',
  // Ly coworker's metered strictly zero-PII overhead allocation note (Wave 30-3, #13358): explains allocation weights and spread from anonymized aggregates only (zero project codes/names, zero party names, zero UUIDs), deterministic fallback when AI is off, tainted output disclaimer, never writes to DB.
  'finance.costing_allocation_note': 'finance',
  // Ly coworker's metered PII-free Inventory Capital Health executive commentary (Wave 8C-1, #11094): reads strictly aggregate GL/sub-ledger balances, 60/90/180d+ aging totals, DIO days, negative-stock/unpriced/unclosed counts, and TT48 TK 2294 readiness flags only (zero SKU names/codes, zero supplier names, zero document IDs), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.inventory_health_commentary': 'finance',
  // Ly coworker's metered PII-free Comparative Financial Statement Variance commentary (Wave 7C-1A, #10958): reads strictly aggregated statement line codes, numeric deltaVnd/deltaPct, and period labels only (zero counterparty names, zero MSTs, zero voucher descriptions), falls back deterministically when AI is off or capped, never writes to DB.
  'finance.statement_variance_commentary': 'finance',
  // The finance coworker's draft of open invoices behind an opening balance from a pasted customer/supplier debt statement (#6907, Refs #6898): tainted candidate rows checked deterministically by code, never written until a person reviews and saves.
  'finance.opening_invoice_draft': 'finance',
  // The finance coworker's proposal of which candidate purchase documents already in Ludy settle an open 141 staff advance (#6927, Refs #6916): closed candidate list, deterministic decimal.js balance cap and injection checks, human approves via journal voucher.
  'finance.advance_settle': 'finance',
  // The finance coworker's Tier 2 fallback document classification for ambiguous uploaded files unresolved by Tier 1 deterministic rules and Tier 1.5 org-learned memory (Wave 66a, #7989): strict Zod JSON + injection guards, never auto-posts.
  'finance.intake_classify': 'finance',
  // The accounting coworker's note on the 30/60/90-day cash forecast (#4391): written from the figures and dates code computed, in words only (it states no figure and no date, the card carries them), and refused
  // when it holds a digit, a link, advice about money or a promise.
  'finance.cash_forecast_explain': 'finance',
  // The accounting coworker's hedge-worded monthly expense budget alert (Wave 65b; Refs #7892): written from aggregate-only category facts (zero PII), in words only; refused on digits, dates, links, advice, promises, or unhedged text.
  'finance.budget_alert': 'finance',
  // Ly's PII-free upcoming recurring sales billing & overdue draft brief (#10100, Wave 5C-A1; Refs #10099): aggregate counts/VND totals only, deterministic AI-off fallback.
  'finance.recurring_sales_brief': 'finance',
  'finance.document_request_assist': 'finance',
  // The accounting coworker's words on an original (XML) that arrived after its invoice was posted and differs from it or is not verified (#2376): code compared them and the card shows every figure; the model is told closed codes only (which totals differ and which way, whether the lines line up, the signature state), never an amount or a word of the original, and its text is refused as a whole when it holds a digit, a link, a promise, a claim that something was done, advice or a verdict.
  'finance.original_difference_note': 'finance',
  // The accounting coworker's reading of a question about the books on the Kế toán screen (#5181): it chooses one entry of a closed catalogue of existing reads and a period kind (never a date or a figure), and may add one short sentence that holds no
  // number, date, name, advice or promise. Code validates the choice, resolves the period and runs the read as the asking member; a person reads the card.
  'finance.ask_books': 'finance',
  // The finance coworker's Tier 2 fallback natural-language action draft parser (#8065, Wave 68a): runs only when Tier 1 deterministic parser returns null; strict closed-enum Zod + PiiShield + injection guards; zero writes.
  'finance.ly_action_draft': 'finance',
  // The finance coworker's Tier 2 fallback custom Excel export template builder (#8066, Wave 68b): runs only when Tier 1 deterministic mapper matched <2 columns or left unmatched tokens; closed-catalog Zod + injection guards; zero writes.
  'finance.export_template_suggest': 'finance',
  // The finance coworker's sentence naming the late sales invoices of a VAT working and their original periods (#3540): written from invoice numbers and periods only, dropped when it names one that is not in the lists.
  'finance.vat_late_explain': 'finance',
  // The finance coworker's plain-words note beside the VAT return worksheet 01/GTGT (#5422): told closed facts only (flags and enums derived by code, no amount, count, date or name); refused on any figure, date, link, verdict, advice, promise, urgency or claim the facts do not hold.
  'finance.vat_working_explain': 'finance',
  // The finance coworker on stock (#2514): which item of the org a line of an invoice or an order is most likely about (it only suggests; a person confirms), and the wording of a reorder
  // message to a supplier from the item names and quantities it was given (a figure, link or address it was not given refuses the text).
  'finance.stock_match': 'finance',
  'finance.stock_reorder': 'finance',
  // The finance coworker on a sales e-invoice draft (#2505): the lines, the VAT rate the text states and the customer it is for, proposed from a text a person typed or pasted. A figure the text
  // does not hold, or a rate the invoice date does not allow, refuses the proposal; a person reads the whole draft and issues it.
  'finance.einvoice_draft': 'finance',
  // The accounting coworker's plain-Vietnamese reason for the VAT rate a correcting e-invoice proposes (#3709): code decided the basis and the rate, a person confirms; the model is told the nature, two
  // dates and the rates only, and its text is refused when it states a figure or a rate the facts do not hold.
  'finance.einvoice_rate_explain': 'finance',
  // The accounting coworker's plain-Vietnamese explanation of the surplus of a count of stock (#3712 slice 2b): code reads the items, the amount and the supplier the goods were last received
  // from, and its text is refused when it states a figure the facts do not hold, advises an account or claims a step was done.
  'finance.stock_surplus_explain': 'finance',
  // The accounting coworker's plain-language explanation of per-entity stock costing methods (#7039, Refs #2525, Build 14a): told only fiscal year, method enum, lock state, and household flag (zero PII or figures); deterministic fallback when AI is off.
  'finance.stock_costing_explain': 'finance',
  'finance.stock_transfer_suggest': 'finance',
  'finance.stock_expiry_alert': 'finance',
  // The accounting coworker's plain-language brief on marketplace stock write-back blockers, zero-out warnings, and failed/ambiguous pushes (#7362, Refs #2525, #2499; Build 14e-3).
  'finance.marketplace_stock_anomaly': 'finance',
  // The accounting coworker's plain-language review memo for unposted POS preview -> R3 draft voucher proposals (Wave 41-3, Refs #14018).
  'finance.pos_draft_memo': 'finance',
  // The accounting coworker's proposal of the reason code of an adjusting or replacing e-invoice (#3690): the model answers a number into the list of Appendix XVII codes it is shown, so a code outside
  // the list cannot come out; its one-line why is refused when it states a figure the note, the lines or the labels do not hold. A person confirms by starting the correction.
  'finance.einvoice_reason_suggest': 'finance',
  // The finance coworker on payroll (#2534): prepare the month from the diff of last month, put the anomalies code found in a sentence, explain one payslip. The model sees the pseudonymized sheet only
  // (an alias per employee, fixed component labels and amounts); every text is refused when it states a figure it was not given, and a person decides.
  'finance.payroll_prepare': 'finance',
  'finance.payroll_flag': 'finance',
  'finance.payroll_explain': 'finance',
  // The finance coworker's pre-export compliance review for Sổ quản lý lao động and Báo cáo 01/PLI (#3372): code computes every finding and count, and the model summarizes pseudonymized readiness.
  'finance.labor_check': 'finance',
  // The finance coworker's one line on why a bank statement line may be a payroll payment (#2532): code decided by the amount, the model only words it from the kind, month, amount and date (no name, no
  // description, no account); a line that states a figure it was not given is refused, and a person asks for the payment and approves it.
  'finance.bank_match_explain': 'finance',
  'finance.bank_line_account': 'finance',
  // Ly self-learning expense categorization rule keyword normalizer (Wave 31-2, Refs #13375): receives only sanitized memo tokens (emails, URLs, handles, markup, and digit runs removed), never posts or activates rules, and falls back deterministically when AI is off or over budget.
  'finance.expense_keyword_normalize': 'finance',
  // The finance coworker's one line on the Sàn screen (#2516 slice E): code read the facts from the books (settlements waiting to be posted, what the platforms owe, fees awaiting an invoice), the model
  // only words them from those four numbers; a line that states a figure it was not given, a link, or says something was posted, approved or paid is refused. A read, never a post.
  'finance.marketplace_line': 'finance',
  // The finance coworker's one line above the received invoices to pay (#3113 S4c): code read the facts (how many invoices wait, their total, the oldest date, how many are of a supplier whose bank account
  // changed recently), the model only words them; a line that states a figure it was not given, a link, advice, or says something was paid or sent is refused. A read, it asks for no payment.
  'finance.supplier_payable_line': 'finance',
  // The finance coworker's one line above the MISA export check (#3848 slice B): code ran the deterministic check over the rows of the file and counted what it found per kind, the model only explains those
  // counts (what each kind means in MISA and how to fix it in Ludy); a line that states a number it was not given, sets a count against the wrong kind, has a link or says something was fixed is refused. A read.
  'finance.misa_check_line': 'finance',
  // The finance coworker's notes on the AMIS preview (#3904, S5 of #3854): code built the preview and listed its blockers, the model only words what each KIND of blocker on the list means in AMIS and how to fix it in Ludy,
  // told the set of kinds and nothing else (no count, voucher, item or party); a note with a number, a link, a claim that something was done or a promise is dropped. A read: the list decides, a person sends.
  'finance.misa_amis_blocker_notes': 'finance',
  // The finance coworker's notes under the Sàn table (#3711 slice 7): code read, per platform, the fees waiting on its 331, how old the oldest is and whether that is past one settlement cycle; the model only
  // words what that means, told those figures per numbered row and no platform name; a note with a number that is not its row's, a name, a link, a claim that something was done or a promise is dropped. A read.
  'finance.marketplace_fee_note': 'finance',
  // The finance coworker's note on a pending marketplace settlement or payout proposal (#4389): code read the stored proposal and computed every figure in whole dong; the model words them in at most three sentences, told no platform, party, order, buyer or date; a text with a number that is not given, a link, a claim that something was done, a promise or advice on an account is refused as a whole and the screen shows a fixed template. A read.
  'finance.marketplace_proposal_note': 'finance',
  // The finance coworker's proposal for which standard field each column of a marketplace order report is, when no profile knows its header (#3850): told only the header texts and masked sample shapes of the
  // columns that are not buyer data; the proposal is read against the real file by code and confirmed by a person. A read.
  'finance.stock_columns': 'finance',
  // Metered zero-PII masked-shape column-mapping suggestion for manual cash-forecast CSV/XLSX import (#13683).
  'finance.cash_forecast_columns': 'finance',
  // The sales coworker's guess at the company a contact works at (#2438): only ranks the companies whose name matches the address a contact writes from.
  'crm.company_rank': 'crm',
  // The sales coworker's proposal for the lines of a quote (#2698): from the deal, what the customer wrote and the earlier quotes to them; a price no source holds stays empty, and a person applies each line.
  'crm.quote_suggest': 'crm',
  // Dy's tainted direct sales-order draft extracted from an Inbox chat conversation (Wave D1, #12121): read-only, grounded in customer words, earlier lines, presets, and active stock catalog; human reviews and submits.
  'crm.chat_order_suggest': 'crm',
  // Dy's payment reminder lead-in and closing for an unpaid confirmed sales order (Wave E1, #12303): told no figures, transfer codes, links, or names; exact order facts are composed by code with deterministic AI-off fallback.
  'crm.order_payment_reminder': 'crm',
  // Dy's deposit payment reminder lead-in and closing for an awaiting-deposit public booking (Wave F2, #12388): told no figures, transfer codes, links, or visitor PII; exact booking deposit facts are composed by code with deterministic AI-off fallback.
  'crm.booking_deposit_reminder': 'crm',
  // Dy's prepaid service pack renewal reminder lead-in and closing (Wave G2, #12506): told no pack names, session counts, prices, expiry dates, links, or customer PII; exact balance facts are composed by code with deterministic AI-off fallback.
  'crm.service_pack_renewal': 'crm',
  // Dy's group session waitlist seat-opening offer lead-in and closing (Wave H2, #12628): told no session names, seat counts, times, locations, links, or attendee PII; exact session facts are composed by code with deterministic AI-off fallback.
  'crm.group_session_waitlist_offer': 'crm',
  // Dy's digital gift card / prepaid store credit expiry reminder lead-in and closing (Wave H3, #12629): told zero card codes, balances, expiry dates, links, or customer PII; exact balance facts are composed by code with deterministic AI-off fallback.
  'crm.gift_card_expiry_reminder': 'crm',
  // Uy's seasonal Vietnamese digital gift-card promotional copy draft (Wave H3, #12629): told only closed occasion/locale enums (zero digits, prices, links, or PII); preset VND denominations are composed by code with deterministic AI-off fallback.
  'crm.gift_card_promo_copy': 'crm',
  // Uy's monthly CTV / KOC affiliate promo-kit copy draft (Wave I3, #12847): told only closed locale/boolean flags (zero digits, codes, rates, links, or PII); deterministic AI-off fallback.
  'crm.affiliate_promo_kit': 'crm',
  // Dy's monthly CTV / KOC affiliate commission statement email lead-in and closing (Wave I3, #12847): told only closed locale/status flags (zero digits, codes, amounts, links, or PII); deterministic AI-off fallback.
  'crm.affiliate_settlement_notice': 'crm',
  // Dy's inbox reply wording suggesting a customer's active self-service portal hub link (Wave F3, #12389): told only locale and inquiry topic categories (zero PII, messages, numbers, or URLs), with deterministic AI-off fallback.
  'crm.customer_portal_suggest': 'crm',
  // Dy's grounded R2 apology & recovery reply draft for low 1-3 star CSAT feedback (#12508, Wave G4): fenced untrusted comment, forbids inventing refunds/discounts/links, deterministic VI/EN AI-off fallback, human approves before sending.
  'crm.csat_recovery': 'crm',
  // Dy's grounded R2 empathetic reply draft for sales order return/exchange/warranty claims (#12631, Wave H5): fenced untrusted reason/evidenceNote, forbids unauthorized refund/voucher promises or links, deterministic VI/EN AI-off fallback, human approves before sending.
  'crm.order_return_triage': 'crm',
  // The sales coworker's lead-in and closing of a follow-up message about a quiet deal or an unanswered quote (#3101): told none of the facts (the name, the quote, the total, the link and the days are
  // composed by code), and its words are refused when they hold a figure, a link or a name; a person reads, edits and sends the message.
  'crm.followup_draft': 'crm',
  // Dy's polite renewal check-in wording for recurring CRM retainers (#12304, Wave E2): lead-in and closing only, told zero PII, figures, dates, or links; 100% deterministic AI-off fallback.
  'crm.retainer_renewal_draft': 'crm',
  // Dy's loyalty recognition message wording (#12391, Wave F5): lead-in and closing only, told zero PII, figures, tier labels, or links; 100% deterministic AI-off fallback.
  'crm.loyalty_message_suggest': 'crm',
  // Uy's VIP / repeat-buyer retention email campaign draft wording (#12391, Wave F5): subject, preheader, lead-in, and closing only, told zero PII, figures, tier labels, or links; 100% deterministic AI-off fallback.
  'crm.loyalty_campaign_suggest': 'crm',
  // Dy's customer referral thank-you / reward voucher / invite wording (#12507, Wave G3): lead-in and closing only, told zero PII, codes, figures, or links; 100% deterministic AI-off fallback.
  'crm.referral_message_suggest': 'crm',
  // Uy's VIP referral-invite campaign draft wording (#12507, Wave G3): subject, preheader, lead-in, and closing only, told zero PII, codes, figures, or links; 100% deterministic AI-off fallback.
  'crm.referral_campaign_suggest': 'crm',
  // Dy's 1-to-1 customer birthday perk / consumable reorder reminder wording (#12846, Wave I2): lead-in and closing only, told zero PII, voucher codes, product names, or links; 100% deterministic AI-off fallback.
  'crm.lifecycle_message_suggest': 'crm',
  // Uy's monthly "Sinh nhat thang N" Email / Zalo OA draft campaign wording (#12846, Wave I2): subject, preview, lead-in, CTA, and closing only, told zero PII, voucher codes, figures, or links; 100% deterministic AI-off fallback.
  'crm.lifecycle_birthday_campaign_suggest': 'crm',
  // Dy's hot-lead "why hot" brief and approval-gated follow-up draft wording (#13109, Wave J2): told only closed signal/tier enums and booleans (zero PII, scores, titles, or links); 100% deterministic AI-off fallback.
  'crm.lead_score_followup': 'crm',
  // The sales coworker's brief before a booking linked to a deal (#3115): a short summary and 2 to 3 points to raise, written from the deal, its latest sent quote and the customer's latest words that the member may read. Every figure, date and name in it must be one of the facts' own, or the brief is refused and the person reads the facts list alone; nothing is stored or sent.
  'crm.meeting_brief': 'crm',
  // Dy's pre-meeting brief from PM1 contact facts and optionally the company's public homepage (#4992, PM2): a short summary, 2 to 3 points to raise, and up to 2 verbatim website quotes. Refused whole when ungrounded or carrying links, handles or invented names/figures; nothing from the page is stored beyond what the draft quotes.
  'crm.meeting_research': 'crm',
  // Dy's opt-in contact signature extraction (#6496, Phase 1c of #6362): reads bounded inbound tails on explicit ask, verifies every field verbatim, refuses whole on taint or hallucination.
  'crm.contact_profile_extract': 'crm',
  // Dy's optional CRM data enrichment prioritization draft (#8943): reads strictly non-PII aggregate coverage counts; returns a tainted hint only and never writes.
  'crm.enrichment_prioritize': 'crm',
  // Dy's optional CRM contact-field extraction from inbound email signatures, quotes, and booking notes (#9547):
  // reads bounded HTML/quote-stripped snippets fenced per ADR-0018, verifies every field verbatim against that party's snippets,
  // returns tainted proposals only, and refuses whole on taint, hallucination, or unsafe values.
  'crm.enrichment_signature': 'crm',
  // Dy's optional CRM pipeline funnel & lost-reason insights (#9084): reads strictly non-PII aggregate counts/rates/categories; returns a tainted summary only and never writes.
  'crm.pipeline_insights': 'crm',
  // Uy's monthly cross-channel attribution & UTM-to-revenue brief (#12390, Wave F4): reads strictly zero-PII aggregate channel/UTM counts, conversion %, confirmed sales order revenue by currency, and optional ad spend/ROAS; 100% deterministic AI-off fallback.
  'crm.attribution_brief': 'crm',
  // Dy's company dossier draft from a partner pitch deck or company profile (#9552): picks verbatim page-cited claims and meeting questions from the sandboxed deck text; tax codes and websites come from code, any
  // unverifiable answer is refused whole for the deterministic draft, and nothing is written.
  'crm.company_dossier': 'crm',
  // Event-driven Dy pre-staged action bundle (#9313): stages deal note + next step, reply draft, and proposed task for 1-click human approval; never auto-writes or auto-sends.
  'crm.dy_bundle': 'crm',
  // Dy operational coworker next-step, commitment, and deal-stage proposal extraction from 2-way synced rep mailbox threads (#13111, Wave J4): ADR-0018 fenced untrusted emails, strict stage allowlist, deterministic AI-off fallback, never auto-sends.
  'crm.rep_mailbox_extract': 'crm',
  // Dy's structured auto-fill suggestions for CRM custom fields on Contacts, Companies, and Deals (#12122, Wave D2):
  // reads bounded recent context snippets fenced per ADR-0018, strictly validates types/options/citations, skips human-verified fields, never writes to DB.
  'crm.custom_fields_fill_suggest': 'crm',
  // Dy's multi-carrier shipping recommendation rationale (#12305, Wave E3):
  // reads strictly non-PII carrier codes, VND fee strings, ETA ISO timestamps, and deterministic recommendation summary;
  // zero DB writes, fail-closed verification, and 100% deterministic AI-off fallback.
  'crm.shipping_recommendation': 'crm',
  // Speech to text for the meetings module (#2578, M4a): one call per audio chunk of a meeting, through the deployment's OpenAI-compatible transcription endpoint.
  'meetings.transcribe': 'meetings',
  // The recorder's Vy summarizing one meeting (#2580, M6 part B2): one call over the transcript, the member waiting for it, through their own meter.
  'meetings.summary': 'meetings',
  // The recorder's Vy taking the running live notes of a meeting being recorded (#3110, L4a-2; metering split out in #7140): one call per window of 15 to 30 seconds over the new preview lines and the previous notes. A key of its own,
  // so the usage report does not show live-note windows as summaries; the same key as the member-Vy run feature that makes the call (the meter of a member run only takes the run features, kernel.member_vy.meter.*). The
  // notes enhance (A5, #3163) keeps meetings.summary on purpose: its run is a meetings.summary run (meetings.summary.start), the same feature, budget line and result as the summary.
  'meetings.live_summary': 'meetings',
  // The member's Vy translating a meeting summary between Vietnamese and English (meetings integrations E1, #3184): one call over the summary, its decisions and item titles, the member waiting for it. A key of its own, so a translation never cuts off a transcription, a summary or live notes (#3029).
  'meetings.translate': 'meetings',
  // The member's Vy answering one question across the meetings the member reads (meetings integrations A3, #3161): one call over at most 40 transcript lines the member's own search found, the member waiting for it. A key of its own, so a question never cuts off a transcription, a summary, a translation or live notes (#3029). Nothing of the answer is stored.
  'meetings.ask': 'meetings',
  // The member's Vy writing the two or three sentences of the brief before a meeting (#3543): one call over at most 23 short facts the member's own reads found, the member waiting for it, through their own meter.
  'meetings.brief': 'meetings',
  // The member's Vy preparing checked daily prep lines for the morning briefing (#5073): system-started background call per meeting, through the member's meter.
  'meetings.brief_daily': 'meetings',
  // The member's Vy writing the few sentences of the weekly digest across meetings (#3949): one call over at most 60 short facts the member's own reads found, the member waiting for it, through their own meter.
  'meetings.digest': 'meetings',
  // The member's Vy picking which open action items to do first from the rows the member reads (#8899): one call over at most 50 short rows, the member waiting for it, through their own meter, with a cap on the answer.
  'meetings.open_focus': 'meetings',
  // The member's Vy rolling up what customers keep raising across customer meetings (#9050): one call over at most 60 short facts the member's own read found, the member waiting for it, through their own meter, with a cap on the answer.
  'meetings.customer_voice': 'meetings',
  // The member's Vy writing the status of one project from its meetings (#9051): one call over at most 60 short facts the member's own read found, the member waiting for it, through their own meter, with a cap on the answer.
  'meetings.project_status': 'meetings',
  // The member's Vy naming who an action item belongs to from the name said in the meeting (#3921): one call over a name and at most 100 names, the member waiting for it, through their own meter.
  'meetings.assignee': 'meetings',
  // The recorder's Vy checking whether a meeting covered its agenda (#3959): one call over a short agenda and the transcript the recorder reads, the recorder waiting for it, through their own meter.
  'meetings.adherence': 'meetings',
  // The recorder's Vy writing the table of contents of one meeting (#3844): one call over the transcript, the member waiting for it, through their own meter.
  'meetings.chapters': 'meetings',
  // The recorder's Vy suggesting a title for one meeting (#3947): one call over the transcript, the member waiting for it, through their own meter.
  'meetings.title': 'meetings',
  // The recorder's Vy listing what each speaker committed to or decided (#3954): one call over the transcript, the member waiting for it, through their own meter.
  'meetings.commitments': 'meetings',
  // The recorder's Vy suggesting the minutes template of a meeting when code could not tell (#4772): one call over the transcript, the recorder waiting for it, through their own meter.
  'meetings.template_suggest': 'meetings',
  // The recorder's Vy listing what a meeting left open (#4768): one call over the transcript, the recorder waiting for it, through their own meter.
  'meetings.open_points': 'meetings',
  'meetings.decision_conflict': 'meetings',
  // The recorder's Vy reading published decisions and action items of a meeting linked to overdue invoices to propose pausing payment reminders (#6098): one foreground call, counts only stored, through their own meter.
  'meetings.pay_promise': 'meetings',
  // The recorder's Vy drafting a written procedure (a title and cited steps) from a meeting's transcript (#5888): one call over the transcript, the recorder waiting for it, through their own meter.
  'meetings.procedure': 'meetings',
  // A member's Vy catching them up in a few cited lines on published minutes they missed (#5130): one call over published minutes only, through their own meter.
  'meetings.catch_up': 'meetings',
  // The caller's Vy wording the chat recap of published decisions and action items (#8896): one call over published rows only, through their own meter.
  'meetings.chat_recap': 'meetings',
  // The recorder's Vy pointing at the lines of the published minutes an outsider should probably not read before they are shared (#9049): one call over published lines only, through its own meter.
  'meetings.share_check': 'meetings',
  // The recorder's Vy drafting minutes from typed notes when a meeting has no audio recording (#5129): one call over typed notes only, through their own meter.
  'meetings.notes_minutes': 'meetings',
  // The recorder's Vy drafting a personal-note follow-up email from the meeting's facts (#4292): one call, the member waiting for it, through their own meter.
  'meetings.followup_note': 'meetings',
  // The recorder's Vy checking verified customer replies to the follow-up mail per published action item (#6299): one call, counts only stored, through their own meter.
  'meetings.followup_reply': 'meetings',
  // The recorder's Vy proposing the update of a deal after a meeting linked to it (#4766): one call over the published minutes, the recorder waiting for it, through their own meter.
  'meetings.deal_update': 'meetings',
  // The recorder's Vy extracting sales call insights (concerns, buying signals, agreed next steps) from the transcript of a meeting linked to an open deal (#4920): one call, the recorder waiting for it, through their own meter.
  'meetings.sales_insight': 'meetings',
  // The recorder's Vy suggesting up to three labels for one meeting from its title and the labels the recorder already reads (#5010): one short call, no transcript, the recorder waiting for it, through their own meter.
  'meetings.label_suggest': 'meetings',
  // The recorder's Vy suggesting up to five misheard look-alike tokens from the same draft transcript (#6190): one short foreground call over the draft, verified against exact transcript tokens, through their own meter.
  'meetings.word_lookalikes': 'meetings',
  // The recorder's Vy guessing generic/unidentified speaker labels from draft transcript lines and known participants (#6565 Slice 2): one foreground call, tainted proposals only, through their own meter.
  'meetings.speaker_guess': 'meetings',
  // Vy checking a draft quote against the published minutes of the deal's meetings before sending (#6337): one foreground call, counts only stored, through the member's own meter.
  'meetings.quote_check': 'meetings',
  // Vy rewriting published meeting minutes into a polite client-safe portal status update draft (#6674): zero tools, nonce-fenced data, human reviews and saves as draft only.
  'meetings.portal_update_draft': 'meetings',
  // Vy's weekly status of one project (projects P6, #2597): transient 3 to 5 plain sentences from deterministic counts and task titles/comments only, never reading notes.
  'projects.weekly_status': 'projects',
  // Vy's on-demand Company OKR delivery risk brief (#9638, Wave 27 Slice 3): read-only, <<< >>> fenced OKR/project titles, summaryNumbersOutside + link/injection guards, 100% deterministic AI-off fallback.
  'projects.okr_delivery_brief': 'projects',
  // Vy's on-demand Milestone Revenue-at-Risk & Cash-Gap brief (#9734, Wave 28A Slice 3): read-only, <<< >>> fenced project/milestone names, per-currency decimal.js totals, summaryNumbersOutside + link/injection guards, 100% deterministic AI-off fallback.
  'projects.cash_gap_brief': 'projects',
  // Vy's on-demand Retainer Health & Renewal Advisor (#9793, Wave 29D Slice 3): read-only, <<< >>> fenced project names, decimal.js burn/renewal facts, summaryNumbersOutside + link/injection guards, 100% deterministic AI-off fallback.
  'projects.retainer_advisor': 'projects',
  // Vy's on-demand Portfolio Margin Leak & Rate-Card Advisor (#10694, Wave 34B Slice 3): read-only, manager-only, <<< >>> fenced project/client labels, per-currency decimal.js totals, anonymous M1..M6 utilization hotspots, summaryNumbersOutside + link/injection/currency guards, 100% deterministic VI/EN fallback.
  'projects.portfolio_margin_audit': 'projects',
  // Vy's on-demand Month-End Retainer Health & Collection Risk Brief (#10898, Wave 35D Slice 3): read-only, manager-only, <<< >>> fenced project/milestone labels, strict projectId/milestoneId allowlist and action-eligibility grounding, per-currency decimal.js totals, 100% deterministic VI/EN fallback; all writes require human confirmation.
  'projects.retainer_month_end_brief': 'projects',
  // Vy's on-demand Mobile Daily Teamwork Brief (#10137, Wave 31A Slice 3): read-only, caller-scoped My Work + manager-gated Today risk counts, <<< >>> fenced titles, summaryNumbersOutside + link/injection guards, 100% deterministic AI-off fallback.
  'projects.mobile_daily_brief': 'projects',
  // Vy's client-safe handover narrative drafter (#10195, Wave 31C Slice 3): strictly client-safe snapshot only (structurally excludes internal margin, expenses, retro, private notes, from_meeting titles), <<< >>> fenced text, leak refusal + deterministic AI-off fallback; draft-only, zero DB writes.
  'projects.handover_client_summary': 'projects',
  // Vy's internal project retrospective drafter (#10195, Wave 31C Slice 3): delivery metrics + manager-gated internal margin only (strictly excludes other users' private notes per ADR-0037), <<< >>> fenced text, deterministic AI-off fallback; draft-only, zero DB writes.
  'projects.handover_retro_draft': 'projects',
  // Vy's on-demand SOP Playbook Bottleneck & Improvement Advisor (#10201, Wave 31B Slice 3): proposal-only, caller-RLS Wiki SOP gating (ADR-0037), <<< >>> fenced SOP markdown and step titles, link/injection guards, 100% deterministic AI-off fallback.
  'projects.sop_advisor': 'projects',
  // Vy's on-demand Project Expense Cost & Receipt Auditor (#10308, Wave 32C Slice 3): read-only, manager-gated, <<< >>> fenced expense titles/vendors/notes, deterministic decimal.js metrics & flags, fail-closed verifier + 100% deterministic AI-off fallback.
  'projects.expense_cost_audit': 'projects',
  // Vy's on-demand Unbilled Time & Timesheet Auditor (#10494, Wave 33D Slice 3): read-only, manager-gated, <<< >>> fenced task/member labels, deterministic decimal.js metrics & flags, fail-closed verifier + 100% deterministic AI-off fallback.
  'projects.time_billing_audit': 'projects',
  // Vy's on-demand Scope Creep Detector & Change-Order Drafter (#10549, Wave 33B Slice 3): read-only, manager-gated, <<< >>> fenced untrusted text, zero client PII, strict decimal.js rate/amount grounding (null when unrated), fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.change_order_draft': 'projects',
  // Vy's on-demand Legal-Clause Polisher, Handover Terms Polisher & Unsigned-Document Follow-Up Drafter (#10710, Wave 34A Slice 3): zero tools, <<< >>> fenced untrusted text, hard internal-margin/retro/PII redaction, decimal.js number/currency verifier + 100% deterministic VI/EN fallback; zero DB writes or auto-sends.
  'projects.esign_handoff_draft': 'projects',
  // Vy's on-demand Subcontractor Brief Drafter & Pre-Acceptance Delivery Auditor (#11108, Wave 36A Slice 3): zero tools, <<< >>> fenced untrusted freelancer submissions, deterministic decimal.js risk flags & PIT reminder, fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.work_order_audit': 'projects',
  // Vy's on-demand Project Cost-Control Auditor (#11387, Wave 36C Slice 3): read-only, manager-gated, <<< >>> fenced advance purposes / material item names / expense titles, deterministic decimal.js flags (TK 141 advances, exposure erosion, provisional/overrun materials, material-vs-expense duplicates), fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.cost_control_audit': 'projects',
  // Vy's on-demand BOQ Starter and Line-Level Variance / Batch Re-Tagging Advisor (#11828, Wave 37A Slice 3): read-only, manager-gated, PII-stripped scope/BOQ/untagged inputs, <<< >>> fenced untrusted text, closed-enum + allowlist ID intersection verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.boq_advisor': 'projects',
  // Vy's on-demand Warranty Coverage, Dispatch & Out-of-Warranty Quote Advisor (#11969, Wave 37C Slice 3): read-only, manager-gated, PII-stripped defect/warranty/candidate inputs, <<< >>> fenced untrusted/tainted portal text, closed-enum + server-side allowlist ID intersection + scaled-4 decimal math verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.warranty_advisor': 'projects',
  // Vy's on-demand Proof Feedback Consolidation & Change-List Proposal Advisor (#12230, Wave 38A Slice 3): read-only, manager-gated, PII-stripped proof/revision/pin inputs, <<< >>> fenced untrusted/tainted client pin text, closed-enum + server-side pinId allowlist intersection & count rehydration verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.proof_advisor': 'projects',
  // Vy's on-demand Weekly Field Progress Report & Blocker Escalation Advisor (#12367, Wave 39B Slice 3): read-only, writer/manager-gated, PII-stripped site-log inputs, <<< >>> fenced field text, strict client-safe draft isolation (zero blockers/safetyNotes leak), server-side siteLogId allowlist intersection & logDate rehydration verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.site_log_advisor': 'projects',
  // Vy's on-demand Subcontract Payment Certificate Audit Advisor (#12480, Wave 40B Slice 3): read-only, manager-gated, PII-stripped subcontract/cert/BOQ/site-log inputs, <<< >>> fenced untrusted text, decimal.js audit findings, strict money & human-approval boundary (tainted=true, humanApprovalRequired=true), server-side ID allowlist verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.subcontract_advisor': 'projects',
  // Vy's on-demand Material Waste & Over-Budget Consumption Audit Advisor (#12616, Wave 41B Slice 3): read-only, manager-gated, PII-stripped receipt/BOQ/site-log inputs, <<< >>> fenced untrusted text, decimal.js audit findings across BOQ overruns, site-log photo evidence, duplicates, unit-price spikes, and aging receipts, strict money & human-approval boundary (tainted=true, humanApprovalRequired=true), server-side target-flag binding verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.material_receipt_advisor': 'projects',
  // Vy's on-demand Handover Readiness & Snag Triage Advisor (#12815, Wave 42B Slice 3): read-only, writer/manager-gated, PII-stripped punch/photo/handover inputs, <<< >>> fenced untrusted text, deterministic server-computed readiness verdict and metrics, strict human-approval allowlist (create_remediation_task | add_punch_item_draft only, tainted=true, humanApprovalRequired=true), server-side target-flag binding verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.punch_handover_advisor': 'projects',
  // Vy's on-demand Equipment Overdue, Utilization & Idle Rental Cost Advisor (#12977, Wave 43B Slice 3): read-only, writer/manager-gated with non-manager rental-burn redaction, PII/serial/note-stripped equipment inputs, <<< >>> fenced untrusted text, deterministic decimal.js accrued rental burn & verdict, strict safe allowlist (create_followup_task | create_equipment_audit_note only, tainted=true, humanApprovalRequired=true), server-side target-category binding verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.equipment_advisor': 'projects',
  // Vy's on-demand Drawing Revision Checklist & Outdated/Unapproved IFC Advisor (#13100, Wave 44B Slice 3): strictly read-only, writer/manager-gated (archived projects deterministic-only), PII/storage-key/sha256/review-note-stripped drawing metadata, <<< >>> fenced untrusted text, deterministic server-computed IFC readiness verdict & discipline coverage, strict human-in-the-loop read-only recommendations (tainted=true, humanApprovalRequired=true), server-side drawingId allowlist & target-category binding verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.drawing_advisor': 'projects',
  // Vy's on-demand Import Cleanup & Smart Column/Status Mapping Assistant (#11628, Wave 36D Slice 3): read-only, <= 30 headers + <= 5 PII-redacted sample rows (zero emails/phones sent to model) + <= 30 raw statuses, <<< >>> fenced untrusted text, closed-enum fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.import_assist': 'projects',
  // Vy's on-demand Mobile Voice-to-Task Structuring (#11627, Wave 36D Slice 2): read-only, <<< >>> fenced spoken transcript and caller-scoped writable project/list names, strict allowlist UUID intersection, viewer zero-spend, fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.voice_capture': 'projects',
  // Vy's on-demand CRM Quote Scope-to-Plan Kickoff Advisor (#10315, Wave 32A Slice 3): proposal-only, caller-scoped crm.quote.get + PII-stripped quote lines + active SOP playbooks (no Wiki markdown per ADR-0037), <<< >>> fenced text, fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.crm_kickoff_plan': 'projects',
  // Vy's on-demand Messenger Thread-to-Action & Decision Packager (#10474, Wave 33C Slice 3): read-only, caller-scoped Messenger reads, <<< >>> fenced untrusted text, strict sourceMessageId grounding, ADR-0037 private visibility lock, fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.messenger_thread_actions': 'projects',
  // Vy's cycle summary for one project sprint/cycle (#4361): transient 3 to 5 plain sentences from deterministic cycle metrics and task titles/comments only, never reading notes.
  'projects.cycle_summary': 'projects',
  // Vy's duplicate-idea suggestions on a public roadmap board (#4400): reads bounded item titles/summaries only, never auto-merges.
  'projects.roadmap_dedupe': 'projects',
  // Vy's release-note draft for shipped roadmap items (#4400): reads shipped item titles/summaries only, checked by summaryNumbersOutside, human edits & publishes.
  'projects.roadmap_changelog_draft': 'projects',
  // Vy's client portal status update draft (#5894, parent #2603, ADR-0062): reads curated portal tasks and bounded tainted=true feedback inside <<< >>> fences; human edits & publishes.
  'projects.portal_status_draft': 'projects',
  // Vy's client portal feedback & revision digest (#8704, Wave 19A Slice 4): <<< >>> fenced feedback, strict sourceFeedbackId grounding, deterministic AI-off fallback, human confirms reply or task creation.
  'projects.portal_feedback_digest': 'projects',
  // Vy's client-safe status reply drafter for portal feedback (#9788, Wave 29B Slice 3): <<< >>> fenced untrusted feedback, strict internal cost/margin/expense redaction, summaryNumbersOutside + link/contact/injection guards, 100% deterministic VI/EN fallback across 3 verdicts x 2 tones; zero DB writes.
  'projects.portal_reply_draft': 'projects',
  // Vy's client-safe missing-docs reminder drafter for client portal document requests (#10331, Wave 32B Slice 3): zero tools, <<< >>> fenced untrusted text, link-free Zalo + Email drafts, fail-closed verifier, 100% deterministic VI/EN fallback across polite/firm/empty; zero DB writes and zero auto-send.
  'projects.portal_doc_reminder_draft': 'projects',
  // Vy's client-safe omnichannel approval-reminder & portal-update drafter (#11179, Wave 36B Slice 3): zero tools, <<< >>> fenced untrusted text, Email & Manual Zalo only (ZNS remains deterministic server-owned fields with zero AI spend), fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes and zero auto-send.
  'projects.portal_notification_draft': 'projects',
  // Vy's metered client account delivery health & renewal brief inside Customer 360 Projects Strip (#10461, Wave 33A Slice 3): zero tools, <<< >>> fenced party/project/milestone names, strict financial/PII exclusion, fail-closed verifier + 100% deterministic VI/EN fallback; zero DB writes.
  'projects.client_delivery_brief': 'projects',
  // Vy's schedule & deadline risk helper (#8918, Wave 19C Slice 4): <<< >>> fenced board tasks/milestones/seats, strict taskId & weekday YYYY-MM-DD grounding, deterministic AI-off fallback, strictly read-only.
  'projects.schedule_risk_assist': 'projects',
  // Vy's omnichannel roadmap signal match suggestions (#4492): suggests up to 3 existing items or 1 tainted new-idea draft, never writes signals.
  'projects.roadmap_signal_match': 'projects',
  // Vy's triage proposal for one triage inbox item (#4493, ADR-0058): proposes priority, seat, cycle, or duplicate from allowlisted candidate IDs only; human accepts/merges/declines.
  'projects.triage_assist': 'projects',
  // Vy's issue triage & duplicate suggestion proposal on one project issue (#6341, ADR-0064): proposes issueType, priority, allowlisted labels/duplicates, and reason; zero tools, human applies explicitly.
  'projects.issue_triage_suggest': 'projects',
  // Vy's metered bulk triage proposal on the Projects multi-select bar (#10296, Wave 32D Slice 3): proposes common triage fields + rationale across 1..50 tasks; zero tools, <<< >>> fenced untrusted text, fail-closed verifier, deterministic AI-off fallback, zero DB writes.
  'projects.bulk_triage_suggest': 'projects',
  // Vy's transient GitHub PR/issue status summary on one project task (#5159, ADR-0060 D6): zero tools, <<< >>> fenced external data, checked by summaryNumbersOutside/draftLinksOutside/injection guards; never stored.
  'projects.github_pr_summary': 'projects',
  // Vy's read-only GitHub issue match ranking on one project task (#5159, ADR-0060 D6): zero tools, allowlisted candidateId checks (UNKNOWN_ID fails closed); human clicks Confirm Link via taskLinkAdd.
  'projects.github_issue_match': 'projects',
  // Member-scoped Vy proposing project tasks from one note (projects P7, #2598, ADR-0049): one call over the note text and project members' active seats; nothing is created until explicit human confirmation.
  'projects.tasks_from_note': 'projects',
  // Member-scoped Vy proposing project tasks from a note, meeting, or conversation (#2608, ADR-0049): one call over caller-readable source text and project members' active seats; nothing is created until explicit human confirmation.
  'projects.tasks_from_source': 'projects',
  // Member-scoped Vy proposing an atomic project kickoff (project + milestones + tasks) from one note (#9089, Refs #9087, ADR-0049): falls back cleanly to deterministic outline parsing when AI is off/unavailable; nothing is created until explicit confirmation.
  'projects.kickoff_from_note': 'projects',
  // Vy's transient weekly workload rebalance proposals (#2602, #5462, ADR-0061): zero tools, <<< >>> fenced titles, allowlisted IDs only; human clicks Apply.
  'projects.workload_rebalance_assist': 'projects',
  // Vy's transient sprint delivery analytics insights (#6487, ADR-0065 §D2): zero tools, <<< >>> fenced untrusted titles, deterministic checks, explicit human-confirmed Save as Note only.
  'projects.delivery_insights': 'projects',
  // Vy's natural-language automation rule builder & Tier 2 non-destructive task/portal suggestions (#6621, ADR-0066 §D-3): zero tools, <<< >>> fenced untrusted content, tainted draft/proposal outputs only.
  'projects.automation_rule_draft': 'projects',
  'projects.automation_vy_suggest': 'projects',
  // Vy's weekly Goal check-in draft (#7215, Wave 15D Slice 3): <<< >>> fenced goal context, 3-bullet summary + suggested health with 100% deterministic AI-off fallback; human edits and submits projects.goal.checkin.
  'projects.goal_checkin_draft': 'projects',
  // Vy's custom field schema advisor & smart empty-field auto-fill (#7606, Wave 15F Slice 3): <<< >>> fenced project/task context, strict typed validation, 100% deterministic AI-off fallback, read-only suggestions only.
  'projects.custom_fields_schema_suggest': 'projects',
  'projects.custom_fields_fill_suggest': 'projects',
  // Vy's org-wide project meta field schema advisor (#9476, Wave 24 Slice 1): <<< >>> fenced workspace project context, strict typed validation, 100% deterministic VN SME fallback, read-only proposals only.
  'projects.meta_fields_schema_suggest': 'projects',
  // Vy's async project comms thread digest & action-task extractor (#7719, Wave 15G Slice 3): <<< >>> fenced channel/thread/message context, deterministic AI-off fallback, human explicitly approves every suggested task.
  'projects.comms_thread_digest': 'projects',
  // Vy's async project comms decision note draft (#8340, Wave 17D Slice 2): <<< >>> fenced thread messages, deterministic AI-off fallback, human explicitly reviews and saves as note.
  'projects.comms_decision_note_draft': 'projects',
  // Vy's async project comms weekly check-in blocker summary (#8658, Wave 18D Slice 4): <<< >>> fenced check-ins, strict sourceMessageId grounding, deterministic AI-off fallback, human explicitly confirms follow-up tasks.
  'projects.comms_blocker_summary': 'projects',
  // Ly's pseudonymized recruiting screening brief and interview focus questions (#3403 Stage 3 slice 3b-1 / #3413): reads alias C1, role facts, readiness flags, and scrubbed untrusted notes only; never decides hire or reject.
  'hr.recruiting_brief': 'hr',
  // Ly's pseudonymized JD-CV criteria screening explainer (#6972 Stage 14B S14-2): reads alias C1, deterministic match %, criteria breakdown, and optional scrubbed notes only; never auto-rejects or disqualifies.
  'hr.candidate_screen_draft': 'hr',
  // Ly's pseudonymized monthly attendance anomaly narration (#4447 Stage 5C): reads E1..En aliases and deterministic anomaly counts/flags only; detection and payroll rollup stay 100% deterministic.
  'hr.attendance_anomaly': 'hr',
  // Ly's structured CV field extraction into a tainted editable proposal draft (#4446 Stage 5D): reads sandboxed PDF/DOCX text via crove-extract only; never auto-creates or auto-rejects candidates.
  'hr.cv_extract': 'hr',
  // Ly's pseudonymized end-of-probation evidence summary draft (#4448 Stage 5B): reads alias P1, factual project task titles and leave/OT counts only; never scores or decides pass/extend/terminate.
  'hr.probation_summary': 'hr',
  // Ly's natural-language self-service HR request draft parser on /hr/my (#4526 Stage 6A): returns tainted leave/OT form pre-fill data only; never writes to leave or OT tables.
  'hr.request_draft': 'hr',
  // Ly's cited HR policy Q&A on /hr/my (#4526 Stage 6A): answers strictly from caller-accessible shared org notes retrieved via notes.* queries with verified note citations.
  'hr.policy_qa': 'hr',
  // Ly's pseudonymized contract addendum statutory completeness review (#4528 Stage 6C): reads alias P1, contract type, effective date, wage/title delta and scrubbed summary only; deterministic checks decide readiness, human HR issues/voids.
  'hr.addendum_check': 'hr',
  // Ly's pseudonymized quarterly OKR check-in draft (#4529 Stage 6D): reads alias P1, numeric progress & optional Projects task titles only; never scores, ranks, or recommends employment actions.
  'hr.okr_checkin_draft': 'hr',
  // Ly's pseudonymized weekly shift coverage suggestions (#5216 Stage 7A): reads E1..En aliases and deterministic conflict/candidate lists only; never mutates roster or swaps.
  'hr.shift_coverage_suggest': 'hr',
  // Ly's executive HR & payroll digest (#5380 Stage 7C): reads D1..Dn anonymized department totals only; zero employee PII, read-only.
  'hr.executive_digest': 'hr',
  // Ly's pseudonymized team absence coverage summary (#5379 Stage 7B): reads E1..En / D1..Dk aliases, dates, and headcounts only; never approves or rejects requests.
  'hr.absence_coverage_summary': 'hr',
  // Ly's sandboxed business trip receipt/invoice OCR draft helper (#5420 Stage 8A): reads scrubbed text from ludy-extract, grounds every figure/date deterministically via decimal.js, and returns tainted proposals only.
  'hr.receipt_ocr': 'hr',
  // Ly's payroll raise & PIT-split allowance impact summary (#5424 Stage 8C): reads aggregated raise simulation totals and randomized D1..Dn department deltas only; tainted advisory output, human approves before modifying salary records.
  'hr.raise_impact_summary': 'hr',
  // Ly's public job description draft (#5383 Stage 7F): drafts tainted summary, responsibilities, requirements, and benefits from structured role facts; human HR reviews and saves before any public careers exposure.
  'hr.job_description_draft': 'hr',
  // Ly's pseudonymized multi-interviewer scorecard synthesis (#5383 Stage 7F): reads alias C1, deterministic criterion averages, recommendation counts, and optional scrubbed notes only; never auto-rejects or decides hire/offer.
  'hr.scorecard_summary': 'hr',
  // Ly's pseudonymized 1:1 OKR check-in & action-item summary draft (#5425 Stage 8D): reads alias P1, numeric OKR progress and scrubbed 1:1 notes only; never scores, ranks, or recommends pay/disciplinary actions.
  'hr.one_on_one_summary': 'hr',
  // Ly's anonymous pulse eNPS theme summary (#5425 Stage 8D): strictly gated on closed surveys with >= 5 responses, reads aggregate counts and anonymized comments only; zero respondent IDs.
  'hr.pulse_summary': 'hr',
  // Ly's pseudonymized payslip email delivery-readiness summary (#2539 Stage 10A S10-1): reads aggregate counts and P1..Pn status rows only; zero salary or recipient PII.
  'hr.payslip_delivery_summary': 'hr',
  // Ly's pseudonymized salary advance cap & net-pay impact summary (#6406 Stage 10B): reads alias E1 and deterministic cap/schedule figures only; zero PII or real names, human approves before payroll offset.
  'hr.salary_advance_summary': 'hr',
  // Ly's pseudonymized unreturned-asset clearance summary (#6407 Stage 10C): reads alias P1, asset counts/codes/due dates only; human HR confirms return or waiver.
  'hr.asset_clearance_summary': 'hr',
  // Ly's pseudonymized training & certificate compliance gap summary (#6408 Stage 10D S10-4): reads anonymized category counts and E1..En expiry flags only; zero PII or cert numbers.
  'hr.certificate_compliance_summary': 'hr',
  // Ly's pseudonymized employee document vault & onboarding checklist gap summary (#6670 Stage 12A S12-1): reads anonymized document kinds, counts, and E1..En aliases only; zero PII, file names, or file contents.
  'hr.document_checklist_summary': 'hr',
  // Ly's pseudonymized recognition note & Labor Code Arts. 122-126 procedural checklist helper (#6516 Stage 11D S11-4): reads alias P1 and factual counts/dates only; never recommends discipline punishment or bonus amounts.
  'hr.recognition_discipline_summary': 'hr',
  // Ly's pseudonymized HR approval hub triage assistant (#6671 Stage 12B S12-2): reads E1..En counts, request kinds, and deterministic risk flags only; zero PII and zero auto-approval.
  'hr.approval_triage': 'hr',
  // Ly's placeholder-only candidate recruiting email draft (#6672 Stage 12C S12-3): generates VI/EN subject and body templates using {{candidate_name}}, {{role_title}}, {{company_name}}, and {{booking_link}} only (0 real candidate PII sent to LLM); human reviews and clicks Send.
  'hr.candidate_email_draft': 'hr',
  // Ly's qualitative performance appraisal draft assistant (#6740 Stage 13A S13-1): reads anonymized E1 + P1..Pn labels only (OKR %, recognition counts, completed task titles, scrubbed self-review); outputs qualitative summary/strengths/growth only with zero rating band, score, raise, or promotion directive.
  'hr.review_draft': 'hr',
  // Ly's pseudonymized monthly BHXH C12 reconciliation summary (#6741 Stage 13B S13-2): reads E1..En aliases and deterministic decimal.js counts/totals only; zero PII or raw BHXH numbers, never mutates payroll or posts accounting vouchers.
  'hr.c12_reconcile_summary': 'hr',
  // Ly's pseudonymized annual PIT finalization checklist readiness summary (#6742 Stage 13C S13-3): reads E1..En aliases, eligibility/authorization statuses, and aggregate counts only (0 VND amounts, 0 MST/CCCD PII).
  'hr.pit_finalization_summary': 'hr',
  // Ly's pseudonymized CTV/contractor payout & PIT compliance check (#7408 Stage 16C S16-3): reads C1..Cn aliases and boolean/count compliance flags only (0 names, 0 CCCD/MST/bank accounts, 0 VND amounts).
  'hr.contractor_payout_check': 'hr',
  // Ly's pseudonymized pre-boarding readiness assistant (#7796 Stage 17C S17-3): reads C1..Cn aliases, invite statuses, start dates, and missing-field flags only (0 names, 0 email/phone/CCCD/MST/bank/salary/birthdate PII).
  'hr.preboarding_readiness': 'hr',
  // Ly's zero-PII onboarding Day 1-90 & exit journey audit (#13685 Wave 36-3): reads counts, milestone/category enums, and closed-catalog template keys only (0 names, 0 titles, 0 descriptions, 0 IDs, 0 salaries).
  'hr.journey_audit': 'hr',
  // Ly's pseudonymized weekly shift schedule health check (#7866 Stage 18 S18-3): reads E1..En aliases, shift codes, dates, rest/night/OT counts, and open slots only (0 names, 0 IDs, 0 notes, 0 salary/PII).
  'hr.shift_schedule_check': 'hr',
  // Ly's pseudonymized monthly timesheet pre-freeze check (#8007 Stage 19 S19-3): reads E1..En aliases and deterministic numeric/status snapshot facts only (0 names, 0 IDs, 0 free-text dispute/resolution/lock notes, 0 CCCD/bank/salary PII).
  'hr.timesheet_freeze_check': 'hr',
  // Ly's zero-PII month-over-month payroll variance digest (#8138 Stage 20 S20-2): reads D1..Dn department aliases and E1..En top movers only (0 employee names, 0 department names, 0 codes/CCCD/bank/IDs/notes).
  'hr.payroll_variance_digest': 'hr',
  // Ly's zero-PII payroll-to-GL reconciliation explainer (#8527 Stage 24 S24-1): reads account-level decimal totals & 05/KK-TNCN <-> 3335 PIT tie-out only (0 employee PII, 0 entity names, 0 UUIDs).
  'hr.payroll_gl_reconcile_explain': 'hr',
  // Ly's zero-PII annual PIT-to-GL 3335 reconciliation & readiness audit (#8575 Stage 25 S25-1): reads aggregate 05-1 + 05-2 monthly/annual PIT totals, GL 3335, and 08/UQ + 03/TNCN counts only (0 PII, 0 entity names, 0 UUIDs).
  'hr.payroll_pit_annual_explain': 'hr',
  // Ly's zero-PII BHXH C12-TS fund-by-fund reconciliation & readiness explainer (#8608 Stage 26 S26-1): reads anonymized fund totals (3383/3384/3385-3386/3382), C12 variance, D02-LT movements, and TK1-TS readiness counts only (0 PII, 0 entity names, 0 UUIDs).
  'hr.payroll_bhxh_reconcile_explain': 'hr',
  // Ly's zero-PII offboarding settlement hub blocker explainer (#8650 Stage 27 S27-1): reads anonymized aggregate blocker counts, 03/TNCN & D02-LT readiness counts, and settlement totals only (0 PII, 0 entity names, 0 UUIDs).
  'hr.offboarding_blocker_explain': 'hr',
  // Ly's zero-PII Labor Code 2019 Art. 20/25 probation & contract conversion compliance audit (#8748 Stage 28A S28-1): reads anonymized aggregate bucket counts only (0 employee names, 0 IDs, 0 emails, 0 CCCD/MST).
  'hr.contract_conversion_audit': 'hr',
  // Ly's zero-PII employee self-service payslip MoM variance explainer (#8929 Stage 28B S28B-1): reads alias E1, YYYY-MM labels, direction/percentage bands, driver flags, and readiness counts only (0 names, 0 IDs, 0 CCCD/MST/BHXH/bank, 0 certificate_03_ref, 0 raw VND amounts).
  'hr.self_payslip_variance_explain': 'hr',
  // Ly's zero-PII Monthly Payroll Close Hub pre-disbursement readiness audit (#9005 Stage 28C S28C-1): reads month, overallStatus, 6 gate statuses, integer counts, and boolean tie-out flags only (0 names, 0 IDs, 0 bank accounts, 0 CCCD/MST/BHXH, 0 individual wages, 0 raw VND amounts).
  'hr.payroll_close_audit': 'hr',
  // Ly's zero-PII L1 Team Manager Console coverage advisor (#9076 Stage 29 S29-1): reads anonymized D1..D14 coverage buckets, M1..Mk OT cap percentages, and aggregate L1 queue counts only (0 names, 0 employee codes, 0 UUIDs, 0 salaries, 0 PII).
  'hr.team_manager_coverage_advise': 'hr',
  // Ly's pseudonymized attendance-driven payroll & multi-branch labor cost brief (#10360 Stage 39A S39A-2): reads E1..En employee aliases, B1..Bn branch aliases, decimal totals, and closed check codes only (0 names, 0 codes/IDs/CCCD/bank PII); tainted output, human approval required, deterministic AI-off fallback.
  'hr.attendance_pay_brief': 'hr',
  // Ly's pseudonymized staff daily operating expense & branch petty-cash brief (#10651 Stage 39B S39B-2): reads E1..En employee aliases, B1..Bn branch aliases, decimal totals, and closed category/check codes only (0 names, 0 vendor/invoice/ID/salary PII); tainted output, human approval required, deterministic AI-off fallback.
  'hr.staff_expense_brief': 'hr',
  // Ly's pseudonymized sales commission & clawback brief (#10856 Stage 39C S39C-2): reads E1..En employee aliases, O1..On order aliases, decimal totals, percentages, and closed check codes only (0 employee/buyer names, 0 order numbers, 0 IDs/base salary PII); tainted output, human approval required, deterministic AI-off fallback.
  'hr.commission_brief': 'hr',
  // Ly's pseudonymized payroll budget vs actual & 3/6/12-month cash-outflow brief (#11136 Stage 39D S39D-2): reads D1..Dn department aliases, B1..Bn branch aliases, decimal totals, percentages, YYYY-MM months, and closed check codes only (0 employee names/PII, 0 real department/branch names, 0 IDs); tainted output, human approval required, deterministic AI-off fallback.
  'hr.budget_brief': 'hr',
  // Ly's pseudonymized Global Mode multi-currency payroll checks & narrative brief (#11626 Stage 40 S40-2): reads E1..En employee aliases, ISO 4217 currency code, decimal totals, percentages, YYYY-MM months, and closed check codes only (0 employee names/PII, 0 bank accounts, 0 IDs); tainted output, human approval required, deterministic EN/VI AI-off fallback.
  'hr.global_payroll_brief': 'hr',
  // Ly's pseudonymized Stage 42 3-step guided payroll pre-approval risk checks & narrative brief (#12351 Stage 42 S42-2): reads E1..En employee aliases, D1..Dn department aliases, ISO 4217 currency code, localization pack, decimal totals, percentages, YYYY-MM months, and closed check/reason codes only (0 employee names/PII, 0 legal entity/department names, 0 bank accounts, 0 IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback.
  'hr.guided_payroll_brief': 'hr',
  // Ly's pseudonymized Stage 43 job and pay change risk brief (#12519 Stage 43 S43-2): reads E/D/L aliases, ISO 4217 currency code, localization pack, decimal totals, percentages, ISO dates and closed enum codes only (0 names, 0 job titles, 0 notes, 0 IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback.
  'hr.job_pay_change_brief': 'hr',
  // Ly's pseudonymized Stage 47 performance-linked compensation checks & risk brief (#13211 Stage 47 S47-2): reads E/D aliases, ISO 4217 currency, localization pack, decimal totals, percentages, ISO dates/months and closed enum codes only (0 names, 0 job titles, 0 notes, 0 IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback.
  'hr.performance_comp_brief': 'hr',
  // Ly's pseudonymized Stage 44 leave calendar coverage and risk brief (#12704 Stage 44 S44-2): reads E1..En / D1..Dn aliases, localization pack, ISO dates/months, decimal days, and integer counts/percentages only (0 names, 0 reasons, 0 medical/BHXH details, 0 salaries, 0 IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback.
  'hr.leave_calendar_brief': 'hr',
  // Ly's pseudonymized Stage 45 attendance exception, overtime, and pre-payroll freeze brief (#12890 Stage 45 S45-2): reads E1..En / D1..Dn aliases, localization pack, ISO dates/months, decimal hours, closed statuses, and integer counts only (0 names, 0 reasons, 0 GPS, 0 salaries, 0 IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback.
  'hr.attendance_workbench_brief': 'hr',
  // Ly's pseudonymized Stage 46 recruiting pipeline brief (#13064 Stage 46 S46-2): reads C1..Cn / O1..On / D1..Dn aliases, localization pack, ISO date, stage enums, dwell days, overdue hours, expiry days, and integer counts only (0 candidate names, emails, phones, notes, job titles, salaries, or IDs); tainted output, human approval required, deterministic VI/EN AI-off fallback, and #1210 Vy-only refusal guard.
  'hr.recruiting_pipeline_brief': 'hr',
  // Wave 40-4 Vy -> HR PDPL-safe operational dispatch planner (#13968): routes owner/admin HR operations prompts to the 4 aggregate packs with PiiShield/CCCD/salary/contract-text scrubbing, deterministic AI-off fallback, zero auto-approve/terminate/send.
  'hr.vy_ops_dispatch': 'hr',
  // Vy (the general manager) proposing signing field placements on a draft eSign PDF (#3351): one call over page sizes, declared signer role keys and bounded page text per ask, the member waiting for it. A key of its own, so field proposals never cut off risky clause summaries or other AI features.
  'sign.field_propose': 'sign',
  // Vy (the general manager) summarizing risky clauses with exact verbatim quotes from a draft eSign PDF (#3351): one call over bounded page text per ask, the member waiting for it.
  'sign.clause_summary': 'sign',
  // Vy (the general manager) summarizing completed project tasks into 3 to 5 handover deliverable bullets for a draft eSign acceptance minutes PDF (#3812): one call over the project name and caller-readable completed tasks only, nothing persisted or sent automatically.
  'sign.acceptance_draft': 'sign',
  // Vy (the general manager) summarizing commercial and legal risk deltas between two PDF contract revisions (#3822): one call over bounded changed hunks, every delta citing verbatim quotes from v1 or v2.
  'sign.version_diff': 'sign',
  // Vy (the general manager) proposing customized Vietnamese SME contract clauses for human editing before PDF generation (#3822): one call over structured contract variables and plain-language instructions, neutralized against tag injection.
  'sign.contract_draft': 'sign',
  // Vy (the general manager) extracting post-signature renewal dates, contract value, auto-renewal notice window and milestone obligations from a completed eSign PDF (#3821): one call over bounded page text per ask, every term pinned to a verbatim quote and tainted until human confirmation.
  'sign.obligation_extract': 'sign',
  // Vy (the general manager) answering a question across the caller's already-permitted eSign contracts (#4439): one call over at most 20 bounded contract snippets, zero tools, every citation verified verbatim against the caller's candidate set. Nothing is stored.
  'sign.vault_qa': 'sign',
  // Vy (the general manager) checking extracted eSign PDF contract pages against the org's SME playbook rules and proposing grounded redline suggestions (#4442): one call over bounded page text and active rules per ask, every cited finding verified deterministically against the PDF and marked tainted for human review.
  'sign.playbook_check': 'sign',
  // Vy (the general manager) checking extracted signer KYC attachment text (CCCD, enterprise registration MST, power of attorney) against expected contract party details for a workspace member (#4443): zero tools, every finding pinned to a verbatim quote and marked tainted for human confirmation, never auto-rejecting.
  'sign.kyc_check': 'sign',
  // Vy (the general manager) checking cross-document consistency across 1-5 PDFs in a multi-document eSign packet (#4722): zero tools, 64 KiB text cap, every finding grounded to an exact document + page + verbatim quote and marked tainted ('De xuat').
  'sign.packet_consistency': 'sign',
  // Vy (the general manager) pre-filling {{var_key}} placeholders on a native .docx eSign template from selected CRM contact/sales-order/notes context (#5436): zero tools, tainted values neutralized against {{}}/signing-tag injection, and 100% deterministic CRM mapping fallback when AI is off.
  'sign.template_prefill': 'sign',
  // Vy (the general manager) suggesting tainted title, dates, and clauses for a follow-up contract (renewal, addendum, or termination) from bounded parent metadata and confirmed obligations (#5662): zero tools, <<< >>> fenced data, 100% deterministic offline PDF templates when AI is off.
  'sign.addendum_draft': 'sign',
  // Vy (the general manager) suggesting conditional visibility rules and decimal.js pricing/VAT formulas for placed draft fields (#5695, Slice 7b-2).
  'sign.logic_suggest': 'sign',
  // Vy (the general manager) drafting a post-seal invoice description and cash-bridge handoff note on sealed non-confidential envelopes (#5964, Slice 7c-1): zero tools, <<< >>> fenced data, 100% deterministic fallback when AI is off.
  'sign.post_seal_draft': 'sign',
  // Vy (the general manager) summarizing pre-export tax/audit readiness across caller-permitted envelopes (#5965, Slice 7c-5): zero tools, <<< >>> fenced data, grounded strictly to returned candidate IDs and deterministic counts.
  'sign.audit_readiness': 'sign',
  // Vy (the general manager) drafting a polite, grounded reply to an external signer's clause question (#6022, Slice 7c-2): zero tools, <<< >>> fenced signer comment, PDF text, and playbook rules; human edits and approves before sending.
  'sign.negotiation_assist': 'sign',
  // Vy (the general manager) checking a bulk-send recipient list and suggesting header mappings to template {{var_key}} placeholders (#6296, Slice 8a): zero tools, PII-masked <= 5 sample rows fenced in <<< >>>, deterministic validator authoritative, all AI suggestions tainted.
  'sign.bulk_list_check': 'sign',
  // Vy (the general manager) preparing a pre-send internal approval readiness brief (#6346, Slice 9a): zero tools, <= 24,000 chars of PDF text fenced in <<< >>>, deterministic checks authoritative, verbatim quote + amount/date/currency grounding required.
  'sign.approval_brief': 'sign',
  // Vy (the general manager) drafting localized (vi/en) invite or reminder copy across formal/friendly/concise tones (#6410, Slice 10a): zero tools, <<< >>> fenced title/role/recipient, output guards, and 100% deterministic template fallback when AI is off.
  'sign.invite_draft': 'sign',
  // Vy (the general manager) checking Direct Link template intake variables/roles or submitted counterparty values (#7354, Slice 16): zero tools, zero PDF fulltext, <<< >>> fenced metadata only, 100% deterministic fallback when AI is off.
  'sign.intake_check': 'sign',
  // Vy (the general manager) suggesting an existing folder or short new folder name for an eSign envelope (#7483, Slice 15b): zero tools, <<< >>> fenced title/folders only, 100% deterministic fallback when AI is off.
  'sign.folder_suggest': 'sign',
  // Vy (the general manager) writing a 3-line monthly renewal, obligation & VietQR deposit brief (#7489, Slice 17): zero tools, <<< >>> fenced counts/titles only, 100% deterministic fallback when AI is off.
  'sign.renewal_brief': 'sign',
  // Vy (the general manager) suggesting fillable form & signature fields for an uploaded PDF template (#7736, Slice 21): zero tools, <<< >>> fenced extracted PDF text, full injection guards, 100% deterministic fallback when AI is off.
  'sign.template_field_suggest': 'sign',
  // Vy (the general manager) summarizing signer required attachment checklist completeness and drafting a copyable missing-document request (#7785, Slice 23): zero tools, <<< >>> fenced metadata only, deterministic missing/tiny/duplicate-SHA256/mismatch checks authoritative, human approves before sending.
  'sign.attachment_checklist_check': 'sign',
  // Vy (the general manager) advising on saved signature & company stamp image clarity and print readiness (#7784, Slice 22): zero tools, <<< >>> fenced label + numeric metrics only, 100% deterministic baseline when AI is off, advisory only.
  'sign.signature_kit_check': 'sign',
  // Vy (the general manager) writing a 3-line weekly signing conversion pulse & stuck >48h deals brief (#7786, Slice 24): zero tools, strictly excludes hr_contract & meeting_minutes, <<< >>> fenced titles/names only, 100% deterministic fallback when AI is off.
  'sign.pipeline_pulse_brief': 'sign',
  // Vy (the general manager) extracting multi-installment payment milestones from contract text (#7840, Slice 30): zero tools, strictly excludes hr_contract & meeting_minutes, <<< >>> fenced contract text, full injection guards on RAW output, 100% deterministic fallback when AI is off, human confirms before saving.
  'sign.installment_extract': 'sign',
  'sign.installment_reminder_draft': 'sign',
  // Wave 41-2 Vy -> eSign non-confidential operational dispatch planner (#14017): routes whole-org owner/admin eSign prompts to the 3 aggregate packs with PiiShield/amount/ID/confidential-hint scrubbing, deterministic AI-off fallback, zero auto-send/sign/token minting.
  'sign.vy_ops_dispatch': 'sign',
  // Member-scoped Vy summarizing one readable note (notes N8, #1677, ADR-0049): stores a private member_vy_result until the author explicitly accepts it.
  'notes.summary': 'notes',
  // Member-scoped Vy suggesting personal to-dos from one readable note (notes N8, #1677, ADR-0049): stores private suggestions until the reader explicitly confirms them.
  'notes.todo_suggest': 'notes',
  // Member-scoped Vy daily focus planner & overdue reschedule suggestions on My Work (notes v2 T4b, #3563, ADR-0049): stores counts only; caller confirms every reschedule.
  'notes.todo_plan': 'notes',
  // Member-scoped Vy inbox organizer proposing notebooks & #tags for unfiled notes (notes v2 E5b, #3563, ADR-0049): stores counts only; caller confirms every move/tag update.
  'notes.organize': 'notes',
  // Metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter over shared org wiki pages and Onboarding SOP Packs (Wave 34D Slice 3, Refs #10721, ADR-0037): zero tools, <<< >>> fenced content, strictly read-only proposals; human confirms before creating a new draft.
  'wiki.sop_audit': 'notes',
  // Email E9 (#546, email plan section 3.10): AI campaign drafting and rewrites, tainted and always landing as drafts for human approval.
  'email.draft': 'email',
  'email.rewrite': 'email',
  // Uy post-send aggregate campaign performance summary (#9082): reads aggregate non-PII metrics only, grounded by summaryNumbersOutside.
  'email.campaign_summary': 'email',
  // Uy campaign reply opt-out intent classifier (#9834): optional metered LLM fallback after deterministic keyword rules; creates a suppression proposal for human approval.
  'email.reply_opt_out': 'email',
  // Uy optional rephrase of deterministic send-time recommendation (#9835): aggregate counts only, zero PII, zero open-pixel metrics, grounded by summaryNumbersOutside; degrades to plain deterministic sentence when AI is off or budgeted.
  'email.send_time_explain': 'email',
  // Uy optional step-level sequence funnel optimization summary (#10762): aggregate counts/rates and step orders/delays only, zero PII, grounded by summaryNumbersOutside.
  'email.sequence_funnel_summary': 'email',
  // Uy multi-branch customer journey template recommendations & step-copy drafts (#13110): zero PII aggregate funnel counts for recommendations, fenced goal/label for step copy, tainted drafts only, deterministic AI-off fallback.
  'email.journey_recommend': 'email',
  'email.journey_step_copy': 'email',
  // Ludy Messenger Phase 2A (#9580, Refs #9274): @Vy mention replies in channels/DMs/threads, metered through the org AI budget.
  'messenger.vy_mention': 'messenger',
  // Ludy Mail Slice 4a (#13451, Epic #13355, docs/plan/ludy-mail.md section 6): tool-less, ADR-0018 cryptographic-nonce-fenced
  // inbound email triage & action extraction, multi-message thread summary, and author-private reply draft.
  'mail.triage_and_extract': 'mail',
  'mail.thread_summary': 'mail',
  'mail.reply_draft': 'mail',
  // Vy's metered Client Portal payment-nudge, CSAT recovery & testimonial drafter (#10913, Wave 35A Slice 3): zero tools, <<< >>> fenced untrusted text, decimal.js money/bank/memo grounding, 100% deterministic VI/EN fallback; zero DB writes or auto-sends.
  'projects.portal_cash_csat_draft': 'projects',
} as const satisfies Record<string, string>;
export type AiFeature = keyof typeof AI_FEATURES;
export const AI_FEATURE_KEYS = Object.keys(AI_FEATURES) as AiFeature[];

// The tokens one model call used, as the provider reported them (0 when it reported none).
export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
  // Speech to text (#2578): the seconds of audio the call transcribed, as the caller measured them. Absent for a call priced by tokens.
  audioSeconds?: number | undefined;
  // Image generation (#13207): number of images generated, priced per image via AI_PRICE_IMAGE. Absent for token/audio calls.
  imageCount?: number | undefined;
}
export type AiUsageSink = (usage: AiUsage) => void;

// Who a call is for: the org whose budget it counts against, the agent that made it, if one did, and the meter that asks
// the database in the caller's own authority.
export interface AiScope {
  orgId: string;
  agentId?: string | undefined;
  // Vy working for one member (ADR-0049 decision 6): the run this call belongs to. The member is the meter's own user and the agent is
  // the kernel's (the member's own Vy), never a value of the call.
  memberRunId?: string | undefined;
  meter: AiMeter;
  // Optional module override so cross-module orchestrators such as Ludy Flows charge AI spend
  // against the triggering domain module's budget rather than 'kernel' (#13534).
  moduleOverride?: string | undefined;
  // Optional observer invoked after meter.step() settles, receiving the persisted ludy_kernel.ai_step.id (or null if skipped/failed)
  // so orchestration tables such as automation_flow_step_run can link directly to the metered AI step (#13534).
  onStepRecorded?: ((stepId: string | null, info: { feature: AiFeature; outcome: AiStepOutcome; usage: AiUsage }) => void) | undefined;
}

export interface AiCall {
  feature: AiFeature;
  module: string;
  orgId: string;
  agentId: string | null;
  // Set for a call made by Vy in member mode: the run it belongs to, ids only.
  memberRunId?: string | null | undefined;
  // What the call is expected to use, when the caller knows it before the call (a transcription chunk's measured audio seconds): a meter may admit the call on its projected cost
  // (#2863 item 8). Absent for a call priced only by what the provider reports.
  expected?: AiUsage | undefined;
}

export interface AiMeter {
  // Before the call. Returns a reservation id when backed by an admission hold, or throws AiBudgetExhaustedError when a budget that covers it is spent.
  admit(call: AiCall): Promise<string | void>;
  // After the call, with what it used and any reservation id to delete in the same transaction. A failure here never fails the call: the caller logs it.
  record(call: AiCall, usage: AiUsage, reservationId?: string): Promise<void>;
  // Best-effort release of an admitted reservation when the call failed before recording usage.
  release?(call: AiCall, reservationId: string): Promise<void>;
  // The call's row in the per-call ledger (ludy_kernel.ai_step, #7279), told once per metered call whatever its outcome, after record() or release() (or, for a refused call, instead of them). Best-effort: a failure
  // is logged by metered() and never fails the call. Returns the persisted ai_step.id when available (#13534). Ids, counts and fixed codes only.
  step?(call: AiCall, step: AiStep): Promise<string | null | void>;
}

// How a metered call ended: succeeded; unusable (paid, the answer was not usable); cut_off (an abort or a deadline ended it, settled at the usage the budget counted, zero when it counted nothing); failed (released, counted nothing, and not a cut-off of a sent request); refused (the budget refused it).
export type AiStepOutcome = 'succeeded' | 'unusable' | 'cut_off' | 'failed' | 'refused';

export interface AiStepHashes {
  promptHash?: string | null | undefined;
  toolsetHash?: string | null | undefined;
}

export interface AiPromptHashInput {
  system?: string | undefined;
  prompt?: string | undefined;
  attachments?: readonly Uint8Array[] | undefined;
}

export interface AiStep {
  outcome: AiStepOutcome;
  // What the call was settled at (zeros for a failed or refused call).
  usage: AiUsage;
  // The model name and the provider's request id as the answer reported them, only when they are a safe label (never text); else null.
  modelId: string | null;
  requestId: string | null;
  // SHA-256 hex digest of the prompt and toolset as sent (never the text), or null when not supplied (#7301).
  promptHash: string | null;
  toolsetHash: string | null;
}

// A budget that covers the call is spent: the org's, the module's or the agent's. retryAt: when the month turns and
// the budget starts again (an owner can raise it sooner).
export class AiBudgetExhaustedError extends Error {
  readonly scope: 'org' | 'module' | 'agent';
  readonly retryAt: string | null;
  constructor(scope: 'org' | 'module' | 'agent', retryAt: string | null) {
    super(`AI budget spent (${scope})`);
    this.name = 'AiBudgetExhaustedError';
    this.scope = scope;
    this.retryAt = retryAt;
  }
}

// A call made outside withAiScope: refused, never sent unmetered.
export class AiMeterMissingError extends Error {
  constructor(feature: string) {
    super(`AI call ${feature} refused: it was made outside an AI scope`);
    this.name = 'AiMeterMissingError';
  }
}

const scopes = new AsyncLocalStorage<AiScope>();

const SAFE_MODEL_LABEL = /^[A-Za-z0-9._:/-]{1,80}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:/-]{1,128}$/;
const SAFE_SHA256 = /^[0-9a-f]{64}$/;

function safeHash(value: string | null | undefined): string | null {
  return typeof value === 'string' && SAFE_SHA256.test(value) ? value : null;
}

/** Lowercase hex SHA-256 of the prompt as sent (never the text itself), for ludy_kernel.ai_step.prompt_hash (#7301). */
export function hashPrompt(input: string | AiPromptHashInput): string {
  const hash = createHash('sha256');
  if (typeof input === 'string') {
    hash.update(input, 'utf8');
  } else {
    const attachmentHashes = input.attachments?.map((buf) => createHash('sha256').update(buf).digest('hex'));
    const payload = attachmentHashes && attachmentHashes.length > 0
      ? [input.system ?? null, input.prompt ?? null, attachmentHashes]
      : [input.system ?? null, input.prompt ?? null];
    hash.update(JSON.stringify(payload), 'utf8');
  }
  return hash.digest('hex');
}

/** Lowercase hex SHA-256 of the sorted tool names sent to the model (never descriptions or schemas), for ludy_kernel.ai_step.toolset_hash (#7301). */
export function hashToolset(tools: readonly string[] | Readonly<Record<string, unknown>> = []): string {
  const names = Array.isArray(tools) ? [...tools] : Object.keys(tools);
  names.sort();
  return createHash('sha256').update(JSON.stringify(names), 'utf8').digest('hex');
}

/** Deterministic SHA-256 hash of an empty toolset (zero-tool model calls). */
export const EMPTY_TOOLSET_HASH = hashToolset([]);

// The model name and the request id a result or an error carries in its `response` (the AI SDK's response metadata), kept only when they are a safe label.
function responseInfo(source: unknown): { modelId: string | null; requestId: string | null } {
  const response = typeof source === 'object' && source !== null ? (source as { response?: unknown }).response : undefined;
  const meta = typeof response === 'object' && response !== null ? (response as { id?: unknown; modelId?: unknown }) : {};
  return {
    modelId: typeof meta.modelId === 'string' && SAFE_MODEL_LABEL.test(meta.modelId) ? meta.modelId : null,
    requestId: typeof meta.id === 'string' && SAFE_REQUEST_ID.test(meta.id) ? meta.id : null,
  };
}

// Runs fn with the org (and agent) its model calls count against. The API enters it per request, the worker per job.
export function withAiScope<T>(scope: AiScope, fn: () => Promise<T>): Promise<T> {
  return scopes.run(scope, fn);
}

// For the evals and the conformance suite, which measure the model itself against no org: calls count nowhere. Never
// import it from product code (meter-coverage.test.ts fails when something outside a test directory does).
export const UNMETERED: AiMeter = {
  admit: async () => {},
  record: async () => {},
  release: async () => {},
};

function tokens(usage: { inputTokens: number | undefined; outputTokens: number | undefined; audioSeconds?: number | undefined; imageCount?: number | undefined } | undefined): AiUsage {
  const used: AiUsage = { inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 };
  if (usage?.audioSeconds !== undefined) used.audioSeconds = usage.audioSeconds;
  if (usage?.imageCount !== undefined) used.imageCount = usage.imageCount;
  return used;
}

// An abort or a deadline that cut the call off while the request was out (the fetch's AbortError, the timeout signal's TimeoutError, the AI SDK's ResponseAborted, undici's
// HeadersTimeoutError and BodyTimeoutError for a provider that took the request and never answered): the provider has the whole input and may have started the answer, so the call
// was paid for even though no usage came back (#5816). Also an error a call wraps its abort in: one whose cause (through Error causes only, two deep) is such an abort, or the
// transcription's own TranscriptionError of kind `timeout` (its request is aborted by the deadline and re-thrown under its own name; only that class, by name, so no other error
// that happens to carry a `kind` can bill a call).
const CUT_OFF_NAMES = new Set(['AbortError', 'TimeoutError', 'ResponseAborted', 'HeadersTimeoutError', 'BodyTimeoutError']);
function isCutOff(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error)) return false;
  if (CUT_OFF_NAMES.has(error.name)) return true;
  if (error.name === 'TranscriptionError' && (error as { kind?: unknown }).kind === 'timeout') return true;
  return depth < 2 && error.cause instanceof Error && isCutOff(error.cause, depth + 1);
}

// What a cut-off call is settled at when the caller gave no cutOff: the input side of what it expected (its tokens in, and its audio seconds), never the output it was expected
// to write: a call cut off before it answered did not produce that output (#5823).
function inputPart(expected: AiUsage): AiUsage {
  const input: AiUsage = { inputTokens: expected.inputTokens, outputTokens: 0 };
  if (expected.audioSeconds !== undefined) input.audioSeconds = expected.audioSeconds;
  if (expected.imageCount !== undefined) input.imageCount = expected.imageCount;
  return input;
}

// What a text call is projected to use when its caller did not say (#5823). The prompt is not known at admit (the call is a thunk that builds it), so admit reserves against a typical call:
// DEFAULT_PROJECTED_INPUT_TOKENS in and a full DEFAULT_MAX_OUTPUT_TOKENS out, the cap chatModel puts on a call that names none. Without it the budget check priced the call at zero and could
// not refuse it. Priced by the meter (aiCost) and never more than a ceiling: a successful call still records what the provider reported.
export const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const DEFAULT_PROJECTED_INPUT_TOKENS = 4_000;

// A call that is not a call to the deployment's chat model keeps its own rule and is projected at nothing unless its caller says: `kernel.coworker_chat` goes to the operator's external agent
// gateway (external-agent-http.ts), whose output is bounded by the stream's byte cap (maxOutputBytes) and its timeout, whose usage is what the remote agent reports in the stream, and whose
// cost Ludy has no price for; a cut-off turn is released to zero and named in the log. `meetings.transcribe` is priced by audio seconds, which its caller always passes as `expected`.
const OWN_RULE = new Set<AiFeature>(['kernel.coworker_chat', 'meetings.transcribe', 'conversation.attachment_transcribe', 'ads.creative_image']);

/** What the meter reserves against before a call: what the caller expects, else the default for a text call, else nothing (a call on its own rule). */
export function projectedUsage(call: Pick<AiCall, 'feature' | 'expected'>): AiUsage | undefined {
  if (call.expected) return call.expected;
  return OWN_RULE.has(call.feature) ? undefined : { inputTokens: DEFAULT_PROJECTED_INPUT_TOKENS, outputTokens: DEFAULT_MAX_OUTPUT_TOKENS };
}

// The `metered` call a model request belongs to, so the chat model (call-bounds.ts) can tell it the request went out and how big the prompt was, with no change at the call site.
const requests = new AsyncLocalStorage<(inputTokens: number) => void>();

/** Called by the chat model at the point a request leaves, with the tokens its prompt is estimated to hold: the call counts as sent and, if a deadline then cuts it off, is settled at that input. */
export function noteModelRequest(inputTokens: number): void {
  requests.getStore()?.(inputTokens);
}

/** Called by a call at the point its request goes out. A call cut off before that (a signal already aborted, a cancel before sending) never reached the provider and is not settled. */
export type AiSent = () => void;

// The one door to the model: `call` is the generateText call, made only once the meter admitted it. The caller's own
// sink (onUsage) sees the same tokens. Counts what the call used even when the answer was unusable (the model was paid
// for it); a call that failed before an answer releases any admission hold and counts nothing, except a call that an abort
// or a deadline cut off, which is counted at `cutOff` (what the caller knows the provider already holds, such as the input it
// sent) or else at the input part of `expected`: the hold is settled as a spend, never released to zero, so a timeout cannot be repeated
// for free. With neither, there is nothing to settle at and the hold is released as before. Only a call whose request went out is settled: `call` receives `sent` and calls it where its
// request leaves (never when its signal was already aborted); a call that fails before that, or that never calls it, is released and counts nothing. A deadline that fires while the
// connection is still being made cannot be told from one that fires mid-request (the fetch gives no sign of the connection): such a call is settled once `sent` was called; the transports'
// own connect timeouts surface as network errors, not as aborts, and are released.
// `expected` is what the caller knows the call will use before it is made; the meter reserves against it in admit().
export async function metered<R extends { usage: { inputTokens: number | undefined; outputTokens: number | undefined; audioSeconds?: number | undefined; imageCount?: number | undefined } }>(
  feature: AiFeature,
  call: (sent: AiSent) => Promise<R>,
  onUsage?: AiUsageSink,
  expected?: AiUsage,
  cutOff?: AiUsage,
  hashes?: AiStepHashes,
): Promise<R> {
  const scope = scopes.getStore();
  if (!scope) throw new AiMeterMissingError(feature);
  const { meter } = scope;
  const effectiveModule =
    typeof scope.moduleOverride === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(scope.moduleOverride)
      ? scope.moduleOverride
      : AI_FEATURES[feature];
  const info: AiCall = { feature, module: effectiveModule, orgId: scope.orgId, agentId: scope.agentId ?? null, memberRunId: scope.memberRunId ?? null };
  if (expected) info.expected = expected;
  const promptHash = safeHash(hashes?.promptHash);
  const toolsetHash = safeHash(hashes?.toolsetHash);
  const noteStep = async (outcome: AiStepOutcome, used: AiUsage, source?: unknown) => {
    if (!meter.step) return;
    let recordedStepId: string | null = null;
    try {
      const res = await meter.step(info, { outcome, usage: used, ...responseInfo(source), promptHash, toolsetHash });
      if (typeof res === 'string' && res.length > 0) recordedStepId = res;
    } catch (error: unknown) {
      console.error(`[ai-meter] could not record the ${feature} step`, error instanceof Error ? error.name : typeof error);
    }
    try {
      scope.onStepRecorded?.(recordedStepId, { feature, outcome, usage: used });
    } catch (error: unknown) {
      console.error(`[ai-meter] onStepRecorded failed for the ${feature} step`, error instanceof Error ? error.name : typeof error);
    }
  };
  let admitted: string | void;
  try {
    admitted = await meter.admit(info);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) await noteStep('refused', { inputTokens: 0, outputTokens: 0 });
    throw error;
  }
  const reservationId = typeof admitted === 'string' ? admitted : undefined;
  let recorded = false;
  const settle = async (used: AiUsage, outcome: AiStepOutcome, source?: unknown) => {
    recorded = true;
    try {
      await meter.record(info, used, reservationId);
    } catch (error: unknown) {
      console.error(`[ai-meter] could not record a ${feature} call`, error instanceof Error ? error.name : typeof error);
    }
    await noteStep(outcome, used, source);
    try {
      onUsage?.(used);
    } catch (error: unknown) {
      console.error(`[ai-meter] onUsage failed for a ${feature} call`, error instanceof Error ? error.name : typeof error);
    }
  };
  const release = async () => {
    if (recorded || !reservationId || !meter.release) return;
    try {
      await meter.release(info, reservationId);
    } catch (error: unknown) {
      console.error(`[ai-meter] could not release a ${feature} reservation`, error instanceof Error ? error.name : typeof error);
    }
  };
  let result: R;
  let requestSent = false;
  const noted: { promptTokens?: number } = {};
  const sent: AiSent = () => {
    requestSent = true;
  };
  try {
    result = await requests.run((inputTokens) => {
      noted.promptTokens = inputTokens;
      sent();
    }, () => call(sent));
  } catch (error: unknown) {
    // The caller's cut-off, else the input of what it expected, else the prompt the chat model sent (its estimated size), else the input of the default projection: a text call that went out is never settled at zero (#5823).
    const projected = projectedUsage(info);
    const fallback = noted.promptTokens !== undefined ? { inputTokens: noted.promptTokens, outputTokens: 0 } : projected ? inputPart(projected) : undefined;
    const cutOffUsage = isCutOff(error) && requestSent ? (cutOff ?? (expected ? inputPart(expected) : undefined) ?? fallback) : undefined;
    if (NoObjectGeneratedError.isInstance(error) && error.usage) {
      await settle(tokens(error.usage), 'unusable', error);
    } else if (cutOffUsage) {
      await settle(cutOffUsage, 'cut_off');
    } else {
      // A call cut off with nothing to settle at is released to zero: named here (the feature key only, never a prompt or an answer) so a feature that still passes neither `cutOff` nor `expected` shows up (#5816).
      // Named when its request went out with nothing to settle at (a call on its own rule that passed no usage), and when a call on its own rule that passes neither is cut off, since it never says it was sent.
      if (isCutOff(error) && (requestSent || (!cutOff && !expected && OWN_RULE.has(feature)))) console.warn(`[ai-meter] a ${feature} call was cut off with no cutOff or expected usage: its reservation was released to zero`);
      await release();
      // A cut-off whose request went out is a cut_off step at zero (the provider may have billed it: the ledger never invents usage, the outcome says so); anything else that
      // ended the call is failed. The usage is what the budget settled the call at, never more.
      await noteStep(isCutOff(error) && requestSent ? 'cut_off' : 'failed', { inputTokens: 0, outputTokens: 0 });
    }
    throw error;
  }
  await settle(tokens(result.usage), 'succeeded', result);
  return result;
}

// The estimated cost of calls in the deployment's price unit (AI_PRICE_*, per million tokens, and per minute of audio for speech to
// text), as a decimal string with 6 decimals. Without a price AI costs nothing to count: the budget then counts calls' tokens only
// through its report.
export function aiCost(
  usage: readonly AiUsage[],
  price: { inputPerMTok: string; outputPerMTok: string; audioPerMinute?: string | undefined; imagePerUnit?: string | undefined } | undefined,
): string {
  if (!price) return '0';
  let tokenCost = new Decimal(0);
  let audioCost = new Decimal(0);
  let imageCost = new Decimal(0);
  for (const call of usage) {
    tokenCost = tokenCost.plus(new Decimal(call.inputTokens).times(price.inputPerMTok)).plus(new Decimal(call.outputTokens).times(price.outputPerMTok));
    if (call.audioSeconds !== undefined && price.audioPerMinute) audioCost = audioCost.plus(new Decimal(call.audioSeconds).dividedBy(60).times(price.audioPerMinute));
    if (call.imageCount !== undefined && price.imagePerUnit) imageCost = imageCost.plus(new Decimal(call.imageCount).times(price.imagePerUnit));
  }
  return tokenCost.dividedBy(1_000_000).plus(audioCost).plus(imageCost).toFixed(6);
}
