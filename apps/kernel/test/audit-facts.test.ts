// Audit facts keep no classified value (#1626, plan §4.10): a source scan of every audit fact a command writes, through
// ctx.audit(...) or the audit facts of a DomainError ({ audit: { ... } }). It fails when
// - a fact's key names a column some manifest classifies (anything but internal: pii, contact, payment, national_id,
//   national_id_if_individual, sensitive), in snake_case or camelCase, and its value is not auditValue(...), or
// - a fact's value reads such a column (`before.tax_code`, `row['tax_code']`), reads a row from the database by a
//   computed key (`before[key]`), or names a variable called like one (`{ code: taxCode }`) outside auditValue(...), or
// - an auditValue(T, '<column>', ...) reads another classified column than the one it names, or
// - a fact passed by name, spread into one or handed to ctx.audit whole (#1632) holds a whole row or a classified column
//   a query selects, or is built (from {}, [], a Map or a Set) by writes that break the rules above, or what its
//   declaration holds does (an object written out, a path, a choice's branches, a copy such as .map(...)), or
// - a fact spreads a call: the returns of a function of the same file are read as facts, any other call is a finding,
//   as are facts handed to ctx.audit whole that are neither written out nor a traced declaration, or
// - a fact's whole value is a parameter (a command's `input`) of a function that is not a helper read below, or a name
//   destructured from a classified property (`const { tax_code: code } = before`), or
// - a fact reads a query's column by the alias a classified column was selected as (`select('tax_code as code')`), or
//   a name holds a call's result computed from a classified column (`formatTaxCode(before.tax_code)`) by a call that
//   neither masks it (auditValue, a hash, a count, a yes or no) nor takes ctx, or
// - facts are written through anything but a call of ctx.audit or a DomainError's `audit:` (`c.audit(...)`, a
//   destructured `audit`, `ctx['audit']`) (#1821).
// What a name is given after its declaration (`facts = { ...facts, email }`, `name += ...`, Object.assign(name, ...),
// `facts.email = ...` on an object written out) is read like its initializer; a `let` with no value written any other
// way is not traced. Casts, parentheses and non-null assertions are seen through. A length or size of a value is a
// count. A value computed before the call (a comparison, arithmetic, a call that takes ctx) holds none of what it read.
// A helper that passes its parameter on to ctx.audit has every call of it in its file read: as the facts (social's
// bulk-edit `audit(ctx, result, facts)`, where a call whose facts are not written out is a finding) or as a fact's value
// (`done(reason)`); a helper with no call in its file is a finding. Any other destructured name is checked by its name
// only, and the db tests (audit-facts.db.test.ts and each command's own) check what the rows hold.
// auditValue (@ludy/kernel-contract) replaces a classified value with a marker naming its class. Facts whose key or value
// names a classified column but hold internal data (an account's name, a command's name) are listed below per file,
// each as the exact fact key and value it covers, with its reason; an entry covers nothing else in its file (#1632).
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditValue, columns, type DataClass } from '@ludy/kernel-contract';
import {
  BUILT,
  COPY_OF,
  QUERY,
  ROOT,
  SCANNED,
  balanced,
  blank,
  classifiedColumns,
  collapse,
  escape,
  heldPart,
  objectish,
  snake,
  sources,
  splitTop,
  unreadProperties,
  unwrap,
  valueAt,
  variables,
} from './source-scan.ts';

// A call whose result is no classified value though it reads one (#1821): a mask (auditValue, a keyed hash), a count, or
// a yes or no (`Boolean(x)`, `isValidTaxCode(x)`, `hasEmail(x)`).
const MASKS = /(?:^|\.)(?:auditValue|keyedHash|hashText|sha256|count|Boolean|is[A-Z]\w*|has[A-Z]\w*)$/;

// Facts whose key or value names a classified column but holds internal data, per file, with the reason. An entry is
// `<fact key> <- <value>` (whitespace collapsed; the key itself for a shorthand property) and covers that fact only;
// a name with a declaration is listed with its initializer, `<key> <- <name> = <initializer>`, and what is written to
// it after the declaration is still read (#1821).
const ALLOWED: Record<string, Record<string, string>> = {
  'packages/kernel/src/agents.ts': {
    'proposal_command <- info.name': 'the name of the command a proposal runs',
    'title <- before.title': 'the title of a position in the org chart (ludy_kernel.position.title, internal)',
    // `reason` is also the name of ludy_finance.misa_amis_push.reason (MISA AMIS's refusal text, personal data since #4015); none of these facts carries it.
    'reason <- reason': 'why a run did not start, a code of the run-start result (a closed set)',
    "reason <- ' '": "why a proposal was not created or approved, a code written out at the call (a closed set)",
    'decision <- decision.reason': "the approval policy's decision code (a closed set), not free text",
  },
  // Not classified before the labels of a meeting (ludy_meetings.meeting_label.label, personal data since #4964) made the name `label` one; none of these facts carries a meeting label.
  'packages/kernel/src/conversations.ts': { 'label <- input.intent': 'the intent a conversation was set to, a closed set of codes (ludy_kernel.conversation.intent), written under the key label' },
  // Not classified before the place of a meeting (ludy_meetings.meeting.place, personal data since #5013) or lifecycle reminder due date (ludy_crm.lifecycle_reminder.due_on, personal data since #12846) made those names classified; these facts carry internal to-do/onboarding/project due dates or card move direction, never a customer's birthday.
  'modules/notes/src/onboarding-packs.ts': {
    'hasDueOn <- dueOn !== null': 'whether an internal SOP onboarding assignment has a due date (boolean), never a customer birthday (#12846)',
  },
  'modules/notes/src/system.ts': {
    'dueOn <- row.due_on': 'due date of an internal employee to-do (ludy_notes.todo.due_on, internal), never a customer birthday (#12846)',
  },
  'modules/notes/src/todos.ts': {
    'place <- input.place': 'where a to-do was moved relative to its anchor, the word before or after (a closed set)',
    'dueOn <- input.dueOn': 'due date of an internal employee to-do (ludy_notes.todo.due_on, internal), never a customer birthday (#12846)',
    'dueOn <- next.due_on': 'due date of an internal employee to-do (ludy_notes.todo.due_on, internal), never a customer birthday (#12846)',
  },
  'modules/projects/src/automations.ts': {
    'dueOn <- input.dueOn': 'due date of an internal project task (ludy_projects.task.due_on, internal), never a customer birthday (#12846)',
  },
  'modules/projects/src/portal-doc-requests.ts': {
    'dueOn <- row.due_on': 'due date of a project portal document request (ludy_projects.portal_doc_request.due_on, internal), never a customer birthday (#12846)',
  },
  'modules/projects/src/columns.ts': { 'place <- input.place': 'where a column or task was moved relative to its anchor, the word before or after (a closed set)' },
  'modules/projects/src/projects.ts': { 'place <- input.place': 'where a task was moved relative to its anchor, the word before or after (a closed set)' },
  'packages/kernel/src/mcp.ts': { 'label <- input.label': 'the label of an MCP pairing the member typed for their own device (ludy_kernel.mcp_pairing, internal), never a meeting label' },
  'modules/social/src/review-checklist.ts': {
    'label <- s.label': 'the text of an item of the review checklist of the org (ludy_social.review_check.label, internal)',
    'items <- saved.map((s) => ({ id: s.id, connection_id: s.connectionId, label: s.label }))': 'the checklist items saved, by id and text (ludy_social.review_check.label, internal)',
  },
  'modules/social/src/review-links.ts': {
    'cleared <- body === null': 'whether the reply was cleared, a boolean',
    'member <- userId = data.data.userId': "the removed member's user id, from the event's parsed payload (zod's .data)",
  },
  'packages/kernel/src/proposal-reminders.ts': {
    'policy <- input': "the command's whole input, the policy's three day counts",
    'recipients <- Object.fromEntries([...recipients].map(([s, ids]) => [s, ids.length]))': 'how many members each stage reminded, a count per stage',
  },
  'packages/kernel/src/org-address.ts': { 'cleared <- email === null': 'whether the contact address was cleared, a boolean' },
  'modules/crm/src/booking-feed.ts': { 'member <- userId = data.data.userId': "the removed member's user id, from the event's parsed payload (zod's .data)" },
  'modules/crm/src/company-dossier.ts': { 'claimsCount <- claimsCount = input.deckClaims.claims.length': 'count of deck claims extracted from a partner deck, never their quotes or text (#9552)' },
  'modules/finance/src/accounts.ts': {
    'name <- account.name': "the previous name of an account of the org's chart (ludy_finance.account.name, internal)",
    'name <- name = input.name ?? account.name': "the new name of an account of the org's chart (ludy_finance.account.name, internal)",
  },
  // Not classified before the meetings transcript's `text` column (#2578) made the name one; neither fact carries a classified value.
  'modules/finance/src/cash-voucher.ts': {
    'learned_bank_rule <- learned.text': "the id of the ludy_finance.bank_party_rule row the voucher taught (learnFromVoucher returns the new row's id as `text`), not a keyword or a statement line",
    'amount <- total = voucherTotal(payload.lines)': 'total cash voucher amount computed from voucher lines, never classified briefing line text',
    'lines <- payload.lines.length': 'count of cash voucher accounting lines',
  },
  'modules/finance/src/categorization.ts': { 'matchText <- text = keywordRuleText(input.keyword)': "the keyword of a categorization rule of the org's chart (ludy_finance.categorization_rule, internal)" },
  // The posting date of a sale or purchase recorded late: `late` is why it was posted late, the word `opening` or `locked`, not the free text of ludy_finance.einvoice_draft.late_reason that shares the name (#3535).
  'modules/finance/src/record.ts': {
    'late_reason <- late = lateDate ? await lateReason(ctx, legalEntityId, invoice.issueDate, lateDate) : null': 'why a document was posted on a later date, the word opening or locked (ludy_finance.purchase_document.late_reason, a closed set)',
    'learned_rules <- learned = !learnsRules(postingRegime) ? [] : await learnFromApproval(ctx, { direction, partyId, documentId: document.id, lines })': 'account-rule ids learned from purchase or sale invoice lines, never classified briefing line text',
  },
  'modules/finance/src/bank.ts': {
    'bankAccount <- input.bankAccount': 'the chart account code (112x) the statement is for, not a bank account number',
    'filename <- input.filename': 'the filename of a bank statement import (internal, not personal data)',
    'to <- dates.at(-1)': 'end date of the bank feed batch derived from feed line dates, never classified briefing line text',
  },
  'modules/finance/src/bank-account-number.ts': {
    'bankAccount <- input.bankAccount': 'the chart account code (112x) a bank account number is recorded on, not the number',
    'bankAccount <- removed.bank_account': 'the chart account code (112x) the removed number was recorded on, not the number',
    'bankCode <- input.bankCode': 'the bank list code (a public code such as VCB) the number is recorded at, not an account number; the name only collides with the HR payment column of the same name',
    'previousBankCode <- replaced.bankCode': 'the bank list code the number was recorded at before the change, a public code, not an account number',
  },
  'modules/finance/src/bank-feed.ts': {
    'bankAccount <- input.bankAccount': 'the chart account code (112x) a bank feed account maps to, not a bank account number',
    'bankAccount <- removed.bank_account': 'the chart account code (112x) the removed mapping pointed at, not a bank account number',
    'lines <- 0': 'zero-line count when a bank feed pull leaves no new lines after cut-over',
  },
  'modules/finance/src/missing-invoices.ts': { 'skipped <- skipped': 'the periods too large to reconcile' },
  'modules/finance/src/portal-list.ts': { 'skipped <- input.skippedCount': "the count of the portal list's skipped rows, not the rows" },
  // `reason` below is the name that ludy_finance.misa_amis_push.reason (MISA AMIS's refusal text, personal data since #4015) shares; no fact of these files carries that column.
  'modules/social/src/archive.ts': {
    'skipped <- result.skipped.map((s) => ({ post_id: s.postId, reason: s.reason }))': 'the post ids left out and why',
    'reason <- s.reason': "why a post was left out, a code of the archive result (a closed set)",
  },
  'modules/social/src/bulk-edit.ts': {
    'skipped <- result.skipped.map((s) => ({ post_id: s.postId, reason: s.reason }))': 'the post ids left out and why',
    'reason <- s.reason': "why a post was left out, a code of the bulk edit result (a closed set)",
    '...facts <- facts': 'audit wrapper parameter spreading the caller-supplied audit keys, not ludy_crm.pre_meeting_brief.facts (#9751)',
  },
  'modules/meetings/src/live-assemble.ts': {
    'missingSeqs <- missing.slice(0, 50)': 'integer sequence numbers of missing live audio chunks derived from local assemble plan object named facts, not ludy_crm.pre_meeting_brief.facts (#9751)',
  },
  'modules/social/src/evergreen.ts': { "reason <- ' '": 'why evergreen was switched off, a code written out at the call' },
  'modules/social/src/publish-hold.ts': {
    'reason <- input.reason': "the hold's own reason, a member's free text (ludy_social.publish_hold.reason), in the audit log as before and not in the personal-data registry: #4109",
    'reason <- live.reason': "the released hold's own reason, a member's free text (ludy_social.publish_hold.reason), in the audit log as before and not in the personal-data registry: #4109",
  },
  'modules/social/src/recurring.ts': { 'reason <- reason': 'why a recurrence was switched off, a code of the caller (a closed set)' },
  'modules/social/src/remove.ts': { 'reason <- reason = input.reason ? input.reason : null': "why a variant removal was asked, a member's free text (ludy_social.post_variant.remove_reason), in the audit log as before and not in the personal-data registry: #4109" },
  'packages/kernel/src/calendar-connections.ts': { 'reason <- input.reason': "why a calendar connection was revoked or marked, the command's own input, in the audit log as before; free text not in the personal-data registry: #4109" },
  'packages/kernel/src/commands.ts': {
    'signature_reason <- signature.reason': "the reason of an inbound mail's signature check, a code of the verifier (a closed set)",
    // Not classified before ludy_crm.dy_action_bundle.items (#9313) made the name `items` one; bulk-approve audit facts carry outcome counts and proposal metadata, never Dy action bundle items.
    "approved <- results.filter((r) => r.outcome === ' ').length": 'count of proposals approved in the bulk batch, never Dy action bundle items',
    "rejected <- results.filter((r) => r.outcome === ' ').length": 'count of proposals rejected in the routine run batch, never Dy action bundle items',
    "refused <- results.filter((r) => r.outcome === ' ').length": 'count of proposals refused in the bulk batch, never Dy action bundle items',
    "items <- results.map((r, i) => { const accept_unverified_signature = input.items[i]?.acceptUnverifiedSignature === true; return r.outcome === ' ' ? { id: r.id, outcome: r.outcome, accept_unverified_signature } : { id: r.id, outcome: r.outcome, code: r.code, rule: r.rule, accept_unverified_signature }; })": 'proposal ids, outcome codes, rule codes, and signature flags from bulk approval, never Dy action bundle items',
    "items <- results.map((r) => r.outcome === ' ' ? { id: r.id, outcome: r.outcome } : { id: r.id, outcome: r.outcome, code: r.code, rule: r.rule })": 'proposal ids, outcome codes, and rule codes from routine run batch rejection, never Dy action bundle items',
  },
  'packages/kernel/src/numbering.ts': { 'reason <- input.reason': "the reason a document number was voided, a member's free text, in the audit log as before and not in the personal-data registry: #4109" },
  'modules/ads/src/launch-run.ts': { 'reason <- reason': "why a launch step was dropped, 'stale' or 'settled'" },
  'modules/crm/src/sales-orders.ts': {
    'hasReason <- reason !== null': 'whether a decline gave a reason, a boolean',
    'lines <- orderLines.length': 'count of sales order lines copied from an accepted quote',
  },
  'modules/finance/src/period-lock.ts': { 'reason <- input.reason': "why a period was locked, a member's free text, in the audit log as before and not in the personal-data registry: #4109" },
  'modules/finance/src/stock.ts': { 'reason <- input.reason': "why a stock move was reversed (#2618), a member's free text, in the audit log as the period lock's and the voided number's reasons are, and not in the personal-data registry: #4109" },
  'modules/meetings/src/links.ts': { "reason <- ' '": 'the code DEAL_DELETED written out at the call' },
  'modules/meetings/src/meetings.ts': { 'reason <- input.reason': "why a recording was stopped, the command's own input, in the audit log as before; free text not in the personal-data registry: #4109" },
  'apps/kernel/src/org-purge.ts': { 'reason <- input.reason': "why an owner purged an org, the owner's free text, in the audit log as before and not in the personal-data registry: #4109" },
  'modules/social/src/digest.ts': { 'skipped <- skipped = 0': 'the count of digest mails that failed' },
  'modules/social/src/report-branding.ts': { 'name <- name = input.name ? input.name : null': "the org's own brand name on its reports (ludy_social.report_branding.display_name, internal)" },
  'modules/social/src/report-schedules.ts': { 'recipients <- recipients.length': 'the count of recipients, never their addresses' },
  // Not classified before ludy_hr.candidate.notes (#3425) made the plural name `notes` one; every fact is a count or id of private notes, never text.
  'packages/kernel/src/personal-data.ts': {
    'private <- result.privateItems === null ? null : { authors: result.privateItems.length, notes: result.privateItems.reduce((n, p) => n + p.notes, 0), todos: result.privateItems.reduce((n, p) => n + p.todos, 0) }': 'counts of private items per author',
    'notes <- result.privateItems.reduce((n, p) => n + p.notes, 0)': 'count of private notes matched',
    "notes <- items(' ')": 'list of matched note id:revision pairs',
    "event <- event = named.length > 0 ? await ctx.emit(' ', { authors: named.map((a) => ({ userId: a.authorUserId, notes: a.notes, todos: a.todos, meetings: a.meetings })) }) : null": 'the outbox notification event id holding author counts',
    'notes <- privateRows.flatMap((r) => r.note_ids)': 'ids of deleted private notes',
    'meeting_text <- result.meetingText === null ? null : { recorders: result.meetingText.length, meetings: result.meetingText.reduce((n, m) => n + m.meetings, 0), lines: result.meetingText.reduce((n, m) => n + m.lines, 0) }': 'counts of matched meeting text recorders, meetings, and lines per recorder',
    'lines <- result.meetingText.reduce((n, m) => n + m.lines, 0)': 'count of matched meeting transcript lines, never transcript or briefing text',
  },
  // Not classified before ludy_meetings.morning_brief_lines.lines (#5080) made the name `lines` one; each fact below holds an invoice, voucher, stock, payroll, or meeting line count or batch metadata, never morning briefing lines.
  'modules/crm/src/quotes.ts': {
    'lines <- computed.rows.length': 'count of quote lines saved',
    'lines <- rows.length': 'count of quote lines copied into a revision',
  },
  'modules/finance/src/einvoice-drafts.ts': { 'lines <- computed.lines.length': 'count of e-invoice draft lines' },
  'modules/finance/src/journal-voucher.ts': {
    'total <- total = journalVoucherTotal(payload.lines)': 'total journal voucher amount computed from payload lines, never classified line text',
    'lines <- payload.lines.length': 'count of journal voucher lines',
  },
  'modules/finance/src/ledger-reports.ts': { 'lines <- input.lines': 'validated integer count of exported ledger rows' },
  'modules/finance/src/marketplace-income.ts': {
    'lines <- staged.lines.length': 'count of imported marketplace settlement lines',
    'orders <- new Set(staged.lines.map((l) => l.orderNo)).size': 'distinct order count derived from marketplace settlement lines',
  },
  'modules/finance/src/opening-balance.ts': { 'lines <- lines.length': 'count of opening-balance lines posted' },
  'modules/finance/src/order-handoff.ts': { 'lines <- computed.lines.length': 'count of e-invoice draft lines created from a sales order' },
  'modules/finance/src/stock-count.ts': {
    'lines <- input.lines.length': 'count of stock-count lines recorded',
    'lines <- lines.length': 'count of stock-count lines confirmed',
  },
  'modules/hr/src/payroll-posting.ts': { 'lines <- built.lines': 'count of employee payroll lines summarized in the posting proposal' },
  'modules/hr/src/payroll-run.ts': {
    'lines <- people.length': 'count of employee payroll lines generated in the run',
    'lines <- lines.length': 'count of employee payroll lines approved in the run',
  },
  'modules/meetings/src/live-notes.ts': { 'lines <- lines = 0': 'count of live transcript lines copied in this tick' },
  'modules/meetings/src/live-run.ts': { 'lines <- pending.lines.length': 'count of pending live transcript lines queued for summary' },
  'modules/meetings/src/results.ts': {
    'lines <- lines = 0': 'count of draft transcript lines published',
    'items <- items.length': 'count of published action items, never Dy action bundle items',
  },
  'modules/meetings/src/speaker.ts': { 'lines <- renamed.length': 'count of draft transcript lines updated when naming a speaker' },
  'modules/meetings/src/translate-run.ts': { 'lines <- batch.length': 'count of transcript lines queued in this translation batch' },
  // Not classified before ludy_kernel.party.job_title (#6495) made `jobTitle` a classified column name; neither fact carries the string value, only a boolean presence flag.
  'modules/hr/src/employees.ts': { 'hasJobTitle <- input.jobTitle !== undefined': 'whether a job title was passed when creating an employee, a boolean' },
  'modules/hr/src/recruiting.ts': {
    'hasJobTitle <- jobTitle !== null': 'whether a job title was set when hiring a candidate, a boolean',
    'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR recruiting brief audit, never ludy_social.listening_item.ai_reason (#9894)',
  },
  // Not classified before ludy_crm.dy_action_bundle.items (#9313) made the name `items` one; each fact below holds counts, key ids, or internal batch item metadata, never Dy action bundle items.
  'packages/kernel/src/subject-key-reseal.ts': {
    'from_key_ids <- [...new Set(input.items.map((i) => i.fromKeyId))].sort()': 'key ids replaced during envelope key resealing, never Dy action bundle items',
    'key_ids <- [...new Set(input.items.map((i) => i.keyId))].sort()': 'new key ids written during envelope key resealing, never Dy action bundle items',
  },
  'modules/finance/src/stock-close.ts': { 'items <- built.worked.items.length': 'count of stock items closed in the period, never Dy action bundle items' },
  'modules/finance/src/stock-export.ts': { 'items <- input.items': 'count of stock items exported (validated integer), never Dy action bundle items' },
  'modules/finance/src/stock-opening.ts': { 'items <- prepared.length': 'count of opening stock items recorded, never Dy action bundle items' },
  'modules/hr/src/contract-conversion.ts': { 'items <- [...auditEntries]': 'employee ids, employment ids, contract types, and boolean flags from contract conversion, never Dy action bundle items' },
  'modules/meetings/src/redact.ts': { 'targetIds <- targetIds = [...new Set(input.items.map((i) => i.targetId))].sort()': 'redacted meeting target ids, never Dy action bundle items' },
  // Not classified before ludy_social.listening_item.ai_reason (#9894) made `aiReason` a classified column name; HR AI audit commands record a closed-set AI fallback/reason code, never listening item text.
  'modules/hr/src/addendum-assets.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR addendum audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/attendance.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR attendance anomaly audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/business-trip-expenses.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR receipt OCR audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/contract-renewal.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR contract renewal audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/executive-dashboard.ts': { 'aiReason <- parsed.aiReason': 'closed-set AI availability/fallback reason code for HR executive digest audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/recruiting-email.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR candidate email draft audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/recruiting-intake.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR CV intake audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/recruiting-offers.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR recruiting offers/JD audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/recruiting-screen.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR candidate screening audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/shifts.ts': { 'aiReason <- parsed.aiReason': 'closed-set AI availability/fallback reason code for HR shift coverage audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/staff-expenses.ts': { 'aiReason <- input.aiReason': 'closed-set AI availability/fallback reason code for HR staff expense receipt OCR audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/stage8c-compensation.ts': { 'aiReason <- parsed.aiReason': 'closed-set AI availability/fallback reason code for HR raise impact audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/hr/src/team-directory.ts': { 'aiReason <- parsed.aiReason': 'closed-set AI availability/fallback reason code for HR absence coverage audit, never ludy_social.listening_item.ai_reason (#9894)' },
  'modules/ads/src/optimization.ts': {
    'campaignsEvaluated <- reconciled.summary.campaignsEvaluated': 'count of campaigns evaluated in the ads optimization snapshot (numeric metric, never classified summary text) (#13467)',
    'proposalCount <- reconciled.summary.proposalCount': 'count of ads optimization proposals in the snapshot (numeric metric, never classified summary text) (#13467)',
    'projectedSevenDaySavings <- reconciled.summary.projectedSevenDaySavings': 'projected 7-day savings decimal string computed from campaign spend metrics, never classified summary text (#13467)',
  },
};

// An expression with every auditValue(...) call cut out (blanked, so offsets keep).
function withoutAuditValue(expr: string): string {
  let out = expr;
  for (let at = out.search(/\bauditValue\s*\(/); at !== -1; at = out.search(/\bauditValue\s*\(/)) {
    const open = out.indexOf('(', at);
    const call = balanced(out, open);
    out = `${out.slice(0, at)}${' '.repeat(open - at + call.length)}${out.slice(open + call.length)}`;
  }
  return out;
}

interface Finding {
  file: string;
  line: number;
  fact: string;
  problem: string;
}

// A function of the file with a block body: its name (none for an arrow passed as an argument) and parameters.
interface Fn {
  name: string;
  params: string[];
  start: number;
  end: number;
}

// A function that passes one of its parameters on to ctx.audit: as the facts (`...facts`, `ctx.audit(facts)`), or as a
// fact's value (`{ outcome }`).
interface Wrapper {
  fn: Fn;
  param: number;
  whole: boolean;
}

function scan(file: string, text: string, classified: Set<string>): Finding[] {
  // Fast pre-filter: every rule in scan() targets either `audit` or `ctx` (including `ctx[...]` even across comments).
  if (!text.includes('audit') && !text.includes('ctx')) return [];
  const code = blank(text);
  if (!code.includes('audit') && !/\bctx\s*\[/.test(code)) return [];
  const allowed = ALLOWED[file] ?? {};
  const findings: Finding[] = [];
  const isClassified = (name: string) => classified.has(name) || classified.has(snake(name));
  const lineOf = (at: number) => code.slice(0, at).split('\n').length;
  const reporter = (at: number, fact: string) => (problem: string) => {
    findings.push({ file, line: lineOf(at), fact, problem });
  };
  // The string literal at offset `at` (`code` blanks its text, so it is read from `text`).
  const literalAt = (at: number) => /^\s*(['"])([^'"\n]*)\1/.exec(text.slice(at))?.[2];

  // Collect raw audit call/property sites before building bracket tables, function lists, or declaration indexes.
  const ctxAuditMatches = [...code.matchAll(/\bctx\s*(?:\?\.|\.)\s*audit\s*\(/g)];
  const auditPropMatches = [...code.matchAll(/[{,]\s*audit\s*:\s*/g)];
  const otherAuditMatches = [...code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*audit\s*\(/g)];
  const bareCtxAuditMatches = [...code.matchAll(/\bctx\s*(?:(?:\?\.|\.)\s*audit\b(?!\s*\()|\[)/g)];
  const bareAuditMatches = [...code.matchAll(/(?<![\w$.])audit\s*\(/g)];
  if (
    ctxAuditMatches.length === 0 &&
    auditPropMatches.length === 0 &&
    otherAuditMatches.length === 0 &&
    bareCtxAuditMatches.length === 0 &&
    bareAuditMatches.length === 0
  ) {
    return [];
  }

  // Precompute bracket matches and enclosing brace once in O(N) to avoid repeated scans on large files.
  const matchClose = new Int32Array(code.length);
  matchClose.fill(-1);
  const enclosingBrace = new Int32Array(code.length);
  enclosingBrace.fill(-1);
  const stackPos: number[] = [];
  const stackEnd: string[] = [];
  const braceStack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    enclosingBrace[i] = braceStack.length > 0 ? braceStack[braceStack.length - 1]! : -1;
    const c = code[i];
    if (c === '(') {
      stackPos.push(i);
      stackEnd.push(')');
    } else if (c === '[') {
      stackPos.push(i);
      stackEnd.push(']');
    } else if (c === '{') {
      stackPos.push(i);
      stackEnd.push('}');
      braceStack.push(i);
    } else {
      if (c === '}' && braceStack.length > 0) braceStack.pop();
      if (c === stackEnd[stackEnd.length - 1]) {
        stackEnd.pop();
        matchClose[stackPos.pop()!] = i;
      }
    }
  }
  const closeAt = (open: number) => {
    const c = matchClose[open];
    return c === undefined || c === -1 ? code.length : c + 1;
  };
  const balancedCode = (open: number) => code.slice(open, closeAt(open));

  const isPrecededByFunction = (idx: number) => {
    let p = idx - 1;
    if (p < 0 || !/\s/.test(code[p]!)) return false;
    while (p >= 0 && /\s/.test(code[p]!)) p--;
    return p >= 7 && code.slice(p - 7, p + 1) === 'function' && (p - 7 === 0 || !/[\w$]/.test(code[p - 8]!));
  };

  // The functions of this file: `function name(...) {`, and arrows with a block body (`const name = (...) => {`).
  // Built lazily and parsed backward from each arrow without slicing the file prefix.
  const params = (list: string) => splitTop(list.slice(1, -1)).map((p) => p.trim().replace(/^\.\.\./, '').split(/[:=?]/)[0]?.trim() ?? '');
  let functionsCache: Fn[] | undefined;
  let fnByNameCache: Map<string, Fn> | undefined;
  const getFunctions = (): Fn[] => {
    if (functionsCache) return functionsCache;
    const functions: Fn[] = [];
    const braceRe = /\s*(?::[^{]*)?\{/y;
    for (const m of code.matchAll(/\bfunction\b\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^>]*>)?\s*\(/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const listEnd = closeAt(open);
      braceRe.lastIndex = listEnd;
      const brace = braceRe.exec(code);
      if (!brace) continue;
      const start = listEnd + brace[0].length - 1;
      functions.push({ name: m[1] ?? '', params: params(code.slice(open, listEnd)), start, end: closeAt(start) });
    }
    for (const m of code.matchAll(/=>\s*\{/g)) {
      const mIdx = m.index ?? 0;
      const start = mIdx + m[0].length - 1;
      let p = mIdx - 1;
      while (p >= 0 && /\s/.test(code[p]!)) p--;
      let close = -1;
      if (p >= 0 && code[p] === ')') {
        close = p;
      } else {
        let q = p;
        let colon = -1;
        while (q >= 0) {
          const ch = code[q]!;
          if (ch === '(' || ch === ')' || ch === '=' || ch === ';') break;
          if (ch === ':') colon = q;
          q--;
        }
        if (colon !== -1) {
          let r = colon - 1;
          while (r >= 0 && /\s/.test(code[r]!)) r--;
          if (r >= 0 && code[r] === ')') close = r;
        }
      }
      let head: number;
      let list: string[];
      if (close !== -1) {
        let depth = 0;
        head = close;
        for (; head >= 0; head--) {
          if (code[head] === ')') depth++;
          else if (code[head] === '(' && --depth === 0) break;
        }
        list = params(code.slice(head, close + 1));
      } else {
        const endId = p + 1;
        let startId = endId;
        while (startId > 0 && /[\w$]/.test(code[startId - 1]!)) startId--;
        while (startId < endId && !/[A-Za-z_$]/.test(code[startId]!)) startId++;
        if (startId === endId) continue;
        head = startId;
        list = [code.slice(startId, endId)];
      }
      const prevEq = head > 0 ? code.lastIndexOf('=', head - 1) : -1;
      let name = '';
      if (prevEq !== -1 && /^\s*(?:async\s*)?$/.test(code.slice(prevEq + 1, head))) {
        const eqBefore = prevEq > 0 ? code.lastIndexOf('=', prevEq - 1) : -1;
        const beforeEq = code.slice(eqBefore === -1 ? 0 : eqBefore + 1, prevEq);
        name = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?$/.exec(beforeEq)?.[1] ?? '';
      }
      functions.push({ name, params: list, start, end: closeAt(start) });
    }
    functionsCache = functions;
    return functions;
  };
  const findFunctionByName = (name: string): Fn | undefined => {
    if (!fnByNameCache) {
      fnByNameCache = new Map();
      for (const fn of getFunctions()) {
        if (fn.name && !fnByNameCache.has(fn.name)) fnByNameCache.set(fn.name, fn);
      }
    }
    return fnByNameCache.get(name);
  };
  const enclosingAll = (at: number) => getFunctions().filter((f) => f.start <= at && at < f.end).sort((a, b) => b.start - a.start);
  // A declaration at `decl` is in scope at `at` when the innermost block around it (a function body, an if, a loop)
  // also holds `at`.
  const inScope = (decl: number, at: number) => {
    const brace = enclosingBrace[decl]!;
    return brace === -1 || at < closeAt(brace);
  };
  // Declarations already traced for the facts being read, so a name met again (or a chain of names) is read once per call.
  const traced = new Set<string>();
  // Functions whose returns a spread of their call reads as facts.
  const spreadRead = new Set<Fn>();
  // Where the facts being read are written (the ctx.audit call, or a wrapper's call).
  let useAt = 0;
  // Pre-indexed declarations of this file, built lazily on first lookup.
  interface DeclEntry {
    index: number;
    from: number;
    hasEq: boolean;
  }
  let declIndex: Map<string, DeclEntry[]> | undefined;
  const getDeclIndex = () => {
    if (declIndex) return declIndex;
    declIndex = new Map();
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?(?:=(?![=>])\s*|(?=;))/g)) {
      const idx = m.index ?? 0;
      const ident = m[1] as string;
      let list = declIndex.get(ident);
      if (!list) {
        list = [];
        declIndex.set(ident, list);
      }
      list.push({ index: idx, from: idx + m[0].length, hasEq: m[0].includes('=') });
    }
    return declIndex;
  };
  let destructuredDecls: Array<{ index: number; open: number }> | undefined;
  const getDestructuredDecls = () => {
    if (destructuredDecls) return destructuredDecls;
    destructuredDecls = [];
    for (const d of code.matchAll(/\b(?:const|let|var)\s*\{/g)) {
      const idx = d.index ?? 0;
      destructuredDecls.push({ index: idx, open: idx + d[0].length - 1 });
    }
    return destructuredDecls;
  };
  // The declaration of `name` in scope at `at`: where its initializer starts, and the initializer.
  // A declaration with no initializer (`let facts;`) holds nothing until it is assigned.
  const declaration = (name: string, at: number) => {
    const list = getDeclIndex().get(name);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i]!;
      if (d.from > at) continue;
      if (!inScope(d.index, at)) continue;
      return { index: d.index, from: d.from, init: d.hasEq ? valueAt(code, d.from).trim() : '' };
    }
    return undefined;
  };
  const isRow = (name: string, at: number) => {
    const decl = declaration(name, at);
    return decl !== undefined && QUERY.test(decl.init);
  };

  // One fact: its key, then its value. A listed `<key> <- <value>` passes.
  // A listed name with a declaration is listed with its initializer (`name <- name = input.name ?? account.name`), and
  // what is written to it later is still read (#1821).
  const checkFact = (key: string, value: string, at: number, depth = 0) => {
    const trimmed = value.trim();
    const flag = reporter(at, key);
    if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
      const decl = enclosingAll(at).some((f) => f.params.includes(trimmed)) ? undefined : declaration(trimmed, at);
      if (decl && Object.hasOwn(allowed, `${key} <- ${trimmed} = ${collapse(decl.init)}`)) {
        checkName(trimmed, at, flag, depth + 1, true, true);
        return;
      }
      if (!decl && Object.hasOwn(allowed, `${key} <- ${trimmed}`)) return;
    } else if (Object.hasOwn(allowed, `${key} <- ${collapse(trimmed)}`)) return;
    if (isClassified(key) && !/^auditValue\s*\(/.test(trimmed)) {
      flag('the key names a classified column and its value is not auditValue(...)');
      return;
    }
    // An object written out has each of its keys read as a fact of its own.
    if (trimmed.startsWith('{') && balanced(trimmed, 0) === trimmed) {
      for (const p of unreadProperties(trimmed)) flag(`the scan cannot read the property ${collapse(p)}; write it as key: value`);
      return;
    }
    checkValue(trimmed, at, flag, depth);
  };

  // A value: what it reads, the variables it names, the auditValue calls in it, and what a name of the file holds.
  const checkValue = (value: string, at: number, flag: (problem: string) => void, depth: number) => {
    const start = code.indexOf(value, Math.max(0, at - 1));
    const bare = withoutAuditValue(value);
    // A read's length or size is a count, not the value (`party.name.length`).
    for (const read of bare.matchAll(/\.\s*([A-Za-z_$][\w$]*)\b(?!\s*\()(?!\s*(?:\?\.|\.)\s*(?:length|size)\b)/g)) {
      if (isClassified(read[1] as string)) flag(`the value reads the classified column ${read[1]} outside auditValue(...)`);
    }
    // A read of a query's result by the alias a classified column was selected as (`select('tax_code as code')`).
    for (const read of bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*!?\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\b(?!\s*\()(?!\s*(?:\?\.|\.)\s*(?:length|size)\b)/g)) {
      const decl = declaration(read[1] as string, at);
      if (!decl || !QUERY.test(decl.init)) continue;
      for (const [column, alias] of selected(decl.init, decl.from)) {
        if (alias === read[2] && alias !== column && isClassified(column)) flag(`the value reads the classified column ${column} as ${alias} outside auditValue(...)`);
      }
    }
    // A read by the column's name: `row['tax_code']`.
    // An array written out (`['title']`) is no read.
    for (const read of bare.matchAll(/[\w$)\]]\s*\[\s*['"]/g)) {
      const column = start === -1 ? undefined : literalAt(start + (read.index ?? 0) + read[0].indexOf('[') + 1);
      if (column && isClassified(column)) flag(`the value reads the classified column ${column} by name outside auditValue(...)`);
    }
    // A read of a row from the database by a computed key (`before[key]`): it may be any column.
    for (const read of bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*!?\s*\[\s*(?![\d'"\]\s])/g)) {
      if (isRow(read[1] as string, at)) flag(`the value reads a field of the row ${read[1]} by a computed key outside auditValue(...)`);
    }
    // A variable named like a classified column (`{ code: taxCode }`); object keys and member reads aside.
    for (const name of variables(bare)) {
      if (isClassified(name)) flag(`the value is ${name}, named like a classified column, outside auditValue(...)`);
    }
    // auditValue(T, '<column>', <value>) reading another classified column than the one it names.
    for (const call of value.matchAll(/\bauditValue\s*\(/g)) {
      const open = (call.index ?? 0) + call[0].length - 1;
      const args = splitTop(balanced(value, open).slice(1, -1));
      const column = start === -1 ? undefined : literalAt(start + open + 1 + (args[0]?.length ?? 0) + 1);
      if (!column || args.length < 3) continue;
      for (const read of (args[2] as string).matchAll(/\.\s*([A-Za-z_$][\w$]*)\b(?!\s*\()/g)) {
        const other = read[1] as string;
        if (isClassified(other) && snake(other) !== column) flag(`auditValue names ${column} but reads ${other}`);
      }
    }
    // Each variable in the part of the value it holds (a choice's branches, a copy, not a comparison) is traced.
    const held = heldPart(value);
    if (depth < 4 && held !== null) {
      const whole = unwrap(value);
      for (const name of variables(withoutAuditValue(held))) if (!isClassified(name)) checkName(name, at, flag, depth + 1, name === whole);
      // A copy of a variable (`raw.trim()`, `list.slice()`) holds what the variable holds; a projection (`.map(...)`)
      // holds what its callback returns, read above.
      for (const copy of withoutAuditValue(held).matchAll(COPY_OF)) checkName(copy[1] as string, at, flag, depth + 1, false);
      // A projection that returns its element whole (`rows.map((r) => r)`, `.map((r) => ({ ...r }))`) is a copy too.
      for (const m of withoutAuditValue(held).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*(?:map|flatMap)\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*(?::[^)=]*)?\)?\s*=>/g)) {
        const body = unwrap(valueAt(held, (m.index ?? 0) + m[0].length));
        const element = escape(m[2] as string);
        if (body === m[2] || new RegExp(`\\.\\.\\.\\s*${element}\\b(?!\\s*(?:[.[]|\\?\\.))`).test(body)) checkName(m[1] as string, at, flag, depth + 1, false);
      }
    }
  };

  // A fact that is a variable of this file. A query's result is checked by the columns it selects (a whole row is
  // refused); an empty object, array, Map or Set by every write to it; an object written out key by key; any other by
  // the part of its initializer it holds, and a call's result by its arguments unless it masks or takes ctx (#1821).
  // Every later assignment (`facts = { ...facts, email }`) and Object.assign(name, ...) up to the call is read the
  // same way. A parameter that is the whole value is checked at the calls of its function when that function is a
  // wrapper, and is a finding otherwise (a command's `input` handed over whole). A destructured name is a finding when
  // it renames a classified property, and is otherwise checked by its name only. With `listed`, the fact is an
  // allowlist entry naming this declaration (`name <- name = <initializer>`): its initializer is taken as listed, and
  // only what is written to the name after it is read. Returns whether the name was traced.
  const checkName = (name: string, at: number, flag: (problem: string) => void, depth: number, whole = true, listed = false): boolean => {
    const owner = enclosingAll(at).find((f) => f.params.includes(name));
    if (owner) {
      // A function whose returns a spread reads has its parameters bound to the call's arguments, read at the call.
      if (whole && !spreadRead.has(owner) && !wrappers.some((w) => w.fn === owner && owner.params[w.param] === name)) {
        flag(`the value is the parameter ${name}, which the scan cannot trace; write the facts out`);
      }
      return true;
    }
    const decl = declaration(name, at);
    if (!decl) {
      for (const d of getDestructuredDecls()) {
        if (d.open >= at) break;
        if (!inScope(d.index, at)) continue;
        const pattern = balancedCode(d.open);
        const renamed = new RegExp(`([A-Za-z_$][\\w$]*)\\s*:\\s*${escape(name)}\\b(?!\\s*[:{])`).exec(pattern)?.[1];
        if (renamed && isClassified(renamed)) {
          flag(`${name} is the classified column ${renamed}, renamed by destructuring`);
          return true;
        }
      }
      return false;
    }
    const { from, init } = decl;
    // A container is read up to the fact's own call (`useAt`), even when reached through another declaration.
    const end = Math.max(at, useAt);
    const key = `${decl.index}:${end}`;
    if (traced.has(key)) return true;
    traced.add(key);
    const scope = code.slice(from, end);
    // A write to another variable of the same name (declared, or a parameter, in a nested function or block) is not a
    // write to this one.
    const ours = (offset: number) =>
      declaration(name, from + offset)?.index === decl.index &&
      !enclosingAll(from + offset).some((f) => f.params.includes(name) && !(f.start <= decl.index && decl.index < f.end));
    // Plain and compound assignments (`name = ...`, `name += ...`, `name ??= ...`).
    const assigned = [
      ...scope.matchAll(new RegExp(`(?<![\\w$.])(?<!\\b(?:const|let|var)\\s+)${escape(name)}\\s*(?:\\*\\*|\\?\\?|\\|\\||&&|[-+*/%&|^])?=(?![=>])\\s*`, 'g')),
    ].filter((w) => ours(w.index ?? 0));
    // A write the scan cannot follow (a destructuring assignment, `({ raw: facts } = input)`, or a for...of) is a finding,
    // and the rest of what the name holds is still read; a let with no value that is never assigned is untraced.
    if (unfollowedWrite(name, scope, from, ours)) {
      flag(`${name} is written by a destructuring assignment or a for...of the scan cannot follow; assign it plainly`);
    } else if (init === '' && assigned.length === 0) return false;
    const isBuilt = (value: string) => BUILT.test(value) || /^new\s+(?:Map|Set)\s*</.test(value);
    // The initializer is read whatever is assigned later (`let facts = { code }; if (redact) facts = {};`).
    if (!isBuilt(init) && !listed) checkHeld(name, init, from, flag, depth);
    // Writes to its properties add to what the name holds, here or in a function of this file it is handed to
    // (`fill(facts)`, whose parameter is the same object).
    readWrites(name, from, end, ours, flag, depth);
    for (const call of scope.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
      const fn = findFunctionByName(call[1] as string);
      const callAbs = from + (call.index ?? 0);
      // A call, not the function's own definition (`function fill(facts) {`).
      if (!fn || !ours(call.index ?? 0) || isPrecededByFunction(callAbs)) continue;
      const open = callAbs + call[0].length - 1;
      splitTop(balancedCode(open).slice(1, -1)).forEach((arg, i) => {
        const param = fn.params[i];
        if (arg.trim() !== name || param === undefined || !/^[A-Za-z_$][\w$]*$/.test(param)) return;
        // Only the helper's own parameter: not a same-named parameter or variable of a function or block inside it.
        const own = (offset: number) => {
          const pos = fn.start + offset;
          const inner = declaration(param, pos);
          return enclosingAll(pos).find((f) => f.params.includes(param)) === fn && (!inner || inner.index < fn.start);
        };
        readWrites(param, fn.start, fn.end, own, flag, depth);
      });
    }
    // A later assignment replaces what the name holds; Object.assign(name, ...) adds to it.
    for (const w of assigned) {
      const rhsFrom = from + (w.index ?? 0) + w[0].length;
      checkHeld(name, valueAt(code, rhsFrom).trim(), rhsFrom, flag, depth);
    }
    for (const w of scope.matchAll(new RegExp(`\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${escape(name)}\\b\\s*,`, 'g'))) {
      if (!ours(w.index ?? 0)) continue;
      const open = from + (w.index ?? 0) + w[0].indexOf('(');
      for (const arg of splitTop(balanced(code, open).slice(1, -1)).slice(1)) {
        if (objectish(arg.trim())) checkObject(arg.trim(), code.indexOf(arg.trim(), open), depth);
        else checkValue(arg.trim(), open, flag, depth);
      }
    }
    return true;
  };

  // The writes to `name`'s properties between `start` and `stop` (`name.email = ...`, `name[k] = ...`, push, set, add):
  // each key that names a classified column needs auditValue, and each value is read.
  const readWrites = (name: string, start: number, stop: number, own: (offset: number) => boolean, flag: (problem: string) => void, depth: number) => {
    const scope = code.slice(start, stop);
    for (const w of scope.matchAll(new RegExp(`(?<![\\w$.])${escape(name)}\\s*(\\[[^\\]]*\\]|\\.\\s*[A-Za-z_$][\\w$]*)\\s*=(?![=>])\\s*`, 'g'))) {
      if (!own(w.index ?? 0)) continue;
      const target = w[1] as string;
      const key = target.startsWith('[') ? literalAt(start + (w.index ?? 0) + w[0].indexOf('[') + 1) : target.replace(/^\.\s*/, '');
      const rhs = valueAt(code, start + (w.index ?? 0) + w[0].length).trim();
      if (key && isClassified(key) && !/^auditValue\s*\(/.test(rhs)) flag(`${name}.${key} is a classified column and its value is not auditValue(...)`);
      // A computed key is stored too: `previous[party.email] = true` carries the address.
      if (target.startsWith('[') && key === undefined) checkValue(target.slice(1, -1).trim(), start + (w.index ?? 0) + w[0].indexOf('[') + 1, flag, depth);
      if (objectish(rhs)) checkObject(rhs, start + (w.index ?? 0) + w[0].length, depth);
      else checkValue(rhs, start + (w.index ?? 0) + w[0].length, flag, depth);
    }
    for (const w of scope.matchAll(new RegExp(`(?<![\\w$.])${escape(name)}\\s*\\.\\s*(push|set|add|unshift)\\s*\\(`, 'g'))) {
      if (!own(w.index ?? 0)) continue;
      const open = start + (w.index ?? 0) + w[0].length - 1;
      const args = splitTop(balanced(code, open).slice(1, -1));
      // A Map's key names the entry, like a bracket write: a classified column's name needs its value through auditValue.
      if (w[1] === 'set') {
        const key = literalAt(code.indexOf(args[0] ?? '', open));
        const rhs = args[1]?.trim() ?? '';
        if (key && isClassified(key) && !/^auditValue\s*\(/.test(rhs)) flag(`${name}.${key} is a classified column and its value is not auditValue(...)`);
        args.shift();
      }
      for (const arg of args) {
        if (objectish(arg.trim())) checkObject(arg.trim(), code.indexOf(arg.trim(), open), depth);
        else checkValue(arg.trim(), open, flag, depth);
      }
    }
  };

  // Whether `name` is written in `scope` (starting at `from`) by a for...of or a destructuring assignment
  // (`[facts] = rows`, `({ raw: facts } = input)`): a pattern around it, not declared, followed by `=`.
  const unfollowedWrite = (name: string, scope: string, from: number, own: (offset: number) => boolean) => {
    for (const m of scope.matchAll(new RegExp(`\\bfor\\s*\\(\\s*${escape(name)}\\s+(?:of|in)\\b`, 'g'))) {
      if (own(m.index ?? 0)) return true;
    }
    for (const m of scope.matchAll(new RegExp(`[{[,:]\\s*${escape(name)}\\s*(?=[,}\\]=])`, 'g'))) {
      if (!own(m.index ?? 0)) continue;
      let pos = from + (m.index ?? 0) + m[0].length;
      for (let level = 0; level < 3; level++) {
        let depth = 0;
        let opener = -1;
        for (let i = pos - 1; i >= 0; i--) {
          const c = code[i] as string;
          if (')]}'.includes(c)) depth++;
          else if ('([{'.includes(c) && depth-- === 0) {
            opener = i;
            break;
          }
        }
        // A bracket after a name is a member access (`previous[field] = ...`), not a pattern.
        if (opener === -1 || code[opener] === '(' || (code[opener] === '[' && /[\w$)\]]\s*$/.test(code.slice(0, opener)))) break;
        const after = code.slice(opener + balanced(code, opener).length);
        if (/^\s*=(?![=>])/.test(after)) {
          if (!/\b(?:const|let|var)\s*$/.test(code.slice(0, opener))) return true;
          break;
        }
        if (!/^\s*[,}\]]/.test(after)) break;
        pos = opener;
      }
    }
    return false;
  };

  // What an initializer or an assignment's right side gives a name: a query's columns, an object's facts, an array's
  // elements, the part of a value it holds, or the arguments of a call that computes from them.
  const checkHeld = (name: string, init: string, from: number, flag: (problem: string) => void, depth: number) => {
    if (QUERY.test(init)) {
      if (/\b(?:selectAll|returningAll)\s*\(/.test(init) || /^(?:await\s+)?sql\b/.test(init)) {
        flag(`${name} is a whole row from the database; pass the columns it needs, classified ones through auditValue(...)`);
        return;
      }
      for (const [column] of selected(init, from)) {
        if (isClassified(column)) flag(`${name} holds the classified column ${column} from the database`);
      }
      return;
    }
    if (objectish(init)) {
      checkObject(init, from, depth);
      return;
    }
    // An array written out holds its elements: each, or each spread (`...(a !== b ? ['title'] : [])`), by what it holds.
    if (init.startsWith('[') && balanced(init, 0) === init) {
      for (const element of splitTop(init.slice(1, -1))) {
        const item = unwrap(element.trim().replace(/^\.\.\.\s*/, ''));
        const held = item === '' ? null : heldPart(item);
        if (held !== null) checkValue(held.trim(), from + init.indexOf(held.trim()), flag, depth);
      }
      return;
    }
    const held = heldPart(init);
    if (held !== null) {
      checkValue(held.trim(), from + init.indexOf(held.trim()), flag, depth);
      return;
    }
    // A call computes a new value, but one made from a classified value may still be it (`formatTaxCode(tax_code)`):
    // its arguments are read unless the call masks them or takes ctx (a command or query helper returning an id).
    const call = /^([A-Za-z_$][\w$.]*)\s*(?:<[^>]*>)?\s*\(/.exec(unwrap(init.replace(/^await\s+/, '')));
    if (!call || MASKS.test(call[1] as string)) return;
    const expr = unwrap(init.replace(/^await\s+/, ''));
    const list = balanced(expr, call[0].length - 1);
    if (list.length + call[0].length - 1 !== expr.length) return;
    const args = splitTop(list.slice(1, -1)).map((a) => a.trim());
    if (args.includes('ctx')) return;
    // Only an argument that reads a classified column itself counts: a row or a payload handed over is the callee's.
    for (const arg of args) {
      for (const read of withoutAuditValue(arg).matchAll(/\.\s*([A-Za-z_$][\w$]*)\b(?!\s*\()(?!\s*(?:\?\.|\.)\s*(?:length|size)\b)/g)) {
        if (isClassified(read[1] as string)) flag(`${name} is computed by ${call[1]}(...) from the classified column ${read[1]}; mask it with auditValue(...)`);
      }
    }
  };

  // The columns a query selects or returns, each with the name it is read by (`p.tax_code as code` is read as `code`).
  const selected = (init: string, from: number): Array<[column: string, alias: string]> => {
    const out: Array<[string, string]> = [];
    for (const pick of init.matchAll(/\.\s*(?:select|returning)\s*\(/g)) {
      const open = (pick.index ?? 0) + pick[0].length - 1;
      const list = balanced(init, open);
      for (const q of list.matchAll(/['"]/g)) {
        if ((q.index ?? 0) > 0 && /['"]/.test(list[(q.index ?? 0) - 1] as string)) continue;
        const lit = literalAt(from + open + (q.index ?? 0));
        if (!lit) continue;
        const [source, alias] = lit.split(/\s+as\s+/i);
        const column = source?.trim().split('.').at(-1) ?? '';
        out.push([column, (alias ?? column).trim()]);
      }
    }
    return out;
  };

  // Every key and value of a fact object's text, nested objects included, and its spreads.
  const checkObject = (obj: string, start: number, depth = 0) => {
    const whole = unwrap(obj);
    if (whole.startsWith('{') && balanced(whole, 0) === whole) {
      for (const p of unreadProperties(whole)) reporter(start, p)('the scan cannot read this property; write it as key: value');
    }
    // Shorthand properties: `{ taxCode }` carries the variable's value under a column's name.
    for (const m of obj.matchAll(/[{,]\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/g)) checkFact(m[1] as string, m[1] as string, start + (m.index ?? 0), depth);
    // Named, numeric and quoted keys; a quoted key's text is blanked in `code`, so it is read from `text`.
    for (const m of obj.matchAll(/[{,]\s*([A-Za-z_$][\w$]*|\d+(?:\.\d+)?|'[^']*'|"[^"]*")\s*:/g)) {
      const raw = m[1] as string;
      const key = /^['"]/.test(raw) ? (literalAt(start + (m.index ?? 0) + m[0].indexOf(raw)) ?? '') : raw;
      checkFact(key, valueAt(obj, (m.index ?? 0) + m[0].length), start + (m.index ?? 0) + m[0].length, depth);
    }
    // A getter or a method (toJSON) runs when the facts are serialized, so what it returns cannot be read here.
    for (const m of obj.matchAll(/[{,]\s*(?:async\s+)?(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*|\[[^\]]*\])\s*\([^()]*\)\s*(?::[^{};]*)?\{/g)) {
      reporter(start + (m.index ?? 0), m[1] as string)('a getter or method computes the fact when it is written; write the value out');
    }
    // A computed key (`{ [field]: value }`): its value is read like any other.
    for (const m of obj.matchAll(/[{,]\s*\[/g)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const after = open + balanced(obj, open).length;
      const colon = /^\s*:/.exec(obj.slice(after));
      if (!colon) continue;
      // The key is stored too: `{ [party.email]: true }` carries the address.
      const key = obj.slice(open + 1, after - 1).trim();
      checkValue(key, start + open + 1, reporter(start + open, `[${key}]`), depth);
      checkFact(`[${key}]`, valueAt(obj, after + colon[0].length), start + after + colon[0].length, depth);
    }
    for (const m of obj.matchAll(/[{,]\s*\.\.\.\s*/g)) {
      const at = start + (m.index ?? 0) + m[0].length;
      const spread = unwrap(valueAt(obj, (m.index ?? 0) + m[0].length));
      // An object written out in place (`...(x ? { a } : {})`) is read with the rest of the fact.
      if (objectish(spread)) continue;
      const call = /^([A-Za-z_$][\w$]*)\s*\(/.exec(spread);
      if (call) checkSpreadCall(call[1] as string, spread, at, depth);
      else if (/\)\s*$/.test(spread)) reporter(at, `...${spread}`)('the facts spread the result of a call the scan cannot read; write them out');
      else checkFact(`...${spread}`, spread, at, depth);
    }
  };

  // A spread of a call to a function of this file: what it returns is read as facts, and its arguments as values.
  const checkSpreadCall = (name: string, spread: string, at: number, depth: number) => {
    const flag = reporter(at, `...${name}(...)`);
    const open = spread.indexOf('(');
    const bodies: Array<{ text: string; at: number }> = [];
    let fnParams: string[] = [];
    const fn = findFunctionByName(name);
    if (fn) {
      spreadRead.add(fn);
      fnParams = fn.params;
      for (const r of code.slice(fn.start, fn.end).matchAll(/\breturn\s+/g)) {
        const from = fn.start + (r.index ?? 0) + r[0].length;
        bodies.push({ text: valueAt(code, from).trim(), at: from });
      }
    } else {
      const decl = new RegExp(`\\bconst\\s+${escape(name)}\\s*(?::[^=]*)?=\\s*(?:async\\s*)?`).exec(code);
      const arrow = decl ? code.indexOf('=>', decl.index) : -1;
      if (decl && arrow !== -1) {
        const head = decl.index + decl[0].length;
        if (code[head] === '(') fnParams = params(balanced(code, head));
        const from = arrow + 2 + (/^\s*/.exec(code.slice(arrow + 2))?.[0].length ?? 0);
        bodies.push({ text: valueAt(code, from).trim(), at: from });
      }
    }
    if (bodies.length === 0 || depth >= 4) {
      flag(`the facts spread ${name}(...), whose result the scan cannot read; write them out`);
      return;
    }
    // An argument is read as a value only when its parameter reaches a return whole, outside auditValue: a parameter
    // masked there, or read for a column (`p.id`, read in the body), does not carry the argument.
    const returned = new Set(bodies.flatMap((b) => variables(withoutAuditValue(b.text))));
    splitTop(balanced(spread, open).slice(1, -1)).forEach((arg, i) => {
      const param = fnParams[i];
      if (param === undefined || !/^[A-Za-z_$][\w$]*$/.test(param) || returned.has(param)) checkValue(arg.trim(), at, flag, depth);
    });
    for (const body of bodies) {
      if (objectish(body.text)) checkObject(body.text, body.at, depth + 1);
      else checkFact(`...${name}(...)`, body.text, body.at, depth + 1);
    }
  };

  // The audit facts of this file: ctx.audit(...)'s argument (ctx?.audit too), every `audit: { ... }`, every `audit:` that
  // names a variable (`{ audit: facts }`, a DomainError's or an options object's), and any other `audit:` value inside a
  // DomainError's arguments (#1821). An `audit:` holding a type, a route or a function (the runtime's own) is none.
  const sites: Array<{ at: number; arg: string }> = [];
  for (const m of ctxAuditMatches) {
    const open = (m.index ?? 0) + m[0].length - 1;
    sites.push({ at: open, arg: balancedCode(open) });
  }
  const errorArgs = [...code.matchAll(/\bnew\s+DomainError\s*\(/g)].map((e) => {
    const open = (e.index ?? 0) + e[0].length - 1;
    return { start: open, end: closeAt(open) };
  });
  // The object around a property is a type when a type alias, an interface, a generic or an annotation opens it.
  // The innermost bracket open at `pos` (`pos` itself when it opens one).
  const openerOf = (pos: number) => {
    let depth = 0;
    for (let i = pos; i >= 0; i--) {
      const c = code[i] as string;
      if (')]}'.includes(c)) depth++;
      else if ('([{'.includes(c) && depth-- === 0) return i;
    }
    return -1;
  };
  const inType = (at: number) => {
    const opener = openerOf(at);
    if (opener === -1 || code[opener] !== '{') return false;
    const before = code.slice(Math.max(0, opener - 300), opener);
    // A union or intersection (`| {`, `& {`), not a logical operator (`&& {`, `|| {`).
    if (/(?:\btype\s+[\w$]+(?:<[^>]*>)?\s*=|\binterface\s+[\w$]+(?:<[^>]*>)?(?:\s+extends\s+[^{]+)?|<|(?<![&|])[|&]|\b(?:const|let|var)\s+[\w$]+\s*:)\s*$/.test(before)) return true;
    // A parameter's annotation: `name:` (or `name?:`) inside a parameter list, not a property inside an object.
    return /[(,]\s*[\w$]+\??\s*:\s*$/.test(before) && code[openerOf(opener - 1)] === '(';
  };
  for (const m of auditPropMatches) {
    const at = (m.index ?? 0) + m[0].length;
    if (inType(m.index ?? 0)) continue;
    const value = valueAt(code, at).trim();
    const inError = errorArgs.some((e) => e.start < at && at < e.end);
    if (code[at] === '{') sites.push({ at, arg: `(${balancedCode(at)})` });
    else if (/^[A-Za-z_$][\w$]*$/.test(value) && !/^(?:boolean|string|number|bigint|unknown|any|never|object)$/.test(value)) sites.push({ at, arg: `(${value})` });
    else if (inError) sites.push({ at, arg: `(${value})` });
  }
  // The audit log is written through a call of ctx.audit only. Another receiver (`c.audit(...)`), ctx.audit reached
  // without a call (`ctx['audit']`, `ctx.audit.call(...)`, `const w = ctx.audit`) or a bare `audit(...)` that is no
  // function of this file (a destructured `audit`) writes facts this scan never reads (#1821).
  for (const m of otherAuditMatches) {
    if (m[1] !== 'ctx') reporter(m.index ?? 0, `${m[1]}.audit(...)`)('audit facts are written through ctx.audit(...), which the scan reads; call that');
  }
  for (const m of bareCtxAuditMatches) {
    // A bracket read of another member (`ctx['trx']`) is no audit; one of audit or of a computed key may be.
    const key = m[0].endsWith('[') ? literalAt((m.index ?? 0) + m[0].length) : undefined;
    if (key !== undefined && key !== 'audit') continue;
    reporter(m.index ?? 0, 'ctx.audit')('ctx.audit is reached without a call the scan reads; call ctx.audit(...)');
  }
  const afterBareAuditRe = /\s*(?::|\{)/y;
  for (const m of bareAuditMatches) {
    const idx = m.index ?? 0;
    const open = idx + m[0].length - 1;
    afterBareAuditRe.lastIndex = closeAt(open);
    // A function of this file named audit (a helper read below), its definition, or a method signature.
    if (isPrecededByFunction(idx) || afterBareAuditRe.test(code)) continue;
    if (findFunctionByName('audit')) continue;
    reporter(idx, 'audit(...)')('a bare audit(...) writes facts the scan does not read; call ctx.audit(...)');
  }
  const wrappers: Wrapper[] = [];
  for (const site of sites) {
    useAt = site.at;
    traced.clear();
    const inner = unwrap(site.arg.slice(1, -1));
    // A parameter inside auditValue(...) is masked there, so it does not make its function a wrapper.
    const audited = withoutAuditValue(site.arg);
    for (const fn of enclosingAll(site.at)) {
      if (!fn.name) continue;
      fn.params.forEach((param, i) => {
        if (!/^[A-Za-z_$][\w$]*$/.test(param) || param === 'ctx') return;
        const p = escape(param);
        const whole = inner === param || new RegExp(`\\.\\.\\.\\s*${p}\\b(?!\\s*(?:[.([]|\\?\\.))`).test(audited);
        const value = new RegExp(`(?<![\\w$.])${p}\\b(?!\\s*(?:[.:([]|\\?\\.))`).test(audited);
        if ((whole || value) && !wrappers.some((w) => w.fn === fn && w.param === i)) wrappers.push({ fn, param: i, whole });
      });
    }
    // An argument written out, or a choice between written-out objects, is read as facts; a name is traced; anything
    // else cannot be attributed.
    if (objectish(inner)) checkObject(site.arg, site.at);
    else if (/^[A-Za-z_$][\w$]*$/.test(inner)) {
      const flag = reporter(site.at, inner);
      if (!checkName(inner, site.at, flag, 1)) flag('the facts are a name the scan cannot trace; write them out');
    } else reporter(site.at, inner)('the facts are not written out; pass an object literal');
  }
  // Each call of a wrapper in this file: the facts it passes are read as the wrapper's own. A wrapper with no call here
  // (exported, or passed by reference) cannot be read.
  for (const w of wrappers) {
    let calls = 0;
    for (const call of code.matchAll(new RegExp(`(?<![\\w$.])${escape(w.fn.name)}\\s*\\(`, 'g'))) {
      const idx = call.index ?? 0;
      if (isPrecededByFunction(idx)) continue;
      calls++;
      const open = idx + call[0].length - 1;
      const arg = splitTop(balancedCode(open).slice(1, -1))[w.param]?.trim() ?? '';
      const at = arg === '' ? open : code.indexOf(arg, open);
      useAt = at;
      traced.clear();
      const flag = reporter(at, `${w.fn.name}(...)`);
      if (!w.whole) checkValue(arg, at, flag, 0);
      else if (arg.startsWith('{')) checkObject(arg, at);
      else flag(`${w.fn.name} passes its argument to ctx.audit; write the facts out as an object literal at the call`);
    }
    if (calls === 0) {
      reporter(w.fn.start, `${w.fn.name}(...)`)(`${w.fn.name} passes its parameter ${w.fn.params[w.param]} to ctx.audit and has no call in this file to read`);
    }
  }
  return findings;
}

describe('audit facts and classified columns (#1626, #1632)', () => {
  const classified = classifiedColumns();
  const files = SCANNED.flatMap((dir) => sources(join(ROOT, dir)));

  it('scans the sources that write audit facts', () => {
    const writers = files.filter((f) => /\bctx\s*\.\s*audit\s*\(/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f).replaceAll('\\', '/'));
    expect(writers).toEqual(expect.arrayContaining(['packages/kernel/src/parties.ts', 'packages/kernel/src/tax-code.ts', 'packages/kernel/src/org-address.ts', 'packages/kernel/src/legal-entities.ts']));
    for (const column of ['name', 'tax_code', 'address', 'email', 'phone']) expect(classified.has(column)).toBe(true);
  });

  // Repo-wide synchronous file scan can exceed Vitest's 5s default under CI load (#4105),
  // and repo growth has pushed it past 29.4s on GitHub Actions runners (#11251).
  it('finds no fact that carries a classified column past auditValue', () => {
    const findings = files.flatMap((f) => scan(relative(ROOT, f).replaceAll('\\', '/'), readFileSync(f, 'utf8'), classified));
    expect(findings).toEqual([]);
  }, 90_000);

  it('lists only files that exist and facts they still write', () => {
    for (const [file, entries] of Object.entries(ALLOWED)) {
      const code = collapse(blank(readFileSync(join(ROOT, file), 'utf8')));
      for (const entry of Object.keys(entries)) {
        const [key, listed] = entry.split(' <- ') as [string, string];
        // A name listed with its initializer: the declaration is still written so.
        const declared = /^([A-Za-z_$][\w$]*) = (.*)$/.exec(listed);
        const value = declared ? (declared[1] as string) : listed;
        if (declared) expect(new RegExp(`\\b${value}\\s*(?::[^=;]+)?= ${escape(declared[2] as string)}`).test(code), `${file}: ${entry}`).toBe(true);
        const shorthand = key === value && new RegExp(`[{,]\\s*${key}\\s*[,}]`).test(code);
        const spread = key === `...${value}` && code.includes(key);
        expect(shorthand || spread || code.includes(`${key}: ${value}`), `${file}: ${entry}`).toBe(true);
      }
    }
  });

  it('fails on a fact that skips the helper, and passes one that uses it', () => {
    const check = (source: string) => scan('fixture.ts', source, classified).map((f) => f.fact);
    expect(check('ctx.audit({ previous: before.tax_code, taxCode });')).toEqual(['taxCode', 'previous']);
    expect(check('ctx.audit({ partyId, name: party.name, keepName: keep.name });')).toEqual(['name', 'keepName']);
    expect(check("throw new DomainError('X', 409, 'x', undefined, { audit: { email: input.email } });")).toEqual(['email']);
    expect(check("ctx.audit({ entity: { name: auditValue(T, 'name', name), kind: input.kind } });")).toEqual([]);
    // A comparison that reads a classified column is flagged too: compute it before the call and pass the result.
    expect(check("ctx.audit({ previous: auditValue(T, 'tax_code', before.tax_code), changed: before.tax_code !== taxCode });")).toEqual(['changed', 'changed']);
    expect(check("ctx.audit({ previous: auditValue(T, 'tax_code', before.tax_code), changed });")).toEqual([]);
    expect(check('ctx.audit({ partyId: row.id, linked: [] }); // name: party.name')).toEqual([]);
    // A template's text cannot open a bracket or pose as a key; the code in its ${...} is still scanned, nested too.
    expect(check('ctx.audit({ msg: `) { name: x ]`, partyId });')).toEqual([]);
    expect(check('ctx.audit({ msg: `Gộp ${party.name} vào ${`(${keep.name})`}`, partyId });')).toEqual(['msg', 'msg']);
    expect(check('ctx.audit({ msg: `${auditValue(T, "name", party.name)}`, partyId });')).toEqual([]);
  });

  it('fails on facts built before the call, spread, renamed or read by name (#1632)', () => {
    const check = (source: string) => scan('fixture.ts', source, classified).map((f) => `${f.fact}: ${f.problem}`);
    // Built in a loop and passed by name: each write is checked.
    const loop = (rhs: string) =>
      [
        "const before = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'kind']).executeTakeFirstOrThrow();",
        'const previous: Record<string, unknown> = {};',
        `for (const field of changed) previous[field] = ${rhs};`,
        'ctx.audit({ partyId: before.id, previous });',
      ].join('\n');
    expect(check(loop('auditValue(PARTY, field, before[field])'))).toEqual([]);
    expect(check(loop('before[field]'))).toEqual(['previous: the value reads a field of the row before by a computed key outside auditValue(...)']);
    // An index into something that is not a row (`input.entries[i]`, a const map of names) is not a column read.
    expect(check("const field = { tax_code: 'taxCode' } as const;\nctx.audit({ changed: changed.map((k) => field[k]), item: input.entries[i] });")).toEqual([]);
    // Objects pushed or set into a built container are read as facts; a Map's key that names a column needs auditValue.
    expect(check('const entries = [];\nentries.push({ email: value });\nctx.audit({ entries });')).toEqual(['email: the key names a classified column and its value is not auditValue(...)']);
    expect(check("const m = new Map<string, string>();\nm.set('tax_code', before.code);\nctx.audit({ m });")).toEqual(['m: m.tax_code is a classified column and its value is not auditValue(...)']);
    expect(check('ctx.audit({ previous: { [field]: before.tax_code } });')).toEqual(['[field]: the value reads the classified column tax_code outside auditValue(...)']);
    expect(check('ctx.audit({ previous: { [party.email]: true } });')).toEqual(['[party.email]: the value reads the classified column email outside auditValue(...)']);
    // A function whose returns a spread reads takes its parameters from the call, whose arguments are read there.
    expect(check('function targetFact(targetId: string) { return { targetId }; }\nctx.audit({ ...targetFact(input.targetId) });')).toEqual([]);
    expect(check('function targetFact(targetId: string) { return { targetId }; }\nctx.audit({ ...targetFact(party.email) });')).toEqual([
      '...targetFact(...): the value reads the classified column email outside auditValue(...)',
    ]);
    expect(check('const entries = {};\nfunction unrelated() { const entries = {}; entries.email = party.email; }\nctx.audit({ entries });')).toEqual([]);
    expect(check("const m = new Map<string, number>();\nm.set(column, rows);\nctx.audit({ erased: Object.fromEntries(m) });")).toEqual([]);
    expect(check(loop('before.tax_code'))).toEqual(['previous: the value reads the classified column tax_code outside auditValue(...)']);
    expect(check(["const values = [];", 'values.push(party.email);', 'ctx.audit({ values });'].join('\n'))).toEqual(['values: the value reads the classified column email outside auditValue(...)']);
    expect(check(["const previous = {};", "previous['tax_code'] = before.code;", 'ctx.audit({ previous });'].join('\n'))).toEqual([
      'previous: previous.tax_code is a classified column and its value is not auditValue(...)',
    ]);
    // A whole row, spread or passed by name.
    const row = "const before = await ctx.trx.selectFrom('ludy_kernel.party').selectAll().executeTakeFirstOrThrow();";
    expect(check(`${row}\nctx.audit({ ...before });`)).toHaveLength(1);
    expect(check(`${row}\nctx.audit({ previous: before });`)).toHaveLength(1);
    expect(check(`${row}\nctx.audit(before);`)).toHaveLength(1);
    // A spread of a name is read as what the name holds; of an object written out, with the rest of the fact.
    expect(check(['const extra = { code: party.tax_code };', 'ctx.audit({ id, ...extra });'].join('\n'))).toEqual([
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    // A query's result carries the columns it selects or returns.
    const picked = "const before = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'p.tax_code as code']).executeTakeFirstOrThrow();";
    expect(check(`${picked}\nctx.audit({ previous: before });`)).toEqual(['previous: before holds the classified column tax_code from the database']);
    expect(check("const done = await ctx.trx.updateTable('t').set({ a: 1 }).returning('id').execute();\nctx.audit({ done });")).toEqual([]);
    // A spread of a call: a function of the file has what it returns read as facts; another's result cannot be read.
    const fact = "const targetFact = (visibility: string, targetId: string) => (visibility === 'org' ? { targetId } : { target: 'private' });";
    expect(check(`${fact}\nctx.audit({ noteId, ...targetFact(note.visibility, input.targetId) });`)).toEqual([]);
    expect(check('const leak = (p: P) => ({ email: p.email });\nctx.audit({ noteId, ...leak(party) });')).toEqual([
      'email: the key names a classified column and its value is not auditValue(...)',
    ]);
    expect(check('ctx.audit({ noteId, ...imported(party) });')).toEqual(['...imported(...): the facts spread imported(...), whose result the scan cannot read; write them out']);
    expect(check('ctx.audit({ noteId, ...party.toFacts() });')).toEqual(['...party.toFacts(): the facts spread the result of a call the scan cannot read; write them out']);
    // A value computed before the call holds none of what it read; one copied, chosen or projected holds all of it.
    expect(check('const changed = before.tax_code !== taxCode;\nctx.audit({ changed });')).toEqual([]);
    expect(check('const partyId = await partyFor(ctx, booking.email);\nctx.audit({ partyId });')).toEqual([]);
    expect(check('const previous = flag ? before.tax_code : null;\nctx.audit({ previous });')).toEqual(['previous: the value reads the classified column tax_code outside auditValue(...)']);
    expect(check('const emails = rows.map((r) => r.email);\nctx.audit({ emails });')).toEqual(['emails: the value reads the classified column email outside auditValue(...)']);
    // A declaration in another function is not the one the fact names.
    expect(check('function a() { const code = row.tax_code; }\nfunction b(ctx: C) { ctx.audit({ code }); }')).toEqual([]);
    // Facts passed whole are written out or traced to a declaration.
    expect(check('const { facts } = input;\nctx.audit(facts);')).toEqual(['facts: the facts are a name the scan cannot trace; write them out']);
    expect(check('ctx.audit(factsOf(party));')).toEqual(['factsOf(party): the facts are not written out; pass an object literal']);
    // A command's input handed over whole, spread or as a value cannot be traced.
    const handler = (facts: string) => `defineCommand({ handler: async (ctx, input) => {\n  ctx.audit(${facts});\n} });`;
    expect(check(handler('input'))).toEqual(['input: the value is the parameter input, which the scan cannot trace; write the facts out']);
    expect(check(handler('{ id: 1, ...input }'))).toEqual(['...input: the value is the parameter input, which the scan cannot trace; write the facts out']);
    expect(check(handler('{ previous: input }'))).toEqual(['previous: the value is the parameter input, which the scan cannot trace; write the facts out']);
    expect(check(handler('{ count: input.items.length }'))).toEqual([]);
    // Casts, parentheses and non-null assertions do not hide what a name holds.
    for (const value of ['before as Row', 'before as Record<string, unknown>', '(before)', 'before!']) {
      expect(check(`${row}\nctx.audit({ previous: ${value} });`), value).toHaveLength(1);
    }
    expect(check(`${row}\nctx.audit({ id: 1, ...(before as object) });`)).toHaveLength(1);
    expect(check('const code = before!.tax_code;\nctx.audit({ code });')).toEqual(['code: the value reads the classified column tax_code outside auditValue(...)']);
    expect(check("const code = before.tax_code.replace(/-/g, '');\nctx.audit({ code });")).toEqual(['code: the value reads the classified column tax_code outside auditValue(...)']);
    // A classified property renamed by destructuring, and a name traced through a choice or a copy.
    expect(check('const { tax_code: code } = before;\nctx.audit({ code });')).toEqual(['code: code is the classified column tax_code, renamed by destructuring']);
    expect(check('const raw = party.tax_code;\nconst previous = ok ? raw : null;\nctx.audit({ previous });')).toEqual([
      'previous: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    for (const copy of ['raw.trim()', 'raw.slice()', "raw.split('-').join('')"]) {
      expect(check(`const raw = party.tax_code;\nconst previous = ${copy};\nctx.audit({ previous });`), copy).toEqual([
        'previous: the value reads the classified column tax_code outside auditValue(...)',
      ]);
    }
    // A choice with a row in one branch, a container written after another object holds it, and a whole-element copy.
    expect(check(`${row}\nconst facts = flag ? { id: 1 } : before;\nctx.audit(facts);`)).toHaveLength(1);
    expect(check('const previous = {};\nconst facts = { previous };\nprevious.code = party.tax_code;\nctx.audit(facts);')).toEqual([
      'previous: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check(`${picked.replace('before', 'rows')}\nconst copied = rows.map((r) => r);\nctx.audit({ copied });`)).toEqual([
      'copied: rows holds the classified column tax_code from the database',
    ]);
    expect(check(`${picked.replace('before', 'rows')}\nconst ids = rows.map((r) => r.id);\nctx.audit({ ids });`)).toEqual([]);
    // Each call is read on its own: a write between two calls counts for the second.
    expect(check('const previous = {};\nconst facts = { previous };\nctx.audit(facts);\nprevious.code = party.tax_code;\nctx.audit(facts);')).toEqual([
      'previous: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check('const previous = {};\nprevious[party.email] = true;\nctx.audit({ previous });')).toEqual(['previous: the value reads the classified column email outside auditValue(...)']);
    expect(check('ctx.audit({ previous: { code: null }.code ?? party.tax_code });')).toEqual(['previous: the value reads the classified column tax_code outside auditValue(...)']);
    // A parenthesized comparison holds a boolean; a helper that masks or projects its argument does not carry it.
    expect(check('const changed = (before.tax_code !== input.taxCode);\nctx.audit({ changed });')).toEqual([]);
    expect(check("const maskedFact = (code: string) => ({ code: auditValue(PARTY, 'tax_code', code) });\nctx.audit({ ...maskedFact(party.tax_code) });")).toEqual([]);
    expect(check('function idOf(p: P) { return { id: p.id }; }\nctx.audit({ ...idOf(party) });')).toEqual([]);
    expect(check('ctx.audit({ previous: { get code() { return party.tax_code; } } });')).toEqual([
      'code: a getter or method computes the fact when it is written; write the value out',
    ]);
    // Numeric and quoted keys are read; a property of no form the scan knows is refused.
    expect(check('ctx.audit({ previous: { 0: party.tax_code } });')).toEqual(['0: the value reads the classified column tax_code outside auditValue(...)']);
    expect(check("ctx.audit({ previous: { 'tax_code': x } });")).toEqual(['tax_code: the key names a classified column and its value is not auditValue(...)']);
    expect(check('ctx.audit({ previous: { 0x1: party.tax_code } });')).toEqual([
      'previous: the scan cannot read the property 0x1: party.tax_code; write it as key: value',
    ]);
    expect(check('ctx.audit({ previous: { toJSON() { return party.tax_code; } } });')).toEqual([
      'toJSON: a getter or method computes the fact when it is written; write the value out',
    ]);
    expect(check('ctx.audit({ previous: { get [key]() { return party.tax_code; } } });')).toEqual([
      '[key]: a getter or method computes the fact when it is written; write the value out',
    ]);
    // An array of the names that changed holds the names, not the values its conditions compare.
    expect(check("const changed = [...(before.title !== input.title ? ['title'] : []), ...(before.tax_code !== code ? ['tax_code'] : [])];\nctx.audit({ changed });")).toEqual([]);
    expect(check('const changed = [...(flag ? [before.tax_code] : [])];\nctx.audit({ changed });')).toEqual(['changed: the value reads the classified column tax_code outside auditValue(...)']);
    // The declaration in scope is the one in the fact's block, not one in a block that has closed.
    expect(check('const code = party.tax_code;\nif (ok) { const code = 0; use(code); }\nctx.audit({ code });')).toEqual([
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check('const code = 0;\nif (ok) { const code = party.tax_code; use(code); }\nctx.audit({ code });')).toEqual([]);
    expect(check('ctx.audit({ id, ...(flag ? { email: x } : {}) });')).toEqual(['email: the key names a classified column and its value is not auditValue(...)']);
    // A classified value under another name, a bracket read, and auditValue naming one column but reading another.
    expect(check('ctx.audit({ code: taxCode });')).toEqual(['code: the value is taxCode, named like a classified column, outside auditValue(...)']);
    expect(check("ctx.audit({ code: row['tax_code'] });")).toEqual(['code: the value reads the classified column tax_code by name outside auditValue(...)']);
    expect(check("ctx.audit({ kind: auditValue(PARTY, 'kind', before.tax_code) });")).toEqual(['kind: auditValue names kind but reads tax_code']);
    // A wrapper: the facts of each call are its own, and one not written out is refused.
    const wrapper = ['function audit(ctx: CommandContext, result: R, meta: Record<string, unknown>) {', '  ctx.audit({ ...meta, done: result.done.length });', '}'].join('\n');
    expect(check(`${wrapper}\naudit(ctx, result, { add: input.add });`)).toEqual([]);
    expect(check(`${wrapper}\naudit(ctx, result, { email: input.email });`)).toEqual(['email: the key names a classified column and its value is not auditValue(...)']);
    expect(check(`${wrapper}\naudit(ctx, result, someFacts);`)).toEqual(['audit(...): audit passes its argument to ctx.audit; write the facts out as an object literal at the call']);
    // A helper that passes a parameter on as a fact's value: each call's argument is read as that value.
    const done = 'const done = (outcome: string) => {\n  ctx.audit({ agent: agent.id, outcome });\n  return null;\n};';
    expect(check(`${done}\nif (x) return done('not_runnable');`)).toEqual([]);
    expect(check(`${done}\nif (x) return done(party.email);`)).toEqual(['done(...): the value reads the classified column email outside auditValue(...)']);
    // A parameter the helper masks itself does not make it a wrapper; one with no call in its file cannot be read.
    const record = "function record(ctx: C, code: string) {\n  ctx.audit({ previous: auditValue(PARTY, 'tax_code', code) });\n}";
    expect(check(`${record}\nrecord(ctx, party.tax_code);`)).toEqual([]);
    expect(check('export function record(ctx: C, meta: F) {\n  ctx.audit({ ...meta });\n}')).toEqual([
      'record(...): record passes its parameter meta to ctx.audit and has no call in this file to read',
    ]);
  });

  it('fails on aliases, reassignments, computed calls and other audit calls (#1821)', () => {
    const check = (source: string) => scan('fixture.ts', source, classified).map((f) => `${f.fact}: ${f.problem}`);
    const untracedFacts = 'facts: the facts are a name the scan cannot trace; write them out';
    const unfollowed = 'facts: facts is written by a destructuring assignment or a for...of the scan cannot follow; assign it plainly';
    // A query's column read by the alias it was selected as.
    const aliased = "const before = await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'tax_code as code']).executeTakeFirstOrThrow();";
    expect(check(`${aliased}\nctx.audit({ previous: before.code });`)).toEqual(['previous: the value reads the classified column tax_code as code outside auditValue(...)']);
    expect(check(`${aliased}\nctx.audit({ partyId: before.id });`)).toEqual([]);
    // What a name is given after its declaration: an assignment, a merge, Object.assign, a declaration with no value.
    expect(check('let meta = { id };\nmeta = { ...meta, email: p.email };\nctx.audit(meta);')).toEqual([
      'email: the key names a classified column and its value is not auditValue(...)',
    ]);
    expect(check('let previous = {};\nprevious = { code: p.tax_code };\nctx.audit({ previous });')).toEqual([
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check('const previous = {};\nObject.assign(previous, { code: p.tax_code });\nctx.audit({ previous });')).toEqual([
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check('let facts;\nfacts = { email: input.email };\nctx.audit(facts);')).toEqual(['email: the key names a classified column and its value is not auditValue(...)']);
    expect(check('let facts = { id };\nfacts = { id, done: true };\nctx.audit(facts);')).toEqual([]);
    expect(check('let facts: Record<string, unknown>;\nfacts = {};\nfacts.email = input.email;\nctx.audit(facts);')).toEqual([
      'facts: facts.email is a classified column and its value is not auditValue(...)',
      'facts: the value reads the classified column email outside auditValue(...)',
    ]);
    expect(check('let facts = { code: party.tax_code };\nif (redact) facts = {};\nctx.audit(facts);')).toEqual([
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    // Writes after a non-empty assignment, a renamed destructuring target, and writes through a helper the object is given.
    expect(check('let facts: Record<string, unknown>;\nfacts = { id: 1 };\nfacts.email = input.email;\nctx.audit(facts);')).toEqual([
      'facts: facts.email is a classified column and its value is not auditValue(...)',
      'facts: the value reads the classified column email outside auditValue(...)',
    ]);
    expect(check('let facts: Record<string, unknown>;\nfacts = {};\n({ raw: facts } = input);\nctx.audit(facts);')).toEqual([unfollowed]);
    expect(check('function fill(facts: Record<string, unknown>) { facts.email = input.email; }\nconst facts = {};\nfill(facts);\nctx.audit(facts);')).toEqual([
      'facts: facts.email is a classified column and its value is not auditValue(...)',
      'facts: the value reads the classified column email outside auditValue(...)',
    ]);
    // An assignment to a parameter of the same name in a nested function is not one to the fact's variable.
    expect(check('const code = 0;\nfunction normalize(code: string) { code = party.tax_code; return code; }\nctx.audit({ code });')).toEqual([]);
    // A call that computes from a classified column carries it; one that masks it, counts it or takes ctx does not.
    expect(check('const code = formatTaxCode(before.tax_code);\nctx.audit({ code });')).toEqual([
      'code: code is computed by formatTaxCode(...) from the classified column tax_code; mask it with auditValue(...)',
    ]);
    expect(check('const code = keyedHash(before.tax_code);\nctx.audit({ code });')).toEqual([]);
    expect(check('const known = Boolean(party.email);\nctx.audit({ known });')).toEqual([]);
    expect(check('const where = countryOf(party.address);\nctx.audit({ where });')).toEqual([
      'where: where is computed by countryOf(...) from the classified column address; mask it with auditValue(...)',
    ]);
    // A write to an object written out adds to it.
    expect(check('const facts = { id: 1 };\nfacts.email = p.email;\nctx.audit(facts);')).toEqual([
      'facts: facts.email is a classified column and its value is not auditValue(...)',
      'facts: the value reads the classified column email outside auditValue(...)',
    ]);
    expect(check('const partyId = await partyFor(ctx, booking.email);\nctx.audit({ partyId });')).toEqual([]);
    expect(check('const source = resubmitSource(old);\nctx.audit({ source });')).toEqual([]);
    // A length or size is a count.
    expect(check('ctx.audit({ count: party.name.length, tagCount: before.tags?.size });')).toEqual([]);
    // Audit facts reach the log through ctx.audit or a DomainError only, and a DomainError's facts by name are traced.
    expect(check('c.audit({ email });')).toEqual(['c.audit(...): audit facts are written through ctx.audit(...), which the scan reads; call that']);
    const bare = 'audit(...): a bare audit(...) writes facts the scan does not read; call ctx.audit(...)';
    expect(check('const { audit } = ctx;\naudit({ email });')).toEqual([bare]);
    expect(check('const { trx: { x }, audit } = ctx;\naudit({ email });')).toEqual([bare]);
    expect(check('defineCommand({ handler: async ({ audit }, input) => {\n  audit({ email: input.email });\n} });')).toEqual([bare]);
    expect(check('ctx?.audit({ email: p.email });')).toEqual(['email: the key names a classified column and its value is not auditValue(...)']);
    expect(check("const trx = ctx['trx'];\nctx.audit({ id });")).toEqual([]);
    expect(check(`${aliased}\nctx.audit({ count: before.code.length });`)).toEqual([]);
    for (const reach of ["ctx['audit']({ id });", 'ctx[key]({ id });', 'ctx.audit.call(ctx, { id });', 'const w = ctx.audit;\nw({ id });']) {
      expect(check(reach), reach).toEqual(['ctx.audit: ctx.audit is reached without a call the scan reads; call ctx.audit(...)']);
    }
    // Facts under `audit:` anywhere, by name too; a type is none.
    expect(check("const options = { audit: facts };\nthrow new DomainError('X', 409, 'x', undefined, options);")).toEqual([
      'facts: the facts are a name the scan cannot trace; write them out',
    ]);
    expect(check('const { rows } = await sql<{ audit: boolean }>`select 1`.execute(ctx.trx);')).toEqual([]);
    for (const type of ['type LogOptions = { audit: AuditFacts };', 'interface LogOptions { audit: AuditFacts }', 'function log(ctx: C, options: { audit: AuditFacts }) {}']) {
      expect(check(type), type).toEqual([]);
    }
    expect(check('const options = { retry: 1, nested: { audit: facts } };')).toEqual([untracedFacts]);
    expect(check('const options = { ...(enabled && { audit: { email: input.email } }) };')).toEqual([
      'email: the key names a classified column and its value is not auditValue(...)',
    ]);
    // A helper's nested function with a same-named parameter writes its own object.
    const helper = 'function fill(facts: F) {\n  facts.id = 1;\n  function other(facts: F) { facts.code = party.tax_code; }\n}';
    expect(check(`${helper}\nconst facts = {};\nfill(facts);\nctx.audit(facts);`)).toEqual([]);
    // A function's own definition is no call, and a same-named parameter's loop is no write to the fact's variable.
    expect(check('const facts = { id: 1 };\nfunction fill(facts: F) { facts.code = party.tax_code; }\nctx.audit(facts);')).toEqual([]);
    expect(check('const facts = {};\nfunction other(facts: F[]) { for (facts of list) {} }\nctx.audit(facts);')).toEqual([]);
    // A let with no value is traced only through plain assignments; any other write is a finding, never assigned untraced.
    for (const write of ['({ facts } = await load(ctx));', '[facts] = rows;', 'for (facts of list) {}']) {
      expect(check(`let facts;\n${write}\nctx.audit(facts);`), write).toEqual([unfollowed]);
    }
    expect(check('let facts;\nctx.audit(facts);')).toEqual([untracedFacts]);
    // An unfollowed write does not hide what the initializer holds.
    expect(check('let previous = { code: p.tax_code };\nif (replace) ({ previous } = input);\nctx.audit({ previous });')).toEqual([
      'previous: previous is written by a destructuring assignment or a for...of the scan cannot follow; assign it plainly',
      'code: the value reads the classified column tax_code outside auditValue(...)',
    ]);
    expect(check("const facts = { email: input.email };\nthrow new DomainError('X', 409, 'x', undefined, { audit: facts });")).toEqual([
      'email: the key names a classified column and its value is not auditValue(...)',
    ]);
  });

  it('allows a listed fact only as listed: the same key with another value is still checked (#1632)', () => {
    const findings = (source: string) => scan('modules/finance/src/accounts.ts', source, classified).map((f) => f.fact);
    const declared = 'const name = input.name ?? account.name;\n';
    expect(findings(`${declared}ctx.audit({ code, previous: { name: account.name, active: account.active }, name, active });`)).toEqual([]);
    // A listed name is listed with its initializer: another initializer, or a later write to it, is still read (#1821).
    expect(findings('const name = party.name;\nctx.audit({ code, name });')).toEqual(['name']);
    expect(findings('let name = input.name ?? account.name;\nname = party.name;\nctx.audit({ code, name });')).toEqual(['name']);
    expect(findings('let name = input.name ?? account.name;\nname += party.name;\nctx.audit({ code, name });')).toEqual(['name']);
    expect(findings('ctx.audit({ code, name: party.name });')).toEqual(['name']);
    expect(findings('ctx.audit({ code, owner: account.name });')).toEqual(['owner']);
  });

  it('replaces a classified value with a marker naming its class, and keeps internal and absent values', () => {
    const table = columns(['id', 'kind'], { name: 'pii', tax_code: 'national_id_if_individual', address: 'contact' });
    expect(auditValue(table, 'name', 'Nguyễn Văn A')).toEqual({ redacted: 'pii' });
    expect(auditValue(table, 'tax_code', '012345678901')).toEqual({ redacted: 'national_id_if_individual' });
    expect(auditValue(table, 'address', { line: 'x' })).toEqual({ redacted: 'contact' });
    expect(auditValue(table, 'kind', 'household')).toBe('household');
    expect(auditValue(table, 'name', null)).toBeNull();
    expect(auditValue(table, 'name', undefined)).toBeUndefined();
    expect(() => auditValue(table as Record<string, DataClass>, 'nmae', 'x')).toThrow(/no column nmae/);
  });
});
