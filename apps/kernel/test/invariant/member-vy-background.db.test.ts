// SPDX-License-Identifier: AGPL-3.0-only
// Vy working for one member, stage B step (a) (ADR-0049 decision 7, issue #2756): what the member-scoped background context
// must hold from the day it exists. Every function and table stage B adds is looked up first and its cases run only when it
// exists, so this file passes on a database that has none of them (no it.skip: the invariant job fails on a skipped test)
// and pins the behavior the feature PR must meet. What needs no new object holds now and is unconditional: the set of
// functions that seal a context, who the helper ctx_acting_user_id answers for, and which policies and functions read it.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set
// CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
//
// The contract the feature PR must meet, as these cases read it:
//   ludy_kernel.enter_member_vy_context(org, agent, run)  worker login only; refuses (42501) an org that is not active, an
//     agent that is not a member's Vy or not active, a run that is not live, a member who is removed, disabled, demoted without a
//     grant or denied vy.use (MEMBER_NOT_ACTIVE), an org, module or agent kill switch and the global ai switch (KILL_SWITCH_ON), a
//     spent hard-stop budget (BUDGET_EXHAUSTED); takes FOR SHARE on the member's tenant_member row. The seal is an agent context:
//     actor 'agent', user NULL, the member's role and entity scope as enter_user_context seals them, max_risk R0 or R1, kind
//     'member_vy', member, no position.
//   ludy_kernel.member_vy_table(table_name text, mode text)  the catalog, 'schema.table' and 'read' or 'write'; a subset of
//     CATALOG below; the policies that read ctx_acting_user_id are exactly its tables, and a write-covering one sits on a
//     'write' table only. No login can write the catalog.
//   Writes: only the catalog's 'write' tables (a result, the run) and the narrow audit rows (ids, enums and numbers only);
//     no memory, note, task, task comment, proposal, activity, notification or any other guarded table.
//   Catalog static-analysis scope boundaries (scanPolicyContextReads, issue #4602):
//     The policy/view/function taint scanner covers regular functions and procedures (pg_proc.prokind IN ('f', 'p')),
//     direct pg_depend edges from policies and views (pg_policy / pg_rewrite), and parenthesized calls (fnCallRe) for
//     function-to-function taint propagation. By design, it does not trace: (1) custom aggregates (prokind = 'a') backed
//     by a tainted SFUNC, (2) custom operators via pg_operator.oprcode, or (3) 2-hop postfix composite calls
//     (e.g. SELECT r.tainted_fn without parentheses inside a wrapper function); such migration objects require code review.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "@ludy/db";
import { migrate } from "@ludy/db/migrate";
import {
  createOrg,
  kernelCommands,
  MEMBER_VY_FEATURES,
  upsertIdentity,
  kernelQueries,
} from "@ludy/kernel";
import { Runtime } from "@ludy/kernel-runtime";
import { financeCommands, financeQueries } from "@ludy/mod-finance";
import { meetingsCommands, meetingsQueries } from "@ludy/mod-meetings";
import { TEST_MANIFESTS } from "./fixtures/manifests.ts";
import { contextToken } from "./fixtures/context-token.ts";
import { aiRunFeature, type AiRunFeature } from "./fixtures/ai-run-feature.ts";
import { auditRoleFunctionExecute, auditRoleTablePrivileges, createDbClient, createDbPool, rawQuery, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

// The extra column of an ai_run seed once the table has `feature` (#3029); empty before.
let FEAT: AiRunFeature = { cols: "", vals: "" };

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(
  new URL("../../../../supabase/migrations", import.meta.url),
);
const SYSTEM = { type: "system" as const, component: "kernel.agent" };
const suite = ADMIN ? describe : describe.skip;
// The functions that write the sealed context, and so the only ways into any context. ctx_write is the writer itself.
const CTX_WRITERS = [
  "ludy_kernel.ctx_write(jsonb)",
  "ludy_kernel.enter_agent_context(uuid,uuid,uuid)",
  "ludy_kernel.enter_context(uuid,uuid)",
  "ludy_kernel.enter_system_context(uuid)",
];
const MEMBER_ENTRY = "ludy_kernel.enter_member_vy_context(uuid,uuid,uuid)";
// Policies that read ctx_acting_user_id, as (table, policy, command, permissive).
const CORE_POLICIES: ReadonlyArray<readonly [string, string, string, boolean]> = [
  ["ludy_kernel.ai_run", "member_vy_read", "*", false],
  ["ludy_kernel.member_vy_memory", "member_read", "r", false],
  ["ludy_notes.note", "note_read", "r", false],
];
const RESULT_LEGACY_POLICY = ["ludy_kernel.member_vy_result", "member_only", "*", false] as const;
const RESULT_SPLIT_POLICIES: ReadonlyArray<readonly [string, string, string, boolean]> = [
  ["ludy_kernel.member_vy_result", "member_delete", "d", false],
  ["ludy_kernel.member_vy_result", "member_insert", "a", false],
  ["ludy_kernel.member_vy_result", "member_read", "r", false],
  ["ludy_kernel.member_vy_result", "member_update", "w", false],
];
const OPT_IN_MEETINGS_CATALOG: Record<
  string,
  { readonly mode: "read"; readonly policy: readonly [string, string, string, boolean] }
> = {
  "ludy_meetings.action_item": {
    mode: "read",
    policy: ["ludy_meetings.action_item", "action_item_read", "r", false],
  },
  "ludy_meetings.calendar_agenda": {
    mode: "read",
    policy: ["ludy_meetings.calendar_agenda", "calendar_agenda_read", "r", false],
  },
  "ludy_meetings.meeting": {
    mode: "read",
    policy: ["ludy_meetings.meeting", "meeting_read", "r", false],
  },
  "ludy_meetings.meeting_link": {
    mode: "read",
    policy: ["ludy_meetings.meeting_link", "meeting_link_read", "r", false],
  },
  "ludy_meetings.meeting_result": {
    mode: "read",
    policy: ["ludy_meetings.meeting_result", "meeting_result_read", "r", false],
  },
};
// Five named restrictive read policies may read the sealed context once, to compare its kind with 'mcp_company' (#3731, #3858, #3771):
// `(SELECT <kernel>.ctx_verified() ->> 'kind') = 'mcp_company'`. That comparison (and for meeting_read only, the person-branch role list
// `ARRAY['owner', 'admin', 'member']`, whose string 'member' the net would otherwise take for a read of the sealed member) is set aside per
// exact `(schema.table, policyname)` entry. Eight named restrictive policies on the mail tables (#3956, #4564) may read the sealed context
// only via `pg_catalog.left(((SELECT <kernel>.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_'` (plus `source = 'kernel.conversation.reply'`
// on `mail_message.mcp_sealed_closed` FOR SELECT). Any other policy reading ctx_acting_user_id, ctx_verified (any schema prefix or bare), raw
// current_setting(...) on a sealed-context GUC (current ludy.* or legacy crove.*), pg_settings/pg_show_all_settings, any view/materialized view
// referencing them (transitively if views chain), or any non-standard SQL/PLpgSQL helper function called by a policy or view that reads them
// is flagged.
// Scope boundary: dynamic SQL inside PL/pgSQL EXECUTE that builds a function or GUC name by concatenating string fragments, custom aggregates
// (`prokind = 'a'`), custom operators (`pg_operator`), and postfix composite calls (`r.fn`) fall outside static `pg_depend` / body scanning;
// the 10 standard ctx_* field accessors (ctx_org_id, ctx_user_id, ctx_actor_type, ctx_agent_id, ctx_has_flag, ctx_le_scope, ctx_le_allowed,
// ctx_position_id, ctx_run_id, ctx_run_tainted) are excluded, and the 4 MCP helpers pinned in mcp-grant-read.db.test.ts and
// mcp-engage-write.db.test.ts (ctx_mcp_member_id, conversation_access_mcp_member, ctx_mcp_engage_write, ctx_mcp_notes_draft_write) are excluded only on the exact
// policies pinned to use them (calls from other policies, wrappers, or views are flagged).
type CompanyReadPolicyEntry = {
  t: string;
  n: string;
  allowRoleList: boolean;
};
type PendingCompanyReadPolicyEntry = CompanyReadPolicyEntry & {
  expires: string;
};
const COMPANY_READ_POLICIES: readonly CompanyReadPolicyEntry[] = [
  { t: "ludy_ads.conversion_destination", n: "conversion_destination_select", allowRoleList: false },
  { t: "ludy_ads.conversion_event_log", n: "conversion_event_log_select", allowRoleList: false },
  { t: "ludy_kernel.conversation", n: "conversation_scope_read", allowRoleList: false },
  { t: "ludy_kernel.conversation_comment_log", n: "conversation_comment_log_select", allowRoleList: false },
  { t: "ludy_kernel.conversation_comment_opt_out", n: "conversation_comment_opt_out_select", allowRoleList: false },
  { t: "ludy_kernel.conversation_comment_rule", n: "conversation_comment_rule_select", allowRoleList: false },
  { t: "ludy_kernel.conversation_comment_suggestion", n: "conversation_comment_suggestion_select", allowRoleList: false },
  { t: "ludy_kernel.conversation_message", n: "conversation_message_scope_read", allowRoleList: false },
  { t: "ludy_meetings.action_item", n: "action_item_read", allowRoleList: false },
  { t: "ludy_meetings.meeting", n: "meeting_read", allowRoleList: true },
  { t: "ludy_meetings.meeting_result", n: "meeting_result_read", allowRoleList: false },
];
// Two-step pending company-read policies for tables whose Step 0 registration precedes their migration:
// skipped while absent (to_regclass(...) IS NULL), and strictly enforced once the table exists (graduated into COMPANY_READ_POLICIES in Step 1).
const PENDING_COMPANY_READ_POLICIES: readonly PendingCompanyReadPolicyEntry[] = [
  // #13108 (Wave J1, graduated from Step 0 #13117): conversion_destination_select and conversion_event_log_select graduated to COMPANY_READ_POLICIES above.
];
const ALL_COMPANY_READ_POLICIES: readonly CompanyReadPolicyEntry[] = [
  ...COMPANY_READ_POLICIES,
  ...PENDING_COMPANY_READ_POLICIES,
];
type McpSealedClosedPolicyEntry = {
  t: string;
  n: string;
  cmd: string;
  perm: boolean;
  expectedCount: number;
  allowConversationReply: boolean;
};
type PendingMcpSealedClosedPolicyEntry = McpSealedClosedPolicyEntry & {
  expires: string;
};
const MCP_SEALED_CLOSED_POLICIES: readonly McpSealedClosedPolicyEntry[] = [
  { t: "ludy_crm.rep_mailbox_connection", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_crm.rep_mailbox_message", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_crm.rep_mailbox_proposal", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.approval_delegation", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.attendance_bonus_policy", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.attendance_import_batch", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.bhxh_c12_reconcile", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.candidate_email_delivery", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.chat_channel", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.chat_delivery", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.commission_plan", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.commission_statement_line", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.contractor", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.contractor_commitment", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.contractor_payout", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.employee_document", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.employee_lifecycle_change", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.employee_profile_change_request", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.employee_recognition_discipline", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.employment_letter_request", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.global_deduction_rule", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.headcount_budget_line", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.kiosk_device", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.kiosk_offline_punch", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.member_chat_link", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.payroll_branch_allocation", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.payroll_budget_plan", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.payslip_email_delivery", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.pit_finalization_item", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.preboarding_invite", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.review_cycle", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.review_participant", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.shift_open_claim", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.shift_open_slot", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.shift_staffing_target", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.staff_expense_claim", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.staff_expense_policy", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.timesheet_confirmation", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.timesheet_period", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_hr.work_location", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_kernel.inbound_message", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_kernel.mail_event", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_kernel.mail_message", n: "mcp_sealed_closed", cmd: "r", perm: false, expectedCount: 1, allowConversationReply: true },
  { t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_delete", cmd: "d", perm: false, expectedCount: 1, allowConversationReply: false },
  { t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_insert", cmd: "a", perm: false, expectedCount: 1, allowConversationReply: false },
  { t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_update", cmd: "w", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_kernel.mail_suppression", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_kernel.today_mail", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.folder", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.hosted_domain", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.mailbox_account", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.mailbox_member", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.message", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.message_attachment", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.thread", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.thread_folder", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_mail.thread_link", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_meetings.summary_mail_preview", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
  { t: "ludy_meetings.summary_mail_setting", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false },
];
// Two-step pending mcp_sealed_closed policies for tables whose Step 0 registration precedes their migration:
// skipped while absent (to_regclass(...) IS NULL), and strictly enforced once the table exists (moved into MCP_SEALED_CLOSED_POLICIES in Step 3).
const PENDING_MCP_SEALED_CLOSED_POLICIES: readonly PendingMcpSealedClosedPolicyEntry[] = [
  // #10094 (Stage 38B S38B-1): ludy_hr.kiosk_device and ludy_hr.kiosk_offline_punch graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #10359 (Stage 39A, Step 0 #10367 -> S39A-1): ludy_hr.attendance_bonus_policy and ludy_hr.payroll_branch_allocation graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #10650 (Stage 39B, Step 0 #10671 -> S39B-1): ludy_hr.staff_expense_claim and ludy_hr.staff_expense_policy graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #10855 (Stage 39C, Step 0 #10864 -> S39C-1): ludy_hr.commission_plan and ludy_hr.commission_statement_line graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #11135 (Stage 39D, Step 0 #11143 -> S39D-1): ludy_hr.headcount_budget_line and ludy_hr.payroll_budget_plan graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #11624 (Stage 40, Step 0 #11639 -> S40-1): ludy_hr.global_deduction_rule graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #12517 (Stage 43, Step 0 -> #12518 S43-1): ludy_hr.employee_lifecycle_change graduated to MCP_SEALED_CLOSED_POLICIES above in #12522 (S43-5).
  // #13111 (CRM Wave J4, graduated from Step 0 #13118): ludy_crm.rep_mailbox_connection, rep_mailbox_message, and rep_mailbox_proposal graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404, ADR-0071): all 8 tenant-readable ludy_mail.* tables graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495, ADR-0071): ludy_mail.hosted_domain graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #13619 (Meetings Slice 3, graduated from Step 0c #13653 / main Step 0 #13689, ADR-0049): ludy_meetings.summary_mail_preview and ludy_meetings.summary_mail_setting graduated to MCP_SEALED_CLOSED_POLICIES above.
  // #13685 (Wave 36-3, Step 0): pre-register mcp_sealed_closed for ludy_hr.employee_journey_item; graduate after feature PR lands.
  { t: "ludy_hr.employee_journey_item", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false, expires: "2027-01-31" },
  // #13943 (Step 0): pre-register mcp_sealed_closed for ludy_mail.imap_duplicate_uid; graduate after feature PR lands.
  { t: "ludy_mail.imap_duplicate_uid", n: "mcp_sealed_closed", cmd: "*", perm: false, expectedCount: 2, allowConversationReply: false, expires: "2027-01-31" },
];
const ALL_MCP_SEALED_CLOSED_POLICIES: readonly McpSealedClosedPolicyEntry[] = [
  ...MCP_SEALED_CLOSED_POLICIES,
  ...PENDING_MCP_SEALED_CLOSED_POLICIES,
];
type BriefingSealedClosedPolicyEntry = {
  t: string;
  n: string;
  cmd: string;
  perm: boolean;
  roles: readonly string[];
  expectedCount: number;
};
const BRIEFING_SEALED_CLOSED_ROLES = ["ludy_tenant"] as const;
const BRIEFING_SEALED_CLOSED_POLICIES: readonly BriefingSealedClosedPolicyEntry[] = [
  { t: "ludy_kernel.ai_run", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.inbound_message", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_event", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_message", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_suppression", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.task", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.task_comment", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.today_mail", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.member_capacity", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_column", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_cycle", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_cycle_snapshot", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_cycle_task_history", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_goal", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_goal_link", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_member", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_task", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_triage_item", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.roadmap_announcement", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.roadmap_board", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.roadmap_item", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.roadmap_signal", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.roadmap_vote", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.task_dependency", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.time_entry", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.github_project_binding", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.github_project_repo", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.github_task_link", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_feedback", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_link", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_task", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_update", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_label", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_milestone", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_task_label", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_issue_template", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_saved_view", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_custom_field", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_task_field_value", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.task_attachment", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_automation_proposal", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_automation_rule", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_automation_run", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_comms_channel", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_comms_message", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_comms_read", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_comms_thread", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_meta_field", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_meta_field_value", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_expense", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_handover_pack", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_change_order", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_document_request", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_csat_rating", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_work_order", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_work_order_attachment", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_work_order_submission", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_messaging_settings", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_notification", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.portal_zns_consent", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_cash_advance", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_cash_advance_settlement", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_material_issue", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_material_receipt", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_material_return", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_budget_line", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_snag", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_warranty", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_deliverable_proof", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_deliverable_proof_pin", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_deliverable_proof_revision", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_site_log", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_site_log_photo", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_subcontract", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_subcontract_cert", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_handovers", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_punch_item_photos", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_punch_items", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_equipment_assets", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_equipment_checkouts", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_equipment_photos", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_drawing_revisions", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_drawings", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_rfi_submittal", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.project_rfi_submittal_entry", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.sop_playbook", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_projects.sop_playbook_run", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
];
// Two-step pending briefing_sealed_closed policies for tables whose Step 0 registration precedes their migration:
// skipped while absent (to_regclass(...) IS NULL), and strictly enforced once the table exists (moved into BRIEFING_SEALED_CLOSED_POLICIES in Slice 1).
const PENDING_BRIEFING_SEALED_CLOSED_POLICIES: readonly BriefingSealedClosedPolicyEntry[] = [
  // #10803 (Projects Wave 35A Slice 1, graduated from Step 0 #10807): ludy_projects.portal_csat_rating graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #11031 (Projects Wave 36A Slice 1, graduated from Step 0 #10977): ludy_projects.project_work_order, project_work_order_attachment, and project_work_order_submission graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #11180 (Projects Wave 36B Slice 1, graduated from Step 0 #11199): ludy_projects.portal_messaging_settings, portal_notification, and portal_zns_consent graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #11385 (Projects Wave 36C Slice 1, graduated from Step 0 #11384): ludy_projects.project_cash_advance, project_cash_advance_settlement, project_material_issue, and project_material_return graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #11763 (Projects Wave 37A Slice 1, graduated from Step 0 #11746): ludy_projects.project_budget_line graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #11829 (Projects Wave 37C Slice 1, graduated from Step 0 #11799): ludy_projects.project_snag and ludy_projects.project_warranty graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12078 (Projects Wave 38A Slice 1, graduated from Step 0 #12051): ludy_projects.project_deliverable_proof, project_deliverable_proof_pin, and project_deliverable_proof_revision graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12328 (Projects Wave 39B Slice 1, graduated from Step 0 #12301): ludy_projects.project_site_log and project_site_log_photo graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12415 (Projects Wave 40B Slice 1, graduated from Step 0 #12380): ludy_projects.project_subcontract and project_subcontract_cert graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12551 (Projects Wave 41B Slice 1, graduated from Step 0 #12510): ludy_projects.project_material_receipt graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12670 (Projects Wave 42B Slice 1, graduated from Step 0 #12626): ludy_projects.project_handovers, project_punch_item_photos, and project_punch_items graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #12912 (Projects Wave 43B Slice 1, graduated from Step 0 #12883): ludy_projects.project_equipment_assets, project_equipment_checkouts, and project_equipment_photos graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #13028 (Projects Wave 44B Slice 1, graduated from Step 0 #13006): ludy_projects.project_drawing_revisions and project_drawings graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
  // #13145 (Projects Wave 45B Slice 1, graduated from Step 0 #13133): ludy_projects.project_rfi_submittal and project_rfi_submittal_entry graduated to BRIEFING_SEALED_CLOSED_POLICIES above.
];
const ALL_BRIEFING_SEALED_CLOSED_POLICIES: readonly BriefingSealedClosedPolicyEntry[] = [
  ...BRIEFING_SEALED_CLOSED_POLICIES,
  ...PENDING_BRIEFING_SEALED_CLOSED_POLICIES,
];
type MemberVySealedClosedPolicyEntry = BriefingSealedClosedPolicyEntry;
type PendingMemberVySealedClosedPolicyEntry = MemberVySealedClosedPolicyEntry & {
  expires: string;
};
const MEMBER_VY_SEALED_CLOSED_POLICIES: readonly MemberVySealedClosedPolicyEntry[] = [
  { t: "ludy_ads.ad_style_profile", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.dy_action_bundle", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.enrichment_external_proposal", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.pre_meeting_brief", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.rep_mailbox_connection", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.rep_mailbox_message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.rep_mailbox_proposal", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_crm.rep_style_profile", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.approval_delegation", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.attendance_bonus_policy", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.attendance_import_batch", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.bhxh_c12_reconcile", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.candidate_email_delivery", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.chat_channel", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.chat_delivery", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.commission_plan", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.commission_statement_line", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.employee_document", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.employee_lifecycle_change", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.employee_profile_change_request", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.employee_recognition_discipline", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.employment_letter_request", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.global_deduction_rule", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.headcount_budget_line", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.kiosk_device", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.kiosk_offline_punch", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.member_chat_link", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.payroll_branch_allocation", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.payroll_budget_plan", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.payslip_email_delivery", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.pit_finalization_item", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.preboarding_invite", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.review_cycle", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.review_participant", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.shift_open_claim", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.shift_open_slot", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.shift_staffing_target", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.staff_expense_claim", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.staff_expense_policy", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.timesheet_confirmation", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.timesheet_period", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_hr.work_location", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.inbound_message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_event", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_kernel.mail_suppression", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.folder", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.hosted_domain", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.mailbox_account", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.mailbox_member", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.message_attachment", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.thread", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.thread_folder", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_mail.thread_link", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_meetings.summary_mail_preview", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_meetings.summary_mail_setting", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
  { t: "ludy_social.listening_item", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2 },
];
// Two-step pending member_vy_sealed_closed policies for tables whose Step 0 registration precedes their migration:
// skipped while absent (to_regclass(...) IS NULL), and strictly enforced once the table exists (moved into MEMBER_VY_SEALED_CLOSED_POLICIES in Step 1).
// Graduated ludy_ads.ad_style_profile (#2474, Step 0 #9752), ludy_crm.dy_action_bundle (#9313), ludy_crm.enrichment_external_proposal (#9548), ludy_crm.pre_meeting_brief (#9751, Step 0 #9754), ludy_crm.rep_style_profile (#9314, Step 0 #9697), and ludy_social.listening_item (#9894, Step 0 #10002) into MEMBER_VY_SEALED_CLOSED_POLICIES in Step 1.
const PENDING_MEMBER_VY_SEALED_CLOSED_POLICIES: readonly PendingMemberVySealedClosedPolicyEntry[] = [
  // #10094 (Stage 38B S38B-1): ludy_hr.kiosk_device and ludy_hr.kiosk_offline_punch graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #10359 (Stage 39A, Step 0 #10367 -> S39A-1): ludy_hr.attendance_bonus_policy and ludy_hr.payroll_branch_allocation graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #10650 (Stage 39B, Step 0 #10671 -> S39B-1): ludy_hr.staff_expense_claim and ludy_hr.staff_expense_policy graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #10855 (Stage 39C, Step 0 #10864 -> S39C-1): ludy_hr.commission_plan and ludy_hr.commission_statement_line graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #11135 (Stage 39D, Step 0 #11143 -> S39D-1): ludy_hr.headcount_budget_line and ludy_hr.payroll_budget_plan graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #11624 (Stage 40, Step 0 #11639 -> S40-1): ludy_hr.global_deduction_rule graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #12517 (Stage 43, Step 0 -> #12518 S43-1): ludy_hr.employee_lifecycle_change graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above in #12522 (S43-5).
  // #13111 (CRM Wave J4, graduated from Step 0 #13118): ludy_crm.rep_mailbox_connection, rep_mailbox_message, and rep_mailbox_proposal graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404, ADR-0071): all 8 tenant-readable ludy_mail.* tables graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495, ADR-0071): ludy_mail.hosted_domain graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #13619 (Meetings Slice 3, graduated from Step 0c #13653 / main Step 0 #13689, ADR-0049): ludy_meetings.summary_mail_preview and ludy_meetings.summary_mail_setting graduated to MEMBER_VY_SEALED_CLOSED_POLICIES above.
  // #13685 (Wave 36-3, Step 0): pre-register member_vy_sealed_closed for ludy_hr.employee_journey_item; graduate after feature PR lands.
  { t: "ludy_hr.employee_journey_item", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2, expires: "2027-01-31" },
  // #13943 (Step 0): pre-register member_vy_sealed_closed for ludy_mail.imap_duplicate_uid; graduate after feature PR lands.
  { t: "ludy_mail.imap_duplicate_uid", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: BRIEFING_SEALED_CLOSED_ROLES, expectedCount: 2, expires: "2027-01-31" },
];
const ALL_MEMBER_VY_SEALED_CLOSED_POLICIES: readonly MemberVySealedClosedPolicyEntry[] = [
  ...MEMBER_VY_SEALED_CLOSED_POLICIES,
  ...PENDING_MEMBER_VY_SEALED_CLOSED_POLICIES,
];
const BRIEFING_ALLOWLISTED_TABLES = new Set<string>([
  "ludy_meetings.action_item",
  "ludy_meetings.calendar_agenda",
  "ludy_meetings.meeting",
  "ludy_meetings.meeting_link",
  "ludy_meetings.meeting_reader",
  "ludy_meetings.meeting_result",
  "ludy_meetings.morning_brief_lines",
  // #13619 (ADR-0049 Slice 3, Step 0): 36h short-lived post-meeting summary preview read at mail-render time.
  "ludy_meetings.summary_mail_preview",
]);
const BRIEFING_ALLOWED_LOOKUP_COLUMNS = new Set(["org_id", "user_id", "id", "display_name", "name"]);
const BRIEFING_FORBIDDEN_TABLES = new Set([
  "ludy_kernel.task",
  "ludy_kernel.task_comment",
  "ludy_notes.note",
  "ludy_kernel.member_vy_memory",
  "ludy_kernel.member_vy_result",
  "ludy_kernel.member_vy_system_feature",
  "ludy_kernel.ai_run",
  "ludy_kernel.user_account",
  "ludy_kernel.user_identity",
  "ludy_kernel.user_session",
  "ludy_kernel.tenant_member",
  "ludy_kernel.calendar_credential",
  "ludy_kernel.calendar_connection",
  "ludy_kernel.party",
  "ludy_kernel.audit_event",
  "ludy_kernel.outbox_pending",
  "ludy_kernel.idempotency_key",
  "ludy_kernel.refusal_tally",
  "ludy_projects.project",
  "ludy_kernel.mail_message",
  "ludy_kernel.mail_event",
  "ludy_kernel.mail_suppression",
  "ludy_kernel.inbound_message",
  "ludy_kernel.today_mail",
  "ludy_meetings.transcript_segment",
  "ludy_meetings.meeting_note",
  "ludy_meetings.audio_segment",
  "ludy_meetings.meeting_video",
  "ludy_meetings.media_key",
]);
const BRIEFING_FORBIDDEN_PREFIXES = [
  "ludy_projects.",
  "ludy_notes.",
  "ludy_crm.",
  "ludy_finance.",
  "ludy_hr.",
  "ludy_payroll.",
  "ludy_social.",
  "ludy_sign.",
  "ludy_inventory.",
  "ludy_ads.",
] as const;
const KIND_COMPARE = /\(\s*SELECT\s*\((?:crove|ludy)_kernel\.ctx_verified\(\) ->> 'kind'::text\)\s*\)\s*=\s*'mcp_company'::text/g;
const MCP_PREFIX_CLOSED =
  /"?left"?\(\(\(\s*SELECT\s*(?:crove|ludy)_kernel\.ctx_verified\(\)(?:\s+AS\s+ctx_verified)?\)\s*->>\s*'kind'::text\),\s*4\)\s+IS\s+DISTINCT\s+FROM\s+'mcp_'::text/g;
const BRIEFING_SEALED_CLOSED =
  /(?:\(\s*SELECT\s*\(\s*(?:crove|ludy)_kernel\.ctx_verified\(\)\s*->>\s*'kind'::text\s*\)\s*\)|\(\(\s*SELECT\s*(?:crove|ludy)_kernel\.ctx_verified\(\)(?:\s+AS\s+ctx_verified)?\s*\)\s*->>\s*'kind'::text\))\s+IS\s+DISTINCT\s+FROM\s+'member_briefing'::text/g;
const MEMBER_VY_SEALED_CLOSED =
  /(?:\(\s*SELECT\s*\(\s*(?:crove|ludy)_kernel\.ctx_verified\(\)\s*->>\s*'kind'::text\s*\)\s*\)|\(\(\s*SELECT\s*(?:crove|ludy)_kernel\.ctx_verified\(\)(?:\s+AS\s+ctx_verified)?\s*\)\s*->>\s*'kind'::text\))\s+IS\s+DISTINCT\s+FROM\s+'member_vy'::text/g;
const CONVERSATION_REPLY_PRED = /source\s*=\s*'kernel\.conversation\.reply'::text/g;
const ROLE_LIST = /ARRAY\['owner'::text, 'admin'::text, 'member'::text\]/g;
const ACTING_USER_RE = /\bctx_acting_user_id\b/i;
const CTX_VERIFIED_RE = /\bctx_verified\b/i;
const CTX_VERIFIED_GLOBAL_RE = /\bctx_verified\b/gi;
const MEMBER_LITERAL_RE = /'\{?member\}?'/i;
const UNICODE_ESCAPE_RE = /\bU&["']/i;
const STD_STRINGS_RE = /\bstandard_conforming_strings\b/i;
const RAW_CTX_GUC_RE =
  /(?:crove|ludy)\.(?:ctx(?:_seal)?|org_id|user_id)(?![a-z0-9_])|\b(?:pg_settings|pg_show_all_settings)\b|"?current_setting"?\s*\(\s*(?!'[a-z0-9_]+(?:\.[a-z0-9_]+)?'(?:\s*::\s*text)?\s*(?:,|\)))/i;
const MCP_HELPER_RE = /\b(ctx_mcp_member_id|conversation_access_mcp_member|ctx_mcp_engage_write|ctx_mcp_notes_draft_write)\b/i;
const BRIEFING_HELPER_RE = /\bctx_briefing_user_id\b/i;
const BRIEFING_HELPER_GLOBAL_RE =
  /(?:\(\s*SELECT\s+(?:(?:crove|ludy)_kernel\.ctx_briefing_user_id\(\)|\(\s*(?:crove|ludy)_kernel\.ctx_briefing_user_id\(\)\s*\))(?:\s+AS\s+ctx_briefing_user_id)?\s*\)|(?<![A-Za-z0-9_.]|\.\s+)(?:crove|ludy)_kernel\.ctx_briefing_user_id\(\))/gi;
function buildBriefingLookupOrgBindRe(schemaPattern: string): RegExp {
  const orgCol =
    `(?<![A-Za-z0-9_."'])(?:(?:[A-Za-z_][A-Za-z0-9_$]*|"[^"]+")\\s*\\.\\s*){0,2}"?org_id"?(?![A-Za-z0-9_$'"])`;
  const orgExpr = `(?:${orgCol}|\\(\\s*${orgCol}\\s*\\))`;
  const fnCall = `(?<![A-Za-z0-9_.]|\\.\\s+)${schemaPattern}\\.ctx_org_id\\s*\\(\\s*\\)`;
  const subselect = `\\(\\s*SELECT\\s+(?:${fnCall}|\\(\\s*${fnCall}\\s*\\))(?:\\s+AS\\s+"?ctx_org_id"?)?\\s*\\)`;
  const ctxOrgExpr = `(?:${fnCall}|${subselect}|\\(\\s*${subselect}\\s*\\))`;
  const eq = `(?<![<>!:=])=(?![=>])`;
  return new RegExp(`(?:${orgExpr}\\s*${eq}\\s*${ctxOrgExpr}|${ctxOrgExpr}\\s*${eq}\\s*${orgExpr})`, "i");
}
const BRIEFING_LOOKUP_ORG_BIND_RE = buildBriefingLookupOrgBindRe("(?:crove|ludy)_kernel");
const STANDARD_CTX_ACCESSORS = new Set([
  "ctx_org_id()",
  "ctx_user_id()",
  "ctx_actor_type()",
  "ctx_agent_id()",
  "ctx_has_flag(text)",
  "ctx_le_scope()",
  "ctx_le_allowed(uuid)",
  "ctx_position_id()",
  "ctx_run_id()",
  "ctx_run_tainted()",
]);
const PINNED_MCP_HELPER_POLICIES: Record<string, ReadonlyArray<readonly [string, string]>> = {
  "ctx_mcp_member_id()": [
    ["ludy_kernel.conversation", "conversation_scope_read"],
    ["ludy_kernel.conversation_message", "conversation_message_scope_read"],
  ],
  "conversation_access_mcp_member(text,uuid)": [
    ["ludy_kernel.conversation", "conversation_scope_read"],
    ["ludy_kernel.conversation_message", "conversation_message_scope_read"],
  ],
  "ctx_mcp_engage_write()": [
    ["ludy_crm.deal_next_step", "deal_next_step_update"],
    ["ludy_crm.quote", "quote_insert"],
    ["ludy_crm.quote", "quote_update"],
    ["ludy_crm.quote_line", "quote_line_delete"],
    ["ludy_crm.quote_line", "quote_line_insert"],
    ["ludy_kernel.conversation", "conversation_scope_read"],
    ["ludy_kernel.conversation", "conversation_scope_update"],
    ["ludy_kernel.conversation_message", "conversation_message_scope_read"],
    ["ludy_kernel.conversation_note", "conversation_note_scope"],
  ],
  // #6826 (Step 0): narrow create-only Notes MCP draft write scope (`ludy.notes.draft_write`, kind `mcp_notes_draft_write`).
  // Pinned strictly to `ludy_notes.note` INSERT (`note_insert`) and own-grant AI-draft-only SELECT (`note_read` for `INSERT ... RETURNING` / idempotency);
  // never `note_update`, never `todo`, never `notebook`, never any other table or policy.
  "ctx_mcp_notes_draft_write()": [
    ["ludy_notes.note", "note_insert"],
    ["ludy_notes.note", "note_read"],
  ],
};

const SQL_IDENT_START_RE = /^[A-Za-z_\u0080-\uFFFF]/;
const SQL_IDENT_CONT_RE = /[A-Za-z0-9_$\u0080-\uFFFF]/;

function stripSqlComments(sql: string, stripStrings = false): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1] ?? "";
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += " ";
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < sql.length) {
        const q = sql[i]!;
        out += q;
        i++;
        if (q === '"') {
          if (sql[i] === '"') {
            out += '"';
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }
    if ((ch === "e" || ch === "E") && next === "'" && (i === 0 || !SQL_IDENT_CONT_RE.test(sql[i - 1]!))) {
      let lit = `${ch}'`;
      i += 2;
      while (i < sql.length) {
        const s = sql[i]!;
        if (s === "\\" && i + 1 < sql.length) {
          lit += s + sql[i + 1]!;
          i += 2;
          continue;
        }
        lit += s;
        i++;
        if (s === "'") {
          if (sql[i] === "'") {
            lit += "'";
            i++;
          } else {
            let k = i;
            let sawNewline = false;
            while (k < sql.length) {
              const ws = sql[k]!;
              if (ws === " " || ws === "\t" || ws === "\f" || ws === "\v") {
                k++;
              } else if (ws === "\n" || ws === "\r") {
                sawNewline = true;
                k++;
              } else if (ws === "-" && sql[k + 1] === "-") {
                k += 2;
                while (k < sql.length && sql[k] !== "\n" && sql[k] !== "\r") k++;
              } else {
                break;
              }
            }
            if (sawNewline && sql[k] === "'") {
              lit += "\n'";
              i = k + 1;
            } else {
              break;
            }
          }
        }
      }
      out += stripStrings ? "''" : lit;
      continue;
    }
    if (SQL_IDENT_START_RE.test(ch)) {
      out += ch;
      i++;
      while (i < sql.length && SQL_IDENT_CONT_RE.test(sql[i]!)) {
        out += sql[i]!;
        i++;
      }
      continue;
    }
    if (ch === "'") {
      let lit = ch;
      i++;
      while (i < sql.length) {
        const s = sql[i]!;
        lit += s;
        i++;
        if (s === "'") {
          if (sql[i] === "'") {
            lit += "'";
            i++;
          } else {
            break;
          }
        }
      }
      out += stripStrings ? "''" : lit;
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          out += stripStrings ? `${tag}${tag}` : sql.slice(i, endIdx + tag.length);
          i = endIdx + tag.length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const qualifiedOrClauseRefRe = (qualifiedName: string, clauseOnly = false) => {
  const dot = qualifiedName.indexOf(".");
  if (dot === -1) return new RegExp(`(?:^|[^a-z0-9_."])"?${escapeRe(qualifiedName)}"?(?![a-z0-9_"])`, "i");
  const qSchema = escapeRe(qualifiedName.slice(0, dot));
  const qRel = escapeRe(qualifiedName.slice(dot + 1));
  const qualifiedBare = `"?${qSchema}"?\\s*\\.\\s*"?${qRel}"?(?![a-z0-9_"])`;
  const qualified = `(?:^|[^a-z0-9_."])${qualifiedBare}`;
  const unqualified = `"?${qRel}"?(?![a-z0-9_"])`;
  return clauseOnly
    ? new RegExp(`${qualified}|(?:\\b(?:FROM|JOIN|TABLE)\\b|,)\\s*(?:(?:ONLY\\b|\\()\\s*)*(?:${qualifiedBare}|${unqualified})`, "i")
    : new RegExp(`(?:^|[^a-z0-9_."])(?:"?${qSchema}"?\\s*\\.\\s*)?"?${qRel}"?(?![a-z0-9_"])`, "i");
};
const fnCallRe = (qualifiedName: string) => {
  const dot = qualifiedName.indexOf(".");
  const schema = dot === -1 ? "" : qualifiedName.slice(0, dot);
  const fn = dot === -1 ? qualifiedName : qualifiedName.slice(dot + 1);
  const prefix = schema ? `(?:"?${escapeRe(schema)}"?\\s*\\.\\s*)?` : "";
  return new RegExp(`(?:^|[^a-z0-9_."])(${prefix}"?${escapeRe(fn)}"?)\\s*\\(`, "i");
};

// The taint loop asks about every tainted object in every definition, which came to ten seconds a scan (#13590). Both expressions above match an object's bare name only as
// a whole run of [A-Za-z0-9_], so a text without that word cannot match and the expression is not run on it. The words are cut before lowercasing, so a character that
// lowercases into a letter (U+212A) joins no two words. A name with any other character has a null word and is always tested.
type NameMatcher = { word: string | null; re: RegExp };
const identWords = (...texts: string[]) => new Set(texts.flatMap((t) => t.match(/[A-Za-z0-9_]+/g) ?? []).map((w) => w.toLowerCase()));
const nameMatcher = (qualifiedName: string, re: RegExp): NameMatcher => {
  const bare = qualifiedName.slice(qualifiedName.indexOf(".") + 1);
  return { word: /^[A-Za-z0-9_]+$/.test(bare) ? bare.toLowerCase() : null, re };
};
const mayName = (words: ReadonlySet<string>, m: NameMatcher) => m.word === null || words.has(m.word);

type SealedPolicyInput = {
  t: string;
  rawT?: string | undefined;
  n: string;
  text: string;
  cmd?: string;
  perm?: boolean;
  roles?: readonly string[];
  rawRoles?: readonly string[];
  taintedViewDeps?: readonly string[];
  taintedFnDeps?: readonly string[];
};

function findTaintedViews(views: ReadonlyArray<{ name: string; def: string }>): Set<string> {
  const tainted = new Set<string>();
  for (const v of views) {
    if (
      ACTING_USER_RE.test(v.def) ||
      BRIEFING_HELPER_RE.test(v.def) ||
      CTX_VERIFIED_RE.test(v.def) ||
      RAW_CTX_GUC_RE.test(v.def) ||
      MCP_HELPER_RE.test(v.def)
    ) {
      tainted.add(v.name);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const v of views) {
      if (tainted.has(v.name)) continue;
      for (const tv of tainted) {
        if (qualifiedOrClauseRefRe(tv, true).test(v.def)) {
          tainted.add(v.name);
          changed = true;
          break;
        }
      }
    }
  }
  return tainted;
}

function hasPolicyViewHit(p: SealedPolicyInput, taintedViews?: ReadonlySet<string>): boolean {
  return (
    (p.taintedViewDeps?.length ?? 0) > 0 ||
    (taintedViews ? [...taintedViews].some((v) => qualifiedOrClauseRefRe(v, true).test(p.text)) : false)
  );
}

function isAllowedBriefingPolicy(
  canonTable: string,
  p: SealedPolicyInput,
  briefingAllowedTables?: ReadonlySet<string>,
): boolean {
  return Boolean(briefingAllowedTables?.has(p.rawT ?? canonTable) && p.cmd === "r" && p.perm === false);
}

function hasForbiddenBriefingHelperText(text: string, briefingOk: boolean): boolean {
  const check = (sql: string) => BRIEFING_HELPER_RE.test(briefingOk ? sql.replace(BRIEFING_HELPER_GLOBAL_RE, "") : sql);
  return check(text) || check(stripSqlComments(text));
}

type BriefingLookupViewInput = {
  viewDef: string;
  reloptions: readonly string[] | null;
  taintedViewDeps?: readonly string[] | undefined;
  taintedFnDeps?: readonly string[] | undefined;
  hasActiveOrgBindDep?: boolean | undefined;
  activeKernelSchema?: string | undefined;
};

function isAllowedBriefingLookupView(input: BriefingLookupViewInput): boolean {
  const rawDef = input.viewDef;
  const cleanDef = stripSqlComments(rawDef);
  const hasForbiddenRawOrClean = (re: RegExp) => re.test(rawDef) || re.test(cleanDef);
  if (
    hasForbiddenRawOrClean(ACTING_USER_RE) ||
    hasForbiddenRawOrClean(CTX_VERIFIED_RE) ||
    hasForbiddenRawOrClean(RAW_CTX_GUC_RE) ||
    hasForbiddenRawOrClean(MCP_HELPER_RE) ||
    hasForbiddenRawOrClean(UNICODE_ESCAPE_RE) ||
    hasForbiddenRawOrClean(STD_STRINGS_RE) ||
    hasForbiddenBriefingHelperText(rawDef, true)
  ) {
    return false;
  }
  if ((input.taintedViewDeps?.length ?? 0) > 0) return false;
  const taintedFns = input.taintedFnDeps ?? [];
  if (taintedFns.some((fn) => fn !== "ludy_kernel.ctx_briefing_user_id()")) return false;
  const opts = input.reloptions ?? [];
  if (!opts.includes("security_invoker=true")) return false;
  if (taintedFns.includes("ludy_kernel.ctx_briefing_user_id()") || BRIEFING_HELPER_RE.test(cleanDef)) {
    if (input.hasActiveOrgBindDep !== true) return false;
    if (!taintedFns.includes("ludy_kernel.ctx_briefing_user_id()")) return false;
    const codeOnlyDef = stripSqlComments(rawDef, true);
    const whereIdx = codeOnlyDef.search(/\bWHERE\b/i);
    if (whereIdx === -1) return false;
    const whereDef = codeOnlyDef.slice(whereIdx);
    if (/\bOR\b/i.test(whereDef) || /\bNOT\s*\(/i.test(whereDef)) return false;
    if (!BRIEFING_LOOKUP_ORG_BIND_RE.test(whereDef) || !BRIEFING_HELPER_RE.test(whereDef)) return false;
    if (input.activeKernelSchema) {
      const schemaPrefix = `${escapeRe(input.activeKernelSchema)}\\.`;
      const activeOrgRe = buildBriefingLookupOrgBindRe(escapeRe(input.activeKernelSchema));
      const activeBriefingRe = new RegExp(`(?<![A-Za-z0-9_.]|\\.\\s+)${schemaPrefix}ctx_briefing_user_id\\(\\)`, "i");
      if (!activeOrgRe.test(whereDef) || !activeBriefingRe.test(whereDef)) return false;
    }
  }
  return true;
}

function isTamperedClosedPolicy(
  p: SealedPolicyInput,
  viewHit: boolean,
  entry: { cmd: string; perm: boolean; roles?: readonly string[]; expectedCount: number; allowConversationReply?: boolean },
  closedRe: RegExp,
): boolean {
  const extraFnHit = (p.taintedFnDeps ?? []).some((fn) => fn !== "ludy_kernel.ctx_verified()");
  if (viewHit || extraFnHit) return true;
  if (p.cmd !== undefined && p.cmd !== entry.cmd) return true;
  if (p.perm !== undefined && p.perm !== entry.perm) return true;
  if (p.roles !== undefined && entry.roles !== undefined) {
    const canonRoles = [...p.roles].sort();
    const expectedRoles = [...entry.roles].sort();
    if (canonRoles.length !== expectedRoles.length || canonRoles.some((r, idx) => r !== expectedRoles[idx])) return true;
  }
  if ((p.text.match(closedRe) ?? []).length !== entry.expectedCount) return true;
  let rest = p.text.replace(closedRe, "");
  if (entry.allowConversationReply) {
    if ((rest.match(CONVERSATION_REPLY_PRED) ?? []).length !== 1) return true;
    rest = rest.replace(CONVERSATION_REPLY_PRED, "").replace(/\bOR\b/g, "");
  }
  if (
    ACTING_USER_RE.test(rest) ||
    BRIEFING_HELPER_RE.test(rest) ||
    CTX_VERIFIED_RE.test(rest) ||
    RAW_CTX_GUC_RE.test(rest) ||
    MEMBER_LITERAL_RE.test(rest)
  ) {
    return true;
  }
  return !/^[\s()]*$/.test(rest);
}

// The policies of {t, n, text} that the net flags: those that read ctx_acting_user_id, ctx_verified (outside the exact-name allowlists),
// ctx_briefing_user_id (unless restrictive FOR SELECT on an allowlisted briefing table when ctx_briefing_user_id exists),
// raw current_setting(...) on the sealed-context GUC, tainted views, or non-standard tainted helper functions.
function readsSealedMember(
  policies: ReadonlyArray<SealedPolicyInput>,
  taintedViews?: ReadonlySet<string>,
  briefingAllowedTables?: ReadonlySet<string>,
): Array<{ t: string; n: string }> {
  return policies
    .filter((p) => {
      const viewHit = hasPolicyViewHit(p, taintedViews);
      const canonT = p.t;
      const briefingOk = isAllowedBriefingPolicy(canonT, p, briefingAllowedTables);
      const allow = ALL_COMPANY_READ_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
      if (allow) {
        const extraFnHit = (p.taintedFnDeps ?? []).some(
          (fn) =>
            fn !== "ludy_kernel.ctx_verified()" &&
            !(briefingOk && fn === "ludy_kernel.ctx_briefing_user_id()"),
        );
        if (viewHit || extraFnHit) return true;
        if (p.cmd !== undefined && p.cmd !== "r") return true;
        if (p.perm !== undefined && p.perm !== false) return true;
        // Exactly one read of the sealed context in the whole text, and it is the allowed comparison; nothing else of the net's match survives once the allowance is set aside.
        if ((p.text.match(CTX_VERIFIED_GLOBAL_RE) ?? []).length !== 1 || (p.text.match(KIND_COMPARE) ?? []).length !== 1) return true;
        let rest = p.text.replace(KIND_COMPARE, "");
        if (allow.allowRoleList) rest = rest.replace(ROLE_LIST, "");
        return (
          ACTING_USER_RE.test(rest) ||
          hasForbiddenBriefingHelperText(rest, briefingOk) ||
          CTX_VERIFIED_RE.test(rest) ||
          RAW_CTX_GUC_RE.test(rest) ||
          MEMBER_LITERAL_RE.test(rest)
        );
      }
      const closedAllow = ALL_MCP_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
      if (closedAllow) return isTamperedClosedPolicy(p, viewHit, closedAllow, MCP_PREFIX_CLOSED);
      const briefingClosedAllow = ALL_BRIEFING_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
      if (briefingClosedAllow) return isTamperedClosedPolicy(p, viewHit, briefingClosedAllow, BRIEFING_SEALED_CLOSED);
      const memberVyClosedAllow = ALL_MEMBER_VY_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
      if (memberVyClosedAllow) return isTamperedClosedPolicy(p, viewHit, memberVyClosedAllow, MEMBER_VY_SEALED_CLOSED);
      const fnHit = (p.taintedFnDeps ?? []).some((fn) => !(briefingOk && fn === "ludy_kernel.ctx_briefing_user_id()"));
      return (
        viewHit ||
        fnHit ||
        ACTING_USER_RE.test(p.text) ||
        hasForbiddenBriefingHelperText(p.text, briefingOk) ||
        CTX_VERIFIED_RE.test(p.text) ||
        RAW_CTX_GUC_RE.test(p.text)
      );
    })
    .map(({ t, n }) => ({ t, n }));
}

// Separately checks for forbidden sealed-context reads even when a policy is permitted to call ctx_acting_user_id (#5073).
function hasForbiddenSealedRead(
  p: SealedPolicyInput,
  expectedMemberPolicyKeys: ReadonlySet<string>,
  taintedViews?: ReadonlySet<string>,
  briefingAllowedTables?: ReadonlySet<string>,
): boolean {
  const viewHit = hasPolicyViewHit(p, taintedViews);
  const canonT = p.t;
  const isMemberPolicy = expectedMemberPolicyKeys.has(`${canonT}.${p.n}`);
  const briefingOk = isAllowedBriefingPolicy(canonT, p, briefingAllowedTables);
  const allow = ALL_COMPANY_READ_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
  if (allow) {
    const extraFnHit = (p.taintedFnDeps ?? []).some((fn) => {
      if (briefingOk && fn === "ludy_kernel.ctx_briefing_user_id()") return false;
      return fn !== "ludy_kernel.ctx_verified()" && !(isMemberPolicy && fn === "ludy_kernel.ctx_acting_user_id()");
    });
    if (viewHit || extraFnHit) return true;
    if (p.cmd !== undefined && p.cmd !== "r") return true;
    if (p.perm !== undefined && p.perm !== false) return true;
    if ((p.text.match(CTX_VERIFIED_GLOBAL_RE) ?? []).length !== 1 || (p.text.match(KIND_COMPARE) ?? []).length !== 1) return true;
    let rest = p.text.replace(KIND_COMPARE, "");
    if (allow.allowRoleList) rest = rest.replace(ROLE_LIST, "");
    return (
      CTX_VERIFIED_RE.test(rest) ||
      RAW_CTX_GUC_RE.test(rest) ||
      MEMBER_LITERAL_RE.test(rest) ||
      hasForbiddenBriefingHelperText(rest, briefingOk) ||
      (!isMemberPolicy && ACTING_USER_RE.test(rest))
    );
  }
  const closedAllow = ALL_MCP_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
  if (closedAllow) return isTamperedClosedPolicy(p, viewHit, closedAllow, MCP_PREFIX_CLOSED);
  const briefingClosedAllow = ALL_BRIEFING_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
  if (briefingClosedAllow) return isTamperedClosedPolicy(p, viewHit, briefingClosedAllow, BRIEFING_SEALED_CLOSED);
  const memberVyClosedAllow = ALL_MEMBER_VY_SEALED_CLOSED_POLICIES.find((entry) => entry.t === canonT && entry.n === p.n);
  if (memberVyClosedAllow) return isTamperedClosedPolicy(p, viewHit, memberVyClosedAllow, MEMBER_VY_SEALED_CLOSED);
  const extraFnHit = (p.taintedFnDeps ?? []).some(
    (fn) =>
      !(isMemberPolicy && fn === "ludy_kernel.ctx_acting_user_id()") &&
      !(briefingOk && fn === "ludy_kernel.ctx_briefing_user_id()"),
  );
  return (
    viewHit ||
    extraFnHit ||
    CTX_VERIFIED_RE.test(p.text) ||
    RAW_CTX_GUC_RE.test(p.text) ||
    hasForbiddenBriefingHelperText(p.text, briefingOk) ||
    (!isMemberPolicy && ACTING_USER_RE.test(p.text))
  );
}

type ScannedPolicy = SealedPolicyInput & {
  rawT: string;
  rawText: string;
  cmd: string;
  perm: boolean;
  roles: string[];
  rawRoles: string[];
};

async function scanPolicyContextReads(
  c: pg.Client,
  ids?: DbIdentifiers,
): Promise<{
  policies: ScannedPolicy[];
  readers: string[];
  sealReaders: string[];
  taintedViews: string[];
  taintedViewRawNames: string[];
  scannedViews: Array<{
    name: string;
    rawName: string;
    isTainted: boolean;
    def: string;
    hasActiveOrgBindDep: boolean;
    taintedViewDeps: string[];
    taintedFnDeps: string[];
  }>;
}> {
  const activeKernelSchema = ids ? ids.schema("kernel") : "ludy_kernel";

  const [policyRes, viewRes, viewDepRes, polDepRes, procRes, mcpCatalogRes] = await Promise.all([
    rawQuery<{ oid: string; t: string; n: string; cmd: string; perm: boolean; roles: string[] | null; text: string }>(
      c,
      `SELECT p.oid::text AS oid, n.nspname || '.' || r.relname AS t, p.polname::text AS n, p.polcmd::text AS cmd, p.polpermissive AS perm,
              ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles,
              coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '') AS text
       FROM pg_catalog.pg_policy p
       JOIN pg_catalog.pg_class r ON r.oid = p.polrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
       ORDER BY 2, 3`,
    ),
    rawQuery<{ oid: string; name: string; def: string }>(
      c,
      `SELECT v.oid::text AS oid, n.nspname || '.' || v.relname AS name, pg_catalog.pg_get_viewdef(v.oid) AS def
       FROM pg_catalog.pg_class v
       JOIN pg_catalog.pg_namespace n ON n.oid = v.relnamespace
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND v.relkind IN ('v', 'm')
       ORDER BY 2`,
    ),
    rawQuery<{ view_oid: string; refclass: string; ref_oid: string }>(
      c,
      `SELECT DISTINCT rw.ev_class::text AS view_oid,
              CASE WHEN d.refclassid = 'pg_catalog.pg_class'::regclass THEN 'pg_class' ELSE 'pg_proc' END AS refclass,
              d.refobjid::text AS ref_oid
       FROM pg_catalog.pg_rewrite rw
       JOIN pg_catalog.pg_class v ON v.oid = rw.ev_class
       JOIN pg_catalog.pg_namespace n ON n.oid = v.relnamespace
       JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = rw.oid
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND v.relkind IN ('v', 'm')
         AND d.refclassid IN ('pg_catalog.pg_class'::regclass, 'pg_catalog.pg_proc'::regclass)
         AND NOT (d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = rw.ev_class)`,
    ),
    rawQuery<{ pol_oid: string; refclass: string; ref_oid: string }>(
      c,
      `SELECT DISTINCT p.oid::text AS pol_oid,
              CASE WHEN d.refclassid = 'pg_catalog.pg_class'::regclass THEN 'pg_class' ELSE 'pg_proc' END AS refclass,
              d.refobjid::text AS ref_oid
       FROM pg_catalog.pg_policy p
       JOIN pg_catalog.pg_class r ON r.oid = p.polrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
       JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
         AND d.refclassid IN ('pg_catalog.pg_class'::regclass, 'pg_catalog.pg_proc'::regclass)
         AND NOT (d.refclassid = 'pg_catalog.pg_class'::regclass AND d.refobjid = p.polrelid)`,
    ),
    // pg_get_functiondef covers a BEGIN ATOMIC body, whose prosrc is empty; prosqlbody IS NULL functions expose their inner body in prosrc without the outer AS $function$ wrapper.
    rawQuery<{ oid: string; name: string; sig: string; def: string; body: string }>(
      c,
      `SELECT p.oid::text AS oid, n.nspname || '.' || p.proname AS name,
              CASE WHEN pg_catalog.split_part(p.oid::regprocedure::text, '(', 1) LIKE '%.%'
                   THEN p.oid::regprocedure::text
                   ELSE n.nspname || '.' || p.oid::regprocedure::text END AS sig,
              pg_catalog.pg_get_functiondef(p.oid) AS def,
              CASE WHEN p.prosqlbody IS NULL THEN coalesce(p.prosrc, '')
                   ELSE pg_catalog.pg_get_functiondef(p.oid) END AS body
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND p.prokind IN ('f', 'p')
       ORDER BY 3`,
    ),
    // The tables a member-bound MCP grant may read (#7647 step 0): empty today, filled by the migration of each private tool. Read here so a read policy on one of them may read the sealed member.
    rawQuery<{ table_name: string }>(c, `SELECT table_name FROM ${activeKernelSchema}.mcp_member_table ORDER BY 1`),
  ]);
  const mcpCatalogTables = new Set(mcpCatalogRes.rows.map((r) => r.table_name));

  const isStandardCtx = (sig: string) =>
    sig.startsWith(`${activeKernelSchema}.`) && STANDARD_CTX_ACCESSORS.has(sig.slice(activeKernelSchema.length + 1));
  const isAllowedMcpHelperForPolicy = (sig: string, canonTable: string, policyName: string, cmd?: string) => {
    // A read policy of a table the member catalog lists may read the sealed member, directly or through a helper named `is_mcp_member_*` (#7647 step 0; the catalog is data a migration fills, so the
    // first private tool changes no test). Write policies and tables outside the catalog are not let in; the two mail tables stay pinned by name below.
    if (cmd === "r" && mcpCatalogTables.has(canonTable) && (/(^|\.)ctx_mcp_member_id\(\)$/.test(sig) || /\.is_mcp_member_[a-z0-9_]*\(/.test(sig))) return true;
    if (!sig.startsWith(`${activeKernelSchema}.`)) return false;
    const allowed = PINNED_MCP_HELPER_POLICIES[sig.slice(activeKernelSchema.length + 1)];
    return allowed?.some(([t, n]) => t === canonTable && n === policyName) ?? false;
  };

  const procs = procRes.rows.map((p) => {
    const cleanDef = stripSqlComments(p.body);
    return { ...p, cleanDef, words: identWords(p.def, cleanDef) };
  });
  const viewWords = new Map(viewRes.rows.map((v) => [v.oid, identWords(v.def)]));
  const matchesProc = (p: { def: string; cleanDef: string }, re: RegExp) => re.test(p.def) || re.test(p.cleanDef);
  const procByOid = new Map(procs.map((p) => [p.oid, p]));
  const viewByOid = new Map(viewRes.rows.map((v) => [v.oid, v]));
  const taintedProcs = new Set<string>();
  for (const p of procs) {
    if (isStandardCtx(p.sig)) continue;
    if (
      p.sig === `${activeKernelSchema}.ctx_verified()` ||
      matchesProc(p, ACTING_USER_RE) ||
      matchesProc(p, BRIEFING_HELPER_RE) ||
      matchesProc(p, CTX_VERIFIED_RE) ||
      matchesProc(p, RAW_CTX_GUC_RE) ||
      matchesProc(p, MCP_HELPER_RE) ||
      matchesProc(p, UNICODE_ESCAPE_RE) ||
      matchesProc(p, STD_STRINGS_RE)
    ) {
      taintedProcs.add(p.oid);
    }
  }
  const taintedViewOids = new Set<string>();
  for (const v of viewRes.rows) {
    if (
      ACTING_USER_RE.test(v.def) ||
      BRIEFING_HELPER_RE.test(v.def) ||
      CTX_VERIFIED_RE.test(v.def) ||
      RAW_CTX_GUC_RE.test(v.def) ||
      MCP_HELPER_RE.test(v.def)
    ) {
      taintedViewOids.add(v.oid);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const d of viewDepRes.rows) {
      if (taintedViewOids.has(d.view_oid)) continue;
      if ((d.refclass === "pg_class" && taintedViewOids.has(d.ref_oid)) || (d.refclass === "pg_proc" && taintedProcs.has(d.ref_oid))) {
        taintedViewOids.add(d.view_oid);
        changed = true;
      }
    }
    const taintedFnCalls = [...taintedProcs].map((oid) => procByOid.get(oid)!.name).map((name) => nameMatcher(name, fnCallRe(name)));
    const taintedViewClauses = [...taintedViewOids].map((oid) => viewByOid.get(oid)!.name).map((name) => nameMatcher(name, qualifiedOrClauseRefRe(name, true)));
    for (const v of viewRes.rows) {
      if (taintedViewOids.has(v.oid)) continue;
      const names = (m: NameMatcher) => mayName(viewWords.get(v.oid)!, m) && m.re.test(v.def);
      if (taintedViewClauses.some(names) || taintedFnCalls.some(names)) {
        taintedViewOids.add(v.oid);
        changed = true;
      }
    }
    for (const p of procs) {
      if (isStandardCtx(p.sig) || taintedProcs.has(p.oid)) continue;
      const names = (m: NameMatcher) => mayName(p.words, m) && matchesProc(p, m.re);
      if (taintedFnCalls.some(names) || taintedViewClauses.some(names)) {
        taintedProcs.add(p.oid);
        changed = true;
      }
    }
  }

  const depsByPolicy = new Map<string, Array<{ refclass: string; ref_oid: string }>>();
  for (const d of polDepRes.rows) {
    const list = depsByPolicy.get(d.pol_oid) ?? [];
    list.push(d);
    depsByPolicy.set(d.pol_oid, list);
  }
  const depsByView = new Map<string, Array<{ refclass: string; ref_oid: string }>>();
  for (const d of viewDepRes.rows) {
    const list = depsByView.get(d.view_oid) ?? [];
    list.push(d);
    depsByView.set(d.view_oid, list);
  }
  const mapTaintedProc = (proc: { sig: string }) => {
    if (proc.sig === `${activeKernelSchema}.ctx_verified()`) return "ludy_kernel.ctx_verified()";
    if (proc.sig === `${activeKernelSchema}.ctx_acting_user_id()`) return "ludy_kernel.ctx_acting_user_id()";
    if (proc.sig === `${activeKernelSchema}.ctx_briefing_user_id()`) return "ludy_kernel.ctx_briefing_user_id()";
    if (
      proc.sig === "crove_kernel.ctx_verified()" ||
      proc.sig === "crove_kernel.ctx_acting_user_id()" ||
      proc.sig === "crove_kernel.ctx_briefing_user_id()" ||
      proc.sig === "ludy_kernel.ctx_verified()" ||
      proc.sig === "ludy_kernel.ctx_acting_user_id()" ||
      proc.sig === "ludy_kernel.ctx_briefing_user_id()"
    ) {
      return `nonkernel:${proc.sig}`;
    }
    return proc.sig;
  };

  const policies: ScannedPolicy[] = policyRes.rows.map((pol) => {
    const canonTable = pol.t;
    const deps = depsByPolicy.get(pol.oid) ?? [];
    const taintedViewDeps = deps
      .filter((d) => d.refclass === "pg_class" && taintedViewOids.has(d.ref_oid))
      .map((d) => viewByOid.get(d.ref_oid)!.name);
    const taintedFnDeps = deps
      .filter((d) => {
        if (d.refclass !== "pg_proc" || !taintedProcs.has(d.ref_oid)) return false;
        const proc = procByOid.get(d.ref_oid)!;
        return !isAllowedMcpHelperForPolicy(proc.sig, canonTable, pol.n, pol.cmd);
      })
      .map((d) => mapTaintedProc(procByOid.get(d.ref_oid)!));
    const rawRoles = [...(pol.roles ?? [])].sort();
    return {
      t: canonTable,
      rawT: pol.t,
      n: pol.n,
      cmd: pol.cmd,
      perm: pol.perm,
      roles: rawRoles,
      rawRoles,
      text: pol.text,
      rawText: pol.text,
      taintedViewDeps,
      taintedFnDeps,
    };
  });

  const scannedViews = viewRes.rows.map((v) => {
    const deps = depsByView.get(v.oid) ?? [];
    return {
      name: v.name,
      rawName: v.name,
      isTainted: taintedViewOids.has(v.oid),
      def: v.def,
      hasActiveOrgBindDep: deps.some(
        (d) => d.refclass === "pg_proc" && procByOid.get(d.ref_oid)?.sig === `${activeKernelSchema}.ctx_org_id()`,
      ),
      taintedViewDeps: deps
        .filter((d) => d.refclass === "pg_class" && taintedViewOids.has(d.ref_oid))
        .map((d) => viewByOid.get(d.ref_oid)!.name),
      taintedFnDeps: deps
        .filter((d) => d.refclass === "pg_proc" && taintedProcs.has(d.ref_oid))
        .map((d) => mapTaintedProc(procByOid.get(d.ref_oid)!)),
    };
  });

  const readers = procs
    .filter((p) => p.sig !== `${activeKernelSchema}.ctx_acting_user_id()` && matchesProc(p, ACTING_USER_RE))
    .map((p) => p.sig)
    .sort();
  const sealReaders = procs
    .filter((p) => matchesProc(p, /(->>?|#>>?)\s*'\{?member\}?'/i))
    .map((p) => p.sig)
    .sort();

  return {
    policies,
    readers,
    sealReaders,
    taintedViews: [...taintedViewOids].map((oid) => viewByOid.get(oid)!.name).sort(),
    taintedViewRawNames: scannedViews
      .filter((v) => v.isTainted)
      .map((v) => v.rawName)
      .sort(),
    scannedViews,
  };
}
// Core catalog tables required unconditionally; the five opt-in Meetings read tables are admitted conditionally when present (#5073).
// Notes and memory stay pinned unconditionally; party and CRM tables are never admitted to member_vy_table.
const CORE_CATALOG: Record<string, string> = {
  "ludy_kernel.ai_run": "write",
  "ludy_kernel.member_vy_memory": "read",
  "ludy_kernel.member_vy_result": "write",
  "ludy_notes.note": "read",
};
const CATALOG: Record<string, string> = {
  ...CORE_CATALOG,
  ...Object.fromEntries(
    Object.entries(OPT_IN_MEETINGS_CATALOG).map(([table, entry]) => [table, entry.mode]),
  ),
};
// Guarded tables that carry their own narrow rule, and the exempt ones: each pinned by name below, not by the enumeration.
const NARROW = [
  "ludy_kernel.agent_wakeup",
  "ludy_kernel.audit_event",
  "ludy_kernel.idempotency_key",
  "ludy_kernel.outbox_pending",
];
// Every schema but the system ones, and functions and procedures both: a definer in any schema can seal or read a context.
// The key rotation, the re-entry guard, the MAC, the verifier and the writer: the whole of the machinery, each with its reason to touch the seal.
const SEAL_TOUCHERS = [
  "ludy_kernel.context_key_rotate()",
  "ludy_kernel.context_reentry_guard()",
  "ludy_kernel.ctx_mac(text)",
  "ludy_kernel.ctx_verified()",
  "ludy_kernel.ctx_write(jsonb)",
];
const HASH = "a".repeat(64);
const NON_SYSTEM =
  "s.nspname NOT LIKE 'pg\\_%' AND s.nspname <> 'information_schema'";

suite("Vy in member mode, stage B invariants (ADR-0049, #2756)", () => {
  const dbName = `ludy_test_member_vy_bg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = "";
  let dbIds: DbIdentifiers | undefined;
  let appUrl = "";
  let workerUrl = "";
  const pools: pg.Pool[] = [];
  let orgId = "";
  let otherOrg = "";
  let branch = "";
  const users = { owner: "", vyUser: "", other: "", viewer: "", limited: "", sysUser: "" };
  let orgChart = { agentId: "", runId: "" };
  const vyAgent: Record<string, string> = {};
  const has = { entry: false, catalog: false, kind: false, notes: false };
  let hasSystemFeature = false;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  async function inContext<T>(
    url: string,
    enter: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
    commit = false,
  ): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query("BEGIN");
      await enter(c);
      const out = await fn(c);
      if (commit) await c.query("COMMIT");
      return out;
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.end();
    }
  }
  const outcome = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: { code?: string; message: string }) => ({
        ok: false as const,
        code: error.code ?? "",
        message: error.message,
      }),
    );
  const asUser = (userId: string) => ({
    type: "user" as const,
    userId,
    aal: "aal1" as const,
  });
  const userEnter =
    (userId: string, org = orgId) =>
    (c: pg.Client) =>
      c.query("SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)", [
        org,
        contextToken(userId, org),
      ]);
  const systemEnter = (c: pg.Client) =>
    c.query("SELECT ludy_kernel.enter_system_context($1::uuid)", [orgId]);
  const agentEnter = (c: pg.Client) =>
    c.query(
      "SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)",
      [orgId, orgChart.agentId, orgChart.runId],
    );
  const memberEnter =
    (agentId: string, runId: string, org = orgId) =>
    (c: pg.Client) =>
      c.query(
        "SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)",
        [org, agentId, runId],
      );
  const sealOf = async (c: pg.Client) =>
    JSON.parse(
      (
        await c.query<{ ctx: string }>(
          "SELECT current_setting('ludy.ctx') AS ctx",
        )
      ).rows[0]?.ctx as string,
    ) as Record<string, unknown>;
  const acting = (url: string, enter: (c: pg.Client) => Promise<unknown>) =>
    inContext(
      url,
      enter,
      async (c) =>
        (
          await c.query<{ u: string | null }>(
            "SELECT ludy_kernel.ctx_acting_user_id() AS u",
          )
        ).rows[0]?.u ?? null,
    );

  // A member's own Vy agent (once) and a fresh running run for it, made in the member's own context and committed so the worker
  // can enter it. A fresh run per case: an earlier case that cancelled or finished a run never makes a later one pass or fail.
  async function ensureAgent(who: keyof typeof users) {
    if (vyAgent[who]) return vyAgent[who] as string;
    const agentId = randomUUID();
    await inContext(
      appUrl,
      userEnter(users[who]),
      (c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by) VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
          [orgId, agentId, users[who]],
        ),
      true,
    );
    vyAgent[who] = agentId;
    return agentId;
  }
  async function liveRun(who: keyof typeof users) {
    const agentId = await ensureAgent(who);
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now() WHERE org_id = $1 AND agent_id = $2 AND status = 'running'`,
        [orgId, agentId],
      ),
    );
    const runId = randomUUID();
    await inContext(
      appUrl,
      userEnter(users[who]),
      (c) =>
        c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at${FEAT.cols}) VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes'${FEAT.vals})`,
          [orgId, runId, agentId],
        ),
      true,
    );
    return { agentId, runId };
  }
  // The result row of a run, inserted as the superuser with its triggers on, for the member the run belongs to.
  const addResult = (runId: string, member: string, status = "running", subjectId: string = randomUUID()) =>
    admin(async (c) => {
      const id = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
         VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, $6, CASE WHEN $6 = 'ready' THEN 'x' END, true, true, now() + interval '30 minutes')`,
        [orgId, id, member, runId, subjectId, status],
      );
      return id;
    });
  const asVy = async <T>(
    who: keyof typeof users,
    fn: (c: pg.Client, run: { agentId: string; runId: string }) => Promise<T>,
  ) => {
    const run = await liveRun(who);
    return inContext(workerUrl, memberEnter(run.agentId, run.runId), (c) =>
      fn(c, run),
    );
  };
  const entry = async (who: keyof typeof users) => {
    const run = await liveRun(who);
    return outcome(
      inContext(
        workerUrl,
        memberEnter(run.agentId, run.runId),
        async () => "entered",
      ),
    );
  };

  const readCatalogTables = async () =>
    (
      await admin((c) =>
        c.query<{ table_name: string; mode: string }>(
          "SELECT table_name, mode FROM ludy_kernel.member_vy_table ORDER BY 1",
        ),
      )
    ).rows;

  const expectedMemberPolicies = async () => {
    const catalog = await readCatalogTables();
    const meetingsPolicies = catalog
      .map((r) => OPT_IN_MEETINGS_CATALOG[r.table_name]?.policy)
      .filter((p): p is readonly [string, string, string, boolean] => Boolean(p));
    return [
      ...CORE_POLICIES,
      ...(hasSystemFeature ? RESULT_SPLIT_POLICIES : [RESULT_LEGACY_POLICY]),
      ...meetingsPolicies,
    ];
  };

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    FEAT = await admin((c) => aiRunFeature(c));
    await setActiveRolePasswords(adminUrl, {
      ludy_app: "test-app-pw",
      ludy_worker: "test-worker-pw",
    }, dbIds);
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = login("ludy_app", "test-app-pw");
    workerUrl = login("ludy_worker", "test-worker-pw");
    const runtimeFor = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      const db = createDb(pool);
      return {
        db,
        runtime: new Runtime(db, { manifests: TEST_MANIFESTS }).register({
          commands: [...kernelCommands, ...financeCommands],
          queries: [
            ...kernelQueries({ inboundDomain: "in.test" }),
            ...financeQueries,
          ],
        }),
      };
    };
    const api = runtimeFor(appUrl);
    const worker = runtimeFor(workerUrl).runtime;
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(api.db, {
        issuer: "member-vy-bg",
        subject: key,
        email: `${key}@member-vy-bg.test`,
        name: null,
      });
    }
    orgId = (await createOrg(api.runtime, asUser(users.owner), "Vy nền")).orgId;
    otherOrg = (
      await createOrg(api.runtime, asUser(users.other), "Công ty khác")
    ).orgId;
    await admin(async (c) => {
      branch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`,
          [orgId, users.owner],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member'), ($1, $6, 'member')`,
        [orgId, users.vyUser, users.other, users.viewer, users.limited, users.sysUser],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, users.limited, branch, users.owner],
      );
      const found = await c.query<{ r: string; w: boolean }>(`
        SELECT 'entry' AS r, to_regprocedure('ludy_kernel.enter_member_vy_context(uuid,uuid,uuid)') IS NOT NULL AS w
        UNION ALL SELECT 'catalog', to_regclass('ludy_kernel.member_vy_table') IS NOT NULL
        UNION ALL SELECT 'kind', EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'ludy_kernel.agent'::regclass AND attname = 'kind' AND NOT attisdropped)
        UNION ALL SELECT 'notes', to_regclass('ludy_notes.note') IS NOT NULL`);
      for (const row of found.rows) has[row.r as keyof typeof has] = row.w;
      hasSystemFeature =
        (
          await c.query<{ w: boolean }>(
            "SELECT to_regclass('ludy_kernel.member_vy_system_feature') IS NOT NULL AS w",
          )
        ).rows[0]?.w === true;
    });
    const installed = await api.runtime.execute<{
      agentId: string;
      positionId: string;
    }>(
      "kernel.agent.template.install",
      { templateKey: "finance.chief_accountant", reportsTo: null },
      {
        actor: {
          type: "user",
          userId: users.owner,
          aal: "aal2",
          sessionId: randomUUID(),
          mfaAt: Math.floor(Date.now() / 1000),
        },
        orgId,
      },
    );
    await api.runtime.execute(
      "kernel.task.create",
      { title: "Việc thử", assigneePositionId: installed.positionId },
      { actor: asUser(users.owner), orgId },
    );
    const started = await worker.execute<{ runId: string | null }>(
      "kernel.agent.run.start",
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId },
    );
    orgChart = { agentId: installed.agentId, runId: started.runId as string };
    if (has.notes) {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body, tags) VALUES
           ($1, $2, $3, 'private', 'Của tôi', 'riêng của thành viên', '{}'), ($1, $4, $5, 'private', 'Của người khác', 'riêng của người khác', '{}'),
           ($1, $6, $5, 'org', 'Chung', 'chia sẻ cho cả tổ chức', '{}')`,
          [
            orgId,
            randomUUID(),
            users.vyUser,
            randomUUID(),
            users.other,
            randomUUID(),
          ],
        ),
      );
    }
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // The context of a member-bound MCP grant (ADR-0051, design note on #2975 slice 3) adds one writer of the sealed context and one reader of the sealed member, each its own kind, and the
  // context of a company MCP grant (slice 3e) adds one more writer (it seals no member and has no catalog, so no reader), and the write context of the one MCP write command (#3227, step 3)
  // one more writer: they are accepted here once they exist, and only these names (`enter_mcp_member_context`, `ctx_mcp_member_id`, `enter_mcp_company_context` with its core, and
  // `enter_mcp_company_draft_context`, pinned in its own case below); another writer or reader still fails the exact sets below.
  const mcpMemberObjects = async () => {
    const found = await admin((c) =>
      c.query<{ entry: boolean; helper: boolean; company: boolean; core: boolean; draft: boolean; proposal: boolean; write: boolean }>(
        `SELECT to_regprocedure('ludy_kernel.enter_mcp_member_context(uuid,uuid)') IS NOT NULL AS entry, to_regprocedure('ludy_kernel.ctx_mcp_member_id()') IS NOT NULL AS helper,
                to_regprocedure('ludy_kernel.enter_mcp_company_context(uuid,uuid)') IS NOT NULL AS company,
                to_regprocedure('ludy_kernel.seal_mcp_company_context(uuid,uuid)') IS NOT NULL AS core,
                to_regprocedure('ludy_kernel.enter_mcp_company_draft_context(uuid,uuid)') IS NOT NULL AS draft,
                to_regprocedure('ludy_kernel.enter_mcp_company_proposal_context(uuid,uuid,text)') IS NOT NULL AS proposal,
                to_regprocedure('ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)') IS NOT NULL AS write`,
      ),
    );
    const row = found.rows[0];
    // The company context has one sealing function: its entry until step S5 (#2967, #2969) splits it, then the private core `seal_mcp_company_context`, which the API's entry and the
    // worker's wake entry only call. Either way exactly one function of the company kind calls ctx_write; the two entries that call the core never do (pinned in mcp-company-context.db.test.ts).
    return {
      entry: [
        ...(row?.entry ? ['ludy_kernel.enter_mcp_member_context(uuid,uuid)'] : []),
        ...(row?.core ? ['ludy_kernel.seal_mcp_company_context(uuid,uuid)'] : row?.company ? ['ludy_kernel.enter_mcp_company_context(uuid,uuid)'] : []),
        // The write context of the one MCP write command (#3227, step 3, owner decision 2026-11-14): one more writer of the seal, its own kind (`mcp_company_draft`), accepted once it exists.
        ...(row?.draft ? ['ludy_kernel.enter_mcp_company_draft_context(uuid,uuid)'] : []),
        // The sealed context in which an MCP call to an R2 or R3 command becomes a proposal (#3858 slice d, ADR-0051 decision 10, owner decision 2026-11-18/19): one more writer of the seal, its own kind
        // (`mcp_company_proposal`), accepted once it exists and pinned in its own case below.
        ...(row?.proposal ? ['ludy_kernel.enter_mcp_company_proposal_context(uuid,uuid,text)'] : []),
        // The sealed write contexts of the Engage coworkers (E2, #3861, ADR-0051 decisions 10 and 11): one more writer of the seal for the two line scopes, kinds `mcp_engage_write` and `mcp_ads_draft`,
        // accepted once it exists and pinned in test/invariant/mcp-engage-write.db.test.ts.
        ...(row?.write ? ['ludy_kernel.enter_mcp_company_write_context(uuid,uuid,text)'] : []),
      ],
      helper: row?.helper ? ['ludy_kernel.ctx_mcp_member_id()'] : [],
    };
  };

  // #5080 / #5073 (ADR-0049 O1, step 0b): member_briefing context primitives land in Slice A after this invariant prerequisite.
  const briefingObjects = async (
    preScan?: Awaited<ReturnType<typeof scanPolicyContextReads>>,
    client?: pg.Client,
  ): Promise<{
    entry: string[];
    helper: string[];
    hasCatalog: boolean;
    catalogTables: string[];
    allowedTables: Set<string>;
    allowedRawTables: Set<string>;
    allowedLookupViews: string[];
    allowedLookupRawViews: string[];
  }> => {
    const runQuery = <T>(fn: (c: pg.Client) => Promise<T>) => (client ? fn(client) : admin(fn));
    const activeKernelSchema = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    const activeTable = (name: string) => (dbIds ? dbIds.table(name) : name);
    const [found, catalogClassRes] = await Promise.all([
      runQuery((c) =>
        c.query<{ entry: boolean; helper: boolean; catalog: boolean }>(
          `SELECT to_regprocedure('ludy_kernel.enter_member_briefing_context(uuid,uuid,uuid)') IS NOT NULL AS entry,
                  to_regprocedure('ludy_kernel.ctx_briefing_user_id()') IS NOT NULL AS helper,
                  to_regclass('ludy_kernel.member_briefing_table') IS NOT NULL AS catalog`,
        ),
      ),
      runQuery((c) =>
        rawQuery<{ name: string }>(
          c,
          `SELECT n.nspname || '.' || c.relname AS name
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
             AND c.relname = 'member_briefing_table'
           ORDER BY 1`,
        ),
      ),
    ]);
    const row = found.rows[0];
    const catalogTables = catalogClassRes.rows.map((r) => r.name);
    const allowedTables = new Set<string>();
    const allowedRawTables = new Set<string>();
    const allowedLookupViews: string[] = [];
    const allowedLookupRawViews: string[] = [];
    if (row?.helper) {
      expect(row.catalog, "member_briefing_table must exist whenever ctx_briefing_user_id exists").toBe(true);
      if (row.catalog) {
        const catalogRows = await runQuery((c) =>
          rawQuery<{ table_name: string; mode: string }>(
            c,
            `SELECT table_name, mode FROM ${activeKernelSchema}.member_briefing_table ORDER BY 1`,
          ),
        );
        const meetingsCatalog = new Set<string>();
        const lookupEntries: Array<{ raw: string; canon: string }> = [];
        for (const cat of catalogRows.rows) {
          expect(cat.mode, `member_briefing_table(${cat.table_name}) mode must be 'read'`).toBe("read");
          const canon = cat.table_name;
          expect(
            cat.table_name,
            `member_briefing_table(${cat.table_name}) must name the active schema`,
          ).toBe(activeTable(canon));
          expect(BRIEFING_FORBIDDEN_TABLES.has(canon), `${canon} is forbidden in member_briefing_table`).toBe(false);
          expect(
            BRIEFING_FORBIDDEN_PREFIXES.some((prefix) => canon.startsWith(prefix)),
            `${canon} matches forbidden prefix in member_briefing_table`,
          ).toBe(false);
          if (canon.startsWith("ludy_meetings.")) {
            expect(
              BRIEFING_ALLOWLISTED_TABLES.has(canon),
              `unexpected ludy_meetings table ${canon} in member_briefing_table`,
            ).toBe(true);
            meetingsCatalog.add(canon);
          } else {
            lookupEntries.push({ raw: cat.table_name, canon });
          }
        }
        expect(lookupEntries.length, "at most one narrow lookup table/view in member_briefing_table").toBeLessThanOrEqual(1);
        for (const t of meetingsCatalog) {
          allowedTables.add(t);
          allowedRawTables.add(activeTable(t));
        }
        if (lookupEntries.length === 1) {
          const { raw: activeLookup, canon: lookupCanon } = lookupEntries[0]!;
          const dot = activeLookup.indexOf(".");
          const lookupSchema = activeLookup.slice(0, dot);
          const lookupRel = activeLookup.slice(dot + 1);
          const lookupMeta = await runQuery((c) =>
            rawQuery<{
              relkind: string;
              relrowsecurity: boolean;
              relforcerowsecurity: boolean;
              reloptions: string[] | null;
              view_def: string | null;
              cols: string[];
            }>(
              c,
              `SELECT c.relkind::text, c.relrowsecurity, c.relforcerowsecurity, c.reloptions,
                      CASE WHEN c.relkind IN ('v', 'm') THEN pg_catalog.pg_get_viewdef(c.oid, true) ELSE NULL END AS view_def,
                      ARRAY(SELECT a.attname FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1)::text[] AS cols
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = $1 AND c.relname = $2`,
              [lookupSchema, lookupRel],
            ),
          );
          const meta = lookupMeta.rows[0];
          expect(meta, `cataloged lookup ${activeLookup} (${lookupCanon}) must exist`).toBeDefined();
          expect((meta?.cols ?? []).length, `cataloged lookup ${activeLookup} must expose at least one column`).toBeGreaterThan(0);
          for (const col of meta?.cols ?? []) {
            expect(
              BRIEFING_ALLOWED_LOOKUP_COLUMNS.has(col),
              `cataloged lookup ${activeLookup}.${col} exceeds narrow display-name allowlist`,
            ).toBe(true);
          }
          if (meta?.relkind === "v") {
            const scanResult = preScan ?? (await runQuery((c) => scanPolicyContextReads(c, dbIds)));
            const scannedView = scanResult.scannedViews.find((v) => v.rawName === activeLookup);
            expect(scannedView, `cataloged lookup view ${activeLookup} must appear in scanned views`).toBeDefined();
            if (!scannedView) throw new Error(`cataloged lookup view ${activeLookup} missing from scannedViews`);
            const prettyOk = isAllowedBriefingLookupView({
              viewDef: meta.view_def ?? "",
              reloptions: meta.reloptions,
              taintedViewDeps: scannedView.taintedViewDeps,
              taintedFnDeps: scannedView.taintedFnDeps,
              hasActiveOrgBindDep: scannedView.hasActiveOrgBindDep,
              activeKernelSchema,
            });
            const unprettyOk = isAllowedBriefingLookupView({
              viewDef: scannedView.def,
              reloptions: meta.reloptions,
              taintedViewDeps: scannedView.taintedViewDeps,
              taintedFnDeps: scannedView.taintedFnDeps,
              hasActiveOrgBindDep: scannedView.hasActiveOrgBindDep,
              activeKernelSchema,
            });
            const viewOk = Boolean(meta.view_def && prettyOk && unprettyOk);
            expect(
              viewOk,
              `cataloged lookup view ${activeLookup} must set security_invoker=true, enforce org/briefing binding when using ctx_briefing_user_id, and stay clean of forbidden sealed reads/deps`,
            ).toBe(true);
            if (viewOk) {
              allowedLookupViews.push(lookupCanon);
              allowedLookupRawViews.push(activeLookup);
            }
          } else {
            const isTable = ["r", "p"].includes(meta?.relkind ?? "");
            expect(isTable, `cataloged lookup ${activeLookup} must be a regular/partitioned table or view`).toBe(true);
            expect(meta, `lookup table ${activeLookup} must enable and force RLS`).toMatchObject({
              relrowsecurity: true,
              relforcerowsecurity: true,
            });
            if (isTable && meta?.relrowsecurity && meta?.relforcerowsecurity) {
              allowedTables.add(lookupCanon);
              allowedRawTables.add(activeLookup);
            }
          }
        }
      }
    }
    return {
      entry: row?.entry ? ["ludy_kernel.enter_member_briefing_context(uuid,uuid,uuid)"] : [],
      helper: row?.helper ? ["ludy_kernel.ctx_briefing_user_id()"] : [],
      hasCatalog: row?.catalog === true,
      catalogTables,
      allowedTables,
      allowedRawTables,
      allowedLookupViews: allowedLookupViews.sort(),
      allowedLookupRawViews: allowedLookupRawViews.sort(),
    };
  };

  // ---- Unconditional: nothing here needs a stage B object ----------------------------------------------------------------

  // The presence pin (#2822): what member Vy rests on is there, so none of the cases below can pass by finding nothing to check. These cases once skipped when an
  // object was missing (the file was written before stage A merged); they now run unconditionally, and this one names what is absent.
  it("finds every object the cases below rest on: the member entry, the catalog, the agent kind and the notes table", () => {
    expect(has, "the objects looked up in beforeAll").toEqual({ entry: true, catalog: true, kind: true, notes: true });
  });

  it("pins the functions that write the sealed context, with the member entry among them only when it exists", async () => {
    const { rows } = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
         WHERE ${NON_SYSTEM} AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~* 'ctx_write\\s*\\('
         ORDER BY 1`,
      ),
    );
    // An entry under another name, or a second writer, escapes every other case of this file: the set is exact.
    expect(
      rows.map((r) => r.n).sort(),
      "functions that call ctx_write",
    ).toEqual([...CTX_WRITERS, MEMBER_ENTRY, ...(await mcpMemberObjects()).entry, ...(await briefingObjects()).entry].sort());
  });

  // The write context of the one MCP write command (#3227): accepted above by name only when it exists, so its properties are pinned here, whatever file later creates it: a weaker writer cannot
  // pass the base copy of this suite. The API login alone runs it, its search path is pinned, and what it seals has no user, R1, taint and its own kind.
  it("pins the write context of the MCP draft command when it exists: the API login alone, a pinned search path, no user, R1, tainted, its own kind", async () => {
    const entry = "ludy_kernel.enter_mcp_company_draft_context(uuid,uuid)";
    const found = await admin((c) => c.query<{ ok: boolean }>(`SELECT to_regprocedure('${entry}') IS NOT NULL AS ok`));
    if (found.rows[0]?.ok !== true) return;
    await admin(async (c) => {
      const { rows: logins, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, entry, ["crove_app"], "brand");
      expect(logins.length).toBeGreaterThan(0);
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} execute the draft entry`).toBe(true);
      for (const { rolname, ok, expected } of logins) {
        expect(ok, `${rolname} execute the draft entry`).toBe(expected);
      }
      expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', '${entry}', 'EXECUTE') AS ok`)).rows[0]?.ok).toBe(false);
      const row = (await c.query<{ proconfig: string[] | null; secdef: boolean; def: string }>(`SELECT proconfig, prosecdef AS secdef, pg_get_functiondef(oid) AS def FROM pg_proc WHERE oid = '${entry}'::regprocedure`)).rows[0];
      expect(row?.secdef).toBe(true);
      // The whole setting, as one element: `pg_catalog, pg_temp, public` is another element and fails.
      expect(row?.proconfig, "the draft entry's settings").toEqual(["search_path=pg_catalog, pg_temp"]);
      // The shape it seals, read from its own text: an agent-shaped context with no user, at R1, tainted, of its own kind, naming the grant and the grantor.
      for (const part of [/'actor',\s*'agent'/, /'user',\s*NULL/, /'max_risk',\s*'R1'/, /'tainted',\s*true/, /'kind',\s*'mcp_company_draft'/, /'grantor',\s*v_user/]) {
        expect(row?.def, String(part)).toMatch(part);
      }
      expect(row?.def).not.toMatch(/'max_risk',\s*'R[23]'/);
    });
    // The text checks above are supplementary: a later expression in the same function could override a key, so what it seals is read back from a live entry of a real company grant.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Pin client', 'client.example.com', ARRAY['ludy.read', 'ludy.social.draft'], $5, now(), now() + interval '30 days', $3)`,
        [orgId, grantId, users.owner, `pin-client-${grantId}`, `pin-oauth-${grantId}`],
      ),
    );
    const sealed = await inContext(
      appUrl,
      (c) => c.query("SELECT ludy_kernel.enter_mcp_company_draft_context($1::uuid, $2::uuid)", [orgId, grantId]),
      sealOf,
    );
    expect(sealed, "the sealed context of the draft entry").toMatchObject({
      actor: "agent",
      user: null,
      max_risk: "R1",
      tainted: true,
      kind: "mcp_company_draft",
      grantor: users.owner,
      org: orgId,
      agent: grantId,
    });
  });

  // The sealed context of an MCP proposal (#3858 slice d): accepted above by name only when it exists, so its properties are pinned here whatever file later creates it: a weaker writer cannot pass the
  // base copy of this suite. The API login alone runs it, its search path is pinned, and what it seals has no user, R1, taint and its own kind.
  it("pins the sealed context of an MCP proposal when it exists: the API login alone, a pinned search path, no user, R1, tainted, its own kind", async () => {
    const entry = "ludy_kernel.enter_mcp_company_proposal_context(uuid,uuid,text)";
    const found = await admin((c) => c.query<{ ok: boolean }>(`SELECT to_regprocedure('${entry}') IS NOT NULL AS ok`));
    if (found.rows[0]?.ok !== true) return;
    await admin(async (c) => {
      const { rows: logins, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, entry, ["crove_app"], "brand");
      expect(logins.length).toBeGreaterThan(0);
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} execute the proposal entry`).toBe(true);
      for (const { rolname, ok, expected } of logins) {
        expect(ok, `${rolname} execute the proposal entry`).toBe(expected);
      }
      expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', '${entry}', 'EXECUTE') AS ok`)).rows[0]?.ok).toBe(false);
      const row = (await c.query<{ proconfig: string[] | null; secdef: boolean; def: string }>(`SELECT proconfig, prosecdef AS secdef, pg_get_functiondef(oid) AS def FROM pg_proc WHERE oid = '${entry}'::regprocedure`)).rows[0];
      expect(row?.secdef).toBe(true);
      expect(row?.proconfig, "the proposal entry's settings").toEqual(["search_path=pg_catalog, pg_temp"]);
      for (const part of [/'actor',\s*'agent'/, /'user',\s*NULL/, /'max_risk',\s*'R1'/, /'tainted',\s*true/, /'kind',\s*'mcp_company_proposal'/, /'grantor',\s*v_user/]) {
        expect(row?.def, String(part)).toMatch(part);
      }
      expect(row?.def).not.toMatch(/'max_risk',\s*'R[23]'/);
    });
    // A live entry of a real company grant seals what the text says (a later expression could override a key).
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Pin client', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3)`,
        [orgId, grantId, users.owner, `pin-proposal-client-${grantId}`, `pin-proposal-oauth-${grantId}`],
      ),
    );
    const sealed = await inContext(
      appUrl,
      (c) => c.query("SELECT ludy_kernel.enter_mcp_company_proposal_context($1::uuid, $2::uuid, 'ludy.engage.write')", [orgId, grantId]),
      sealOf,
    );
    expect(sealed, "the sealed context of the proposal entry").toMatchObject({
      actor: "agent",
      user: null,
      max_risk: "R1",
      tainted: true,
      kind: "mcp_company_proposal",
      grantor: users.owner,
      org: orgId,
      agent: grantId,
    });
  });

  async function withSeededBriefingMail<T>(fn: (mailId: string) => Promise<T>): Promise<T> {
    const mailId = randomUUID();
    const meetingsSchema = dbIds ? dbIds.schema("meetings") : "ludy_meetings";
    await admin(async (c) => {
      const emailRow = (
        await c.query<{ email: string }>(
          `SELECT lower(email) AS email FROM ludy_kernel.user_account WHERE id = $1`,
          [users.vyUser],
        )
      ).rows[0];
      if (!emailRow?.email) throw new Error("vyUser email not found");
      const noticeColRes = await c.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'morning_notice'`,
        [meetingsSchema],
      );
      const noticeColsSet = new Set(noticeColRes.rows.map((r) => r.column_name));
      const cols = ["org_id", "user_id", "send_minute", "time_zone", "language"];
      const placeholders = ["$1", "$2", "420", "'Asia/Ho_Chi_Minh'", "'vi'"];
      const updates = ["send_minute = EXCLUDED.send_minute", "time_zone = EXCLUDED.time_zone"];
      const params: unknown[] = [orgId, users.vyUser];
      if (noticeColsSet.has("enabled")) {
        cols.push("enabled");
        params.push(true);
        placeholders.push(`$${params.length}`);
        updates.push("enabled = EXCLUDED.enabled");
      }
      if (noticeColsSet.has("content")) {
        cols.push("content");
        params.push("full");
        placeholders.push(`$${params.length}`);
        updates.push("content = EXCLUDED.content");
      }
      await c.query(
        `INSERT INTO ludy_meetings.morning_notice (${cols.join(", ")})
         VALUES (${placeholders.join(", ")})
         ON CONFLICT (org_id, user_id) DO UPDATE SET ${updates.join(", ")}`,
        params,
      );
      const payload = '{"lang":"vi","org":"Vy nen","path":"/o/vy/meetings","day":"2026-11-27"}';
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at)
         VALUES
           ($1, $2, 'transactional', 'meetings.morning', $3, 'meetings.morning', $4, ludy_kernel.mail_address_hash($4),
            'Daily morning briefing', $5::jsonb, $6, 'queued', NULL, now())`,
        [orgId, mailId, users.vyUser, emailRow.email, payload, `<${mailId}@ludy.test>`],
      );
    });
    try {
      return await fn(mailId);
    } finally {
      await admin(async (c) => {
        await c.query(`DELETE FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`, [orgId, mailId]);
        await c.query(`DELETE FROM ludy_meetings.morning_notice WHERE org_id = $1 AND user_id = $2`, [
          orgId,
          users.vyUser,
        ]);
      });
    }
  }

  it("pins ludy_kernel.enter_member_briefing_context when it exists: worker login alone, pinned search path, no user, R0, tainted, member_briefing kind", async () => {
    const entry = "ludy_kernel.enter_member_briefing_context(uuid,uuid,uuid)";
    const found = await admin((c) => c.query<{ ok: boolean }>(`SELECT to_regprocedure('${entry}') IS NOT NULL AS ok`));
    if (found.rows[0]?.ok !== true) return;
    const activeKernelSchema = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    await admin(async (c) => {
      const entryProcs = await rawQuery<{ sig: string }>(
        c,
        `SELECT CASE WHEN pg_catalog.split_part(p.oid::pg_catalog.regprocedure::text, '(', 1) LIKE '%.%'
                     THEN p.oid::pg_catalog.regprocedure::text
                     ELSE n.nspname || '.' || p.oid::pg_catalog.regprocedure::text END AS sig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
           AND p.proname = 'enter_member_briefing_context'
         ORDER BY 1`,
      );
      expect(
        entryProcs.rows.map((r) => r.sig).sort(),
        "enter_member_briefing_context must be a singleton in the active kernel schema across all non-system schemas",
      ).toEqual([`${activeKernelSchema}.enter_member_briefing_context(uuid,uuid,uuid)`]);
      const { rows: logins, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, entry, ["crove_worker"], "non_system");
      expect(logins.length).toBeGreaterThan(0);
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `active role ${activeAllowed[0]} execute the briefing entry`).toBe(true);
      for (const { rolname, ok, expected } of logins) {
        expect(ok, `${rolname} execute the briefing entry`).toBe(expected);
      }
      expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', '${entry}', 'EXECUTE') AS ok`)).rows[0]?.ok).toBe(false);
      const row = (
        await c.query<{ proconfig: string[] | null; secdef: boolean; def: string }>(
          `SELECT proconfig, prosecdef AS secdef, pg_get_functiondef(oid) AS def FROM pg_proc WHERE oid = '${entry}'::regprocedure`,
        )
      ).rows[0];
      expect(row?.secdef).toBe(true);
      expect(row?.proconfig, "the briefing entry's settings").toEqual(["search_path=pg_catalog, pg_temp"]);
      for (const part of [
        /'actor',\s*'agent'/,
        /'user',\s*NULL/,
        /'max_risk',\s*'R0'/,
        /'tainted',\s*true/,
        /'kind',\s*'member_briefing'/,
        /'member',/,
      ]) {
        expect(row?.def, String(part)).toMatch(part);
      }
      expect(row?.def).not.toMatch(/'max_risk',\s*'R[123]'/);
    });
    await withSeededBriefingMail(async (mailId) => {
      const sealed = await inContext(
        workerUrl,
        (c) =>
          c.query("SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)", [
            orgId,
            users.vyUser,
            mailId,
          ]),
        sealOf,
      );
      expect(sealed, "the sealed context of the briefing entry").toMatchObject({
        actor: "agent",
        user: null,
        max_risk: "R0",
        tainted: true,
        kind: "member_briefing",
        member: users.vyUser,
        org: orgId,
      });
    });
  });

  it("pins ludy_kernel.ctx_briefing_user_id when it exists: invoker stable with pinned search path, parity grants, and answers member_briefing alone", async () => {
    const helper = "ludy_kernel.ctx_briefing_user_id()";
    const found = await admin((c) => c.query<{ ok: boolean }>(`SELECT to_regprocedure('${helper}') IS NOT NULL AS ok`));
    if (found.rows[0]?.ok !== true) return;
    const activeKernelSchema = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    await admin(async (c) => {
      const helperProcs = await rawQuery<{ sig: string }>(
        c,
        `SELECT CASE WHEN pg_catalog.split_part(p.oid::pg_catalog.regprocedure::text, '(', 1) LIKE '%.%'
                     THEN p.oid::pg_catalog.regprocedure::text
                     ELSE n.nspname || '.' || p.oid::pg_catalog.regprocedure::text END AS sig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
           AND p.proname = 'ctx_briefing_user_id'
         ORDER BY 1`,
      );
      expect(
        helperProcs.rows.map((r) => r.sig).sort(),
        "ctx_briefing_user_id must be a singleton in the active kernel schema across all non-system schemas",
      ).toEqual([`${activeKernelSchema}.ctx_briefing_user_id()`]);
      const row = (
        await c.query<{ proconfig: string[] | null; secdef: boolean; provolatile: string; def: string }>(
          `SELECT proconfig, prosecdef AS secdef, provolatile::text AS provolatile, pg_get_functiondef(oid) AS def
           FROM pg_proc WHERE oid = '${helper}'::regprocedure`,
        )
      ).rows[0];
      expect(row?.secdef, "ctx_briefing_user_id must not be SECURITY DEFINER").toBe(false);
      expect(row?.provolatile, "ctx_briefing_user_id must be STABLE").toBe("s");
      expect(row?.proconfig, "ctx_briefing_user_id settings").toEqual(["search_path=pg_catalog, pg_temp"]);
      expect((await c.query<{ ok: boolean }>(`SELECT has_function_privilege('public', '${helper}', 'EXECUTE') AS ok`)).rows[0]?.ok).toBe(false);
      const rolePrivs = await c.query<{ rolname: string; briefing_ok: boolean; acting_ok: boolean }>(
        `SELECT r.rolname,
                pg_catalog.has_function_privilege(r.oid, to_regprocedure('ludy_kernel.ctx_briefing_user_id()'), 'EXECUTE') AS briefing_ok,
                pg_catalog.has_function_privilege(r.oid, to_regprocedure('ludy_kernel.ctx_acting_user_id()'), 'EXECUTE') AS acting_ok
         FROM pg_catalog.pg_roles r
         WHERE NOT r.rolsuper
           AND r.rolname NOT LIKE 'pg\\_%'
           AND r.rolname NOT LIKE '%\\_test\\_%'
           AND r.rolname NOT LIKE 'crove\\_test%'
           AND r.rolname NOT LIKE 'ludy\\_test%'
           AND r.rolname <> 'ludy_migrate_test'
         ORDER BY 1`,
      );
      expect(rolePrivs.rows.length).toBeGreaterThan(0);
      for (const priv of rolePrivs.rows) {
        expect(priv.briefing_ok, `${priv.rolname} EXECUTE parity with ctx_acting_user_id`).toBe(priv.acting_ok);
      }
      for (const part of [/ctx_verified/, /'member_briefing'/, /'member'/]) {
        expect(row?.def, String(part)).toMatch(part);
      }
      for (const forbidden of [/ctx_user_id/, /'member_vy'/, /'mcp_/]) {
        expect(row?.def, String(forbidden)).not.toMatch(forbidden);
      }
    });
    const briefingUser = (url: string, enter: (c: pg.Client) => Promise<unknown>) =>
      inContext(
        url,
        enter,
        async (c) =>
          (
            await c.query<{ u: string | null }>("SELECT ludy_kernel.ctx_briefing_user_id() AS u")
          ).rows[0]?.u ?? null,
      );
    expect(await briefingUser(appUrl, userEnter(users.vyUser)), "a user context").toBeNull();
    expect(await briefingUser(workerUrl, systemEnter), "the system context").toBeNull();
    expect(await briefingUser(workerUrl, agentEnter), "an org-chart agent context").toBeNull();
    const run = await liveRun("vyUser");
    expect(await briefingUser(workerUrl, memberEnter(run.agentId, run.runId)), "a member_vy context").toBeNull();
    expect(await briefingUser(appUrl, async () => {}), "no context").toBeNull();
    const entryExists =
      (
        await admin((c) =>
          c.query<{ ok: boolean }>(
            `SELECT to_regprocedure('ludy_kernel.enter_member_briefing_context(uuid,uuid,uuid)') IS NOT NULL AS ok`,
          ),
        )
      ).rows[0]?.ok === true;
    if (entryExists) {
      await withSeededBriefingMail(async (mailId) => {
        const res = await inContext(
          workerUrl,
          (c) =>
            c.query("SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)", [
              orgId,
              users.vyUser,
              mailId,
            ]),
          async (c) =>
            (
              await c.query<{ briefing_user: string | null; acting_user: string | null }>(
                "SELECT ludy_kernel.ctx_briefing_user_id() AS briefing_user, ludy_kernel.ctx_acting_user_id() AS acting_user",
              )
            ).rows[0],
        );
        expect(res, "ctx_briefing_user_id vs ctx_acting_user_id inside member_briefing").toEqual({
          briefing_user: users.vyUser,
          acting_user: null,
        });
      });
    }
  });

  it("pins the functions that touch the context's key, its seal or its settings: only the writer and the verifier", async () => {
    const { rows } = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT p.oid::regprocedure::text AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
         WHERE ${NON_SYSTEM} AND p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~* 'ctx_mac\\s*\\(|context_key|(crove|ludy)\\.ctx_seal'
         ORDER BY 1`,
      ),
    );
    // A function that computes the seal, reads the key or sets crove.ctx_seal or ludy.ctx_seal could seal a member context of its own.
    expect(rows.map((r) => r.n)).toEqual(SEAL_TOUCHERS);
  });

  it("refuses a member's Vy agent and run in enter_agent_context, and enters no member context through any other entry", async () => {
    const run = await liveRun("vyUser");
    const viaAgent = await outcome(
      inContext(
        workerUrl,
        async () => {},
        (c) =>
          c.query(
            "SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)",
            [orgId, run.agentId, run.runId],
          ),
      ),
    );
    expect(viaAgent, "enter_agent_context for a member's Vy").toMatchObject({
      ok: false,
      code: "42501",
    });
    expect(viaAgent.ok ? "" : viaAgent.message).toMatch(/AGENT_NOT_ORG_CHART/);
  });

  it("answers ctx_acting_user_id with the user for a user context and NULL for the system, an org-chart agent and no context", async () => {
    expect(
      await acting(appUrl, userEnter(users.vyUser)),
      "a user context",
    ).toBe(users.vyUser);
    expect(
      await acting(workerUrl, systemEnter),
      "the system context",
    ).toBeNull();
    expect(
      await acting(workerUrl, agentEnter),
      "an org-chart agent context",
    ).toBeNull();
    expect(await acting(appUrl, async () => {}), "no context").toBeNull();
  });

  it("reads ctx_acting_user_id only in the pinned policies, and nowhere else: no function, wrapper or direct read of the sealed member", async () => {
    const found = await admin((c) => scanPolicyContextReads(c, dbIds));
    const briefing = await briefingObjects(found);
    const activeKernelSchema = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    const activeKindCompare = new RegExp(
      `\\(\\s*SELECT\\s*\\(${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\) ->> 'kind'::text\\)\\s*\\)\\s*=\\s*'mcp_company'::text`,
      "g",
    );
    const activeMcpPrefixClosed = new RegExp(
      `"?left"?\\(\\(\\(\\s*SELECT\\s*${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\)(?:\\s+AS\\s+ctx_verified)?\\)\\s*->>\\s*'kind'::text\\),\\s*4\\)\\s+IS\\s+DISTINCT\\s+FROM\\s+'mcp_'::text`,
      "g",
    );
    const activeBriefingSealedClosed = new RegExp(
      `(?:\\(\\s*SELECT\\s*\\(\\s*${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\)\\s*->>\\s*'kind'::text\\s*\\)\\s*\\)|\\(\\(\\s*SELECT\\s*${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\)(?:\\s+AS\\s+ctx_verified)?\\s*\\)\\s*->>\\s*'kind'::text\\))\\s+IS\\s+DISTINCT\\s+FROM\\s+'member_briefing'::text`,
      "g",
    );
    const activeMemberVySealedClosed = new RegExp(
      `(?:\\(\\s*SELECT\\s*\\(\\s*${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\)\\s*->>\\s*'kind'::text\\s*\\)\\s*\\)|\\(\\(\\s*SELECT\\s*${escapeRe(activeKernelSchema)}\\.ctx_verified\\(\\)(?:\\s+AS\\s+ctx_verified)?\\s*\\)\\s*->>\\s*'kind'::text\\))\\s+IS\\s+DISTINCT\\s+FROM\\s+'member_vy'::text`,
      "g",
    );
    expect(
      found.readers,
      "functions that call ctx_acting_user_id (a wrapper, or a definer that gates on it)",
    ).toEqual([]);
    expect(
      [...found.sealReaders].sort(),
      "functions that read the sealed member directly",
    ).toEqual(["ludy_kernel.ctx_acting_user_id()", ...(await mcpMemberObjects()).helper, ...briefing.helper].sort());
    expect(
      found.taintedViewRawNames.filter((v) => !briefing.allowedLookupRawViews.includes(v)),
      "views or materialized views that touch the sealed context",
    ).toEqual([]);
    const meetingHelpers = await admin((c) =>
      c.query<{ name: string; body: string }>(
        `SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS body
         FROM pg_proc p
         WHERE p.oid IN (
           to_regprocedure('ludy_meetings.is_meeting_reader(uuid,uuid,uuid)'),
           to_regprocedure('ludy_meetings.is_meeting_recorder(uuid,uuid)')
         )
         ORDER BY 1`,
      ),
    );
    for (const helper of meetingHelpers.rows) {
      expect(
        helper.body,
        `${helper.name} must not read ctx_acting_user_id or ctx_verified`,
      ).not.toMatch(/ctx_acting_user_id|ctx_verified|'(?:crove|ludy)\.ctx/i);
    }
    const activeTable = (canonTable: string) => (dbIds ? dbIds.table(canonTable) : canonTable);
    const today = new Date().toISOString().slice(0, 10);
    const resolvePendingExistingSet = async <T extends { t: string; n: string; expires?: string }>(
      label: string,
      pending: readonly T[],
      base: readonly { t: string; n: string }[],
    ): Promise<ReadonlySet<string>> => {
      expect(
        pending.filter((p) => base.some((b) => b.t === p.t && b.n === p.n)),
        `${label} must not duplicate base policies`,
      ).toEqual([]);
      for (const entry of pending) {
        if (entry.expires !== undefined) {
          expect(entry.expires, `${label} ${entry.t}.${entry.n} expires must be YYYY-MM-DD`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          expect(entry.expires >= today, `${label} ${entry.t}.${entry.n} expired on ${entry.expires}; promote or remove`).toBe(true);
        }
      }
      if (pending.length === 0) return new Set();
      const { rows } = await admin((c) =>
        rawQuery<{ t: string; exists: boolean }>(
          c,
          `SELECT x.t, to_regclass(x.t) IS NOT NULL AS exists
           FROM pg_catalog.unnest($1::text[]) AS x(t)`,
          [pending.map((e) => activeTable(e.t))],
        ),
      );
      return new Set(rows.filter((r) => r.exists).map((r) => r.t));
    };

    const pendingCompanyReadExistingSet = await resolvePendingExistingSet(
      "PENDING_COMPANY_READ_POLICIES",
      PENDING_COMPANY_READ_POLICIES,
      COMPANY_READ_POLICIES,
    );
    const expectedPendingCompanyRead = PENDING_COMPANY_READ_POLICIES.filter((e) => pendingCompanyReadExistingSet.has(activeTable(e.t)));
    // The named company-read policies, when they exist, read the sealed kind through the one allowed comparison, once each, as restrictive read policies.
    for (const p of found.policies.filter((x) => ALL_COMPANY_READ_POLICIES.some((entry) => entry.t === x.t && entry.n === x.n))) {
      expect([...p.text.matchAll(KIND_COMPARE)].length, `${p.t}.${p.n}: one comparison of the sealed kind`).toBe(1);
      expect([...p.rawText.matchAll(activeKindCompare)].length, `${p.t}.${p.n}: uses active kernel schema ${activeKernelSchema}`).toBe(1);
      expect([p.cmd, p.perm], `${p.t}.${p.n}: a restrictive read policy`).toEqual(["r", false]);
    }
    for (const entry of expectedPendingCompanyRead) {
      expect(
        found.policies.some((x) => x.t === entry.t && x.n === entry.n),
        `existing pending company-read table ${entry.t} must define ${entry.n}`,
      ).toBe(true);
    }

    const pendingMcpExistingSet = await resolvePendingExistingSet(
      "PENDING_MCP_SEALED_CLOSED_POLICIES",
      PENDING_MCP_SEALED_CLOSED_POLICIES,
      MCP_SEALED_CLOSED_POLICIES,
    );
    const expectedMcpClosedEntries = [
      ...MCP_SEALED_CLOSED_POLICIES,
      ...PENDING_MCP_SEALED_CLOSED_POLICIES.filter((e) => pendingMcpExistingSet.has(activeTable(e.t))),
    ];
    // The named mail-closed policies, when they exist (and across all pinned/existing pending tables), read only the 4-char 'mcp_' kind prefix via left(ctx_verified() ->> 'kind', 4) IS DISTINCT FROM 'mcp_'.
    const mcpClosedPolicies = found.policies.filter((x) =>
      expectedMcpClosedEntries.some((entry) => activeTable(entry.t) === x.rawT && entry.n === x.n),
    );
    expect(
      mcpClosedPolicies.map((p) => `${p.rawT}.${p.n}`).sort(),
      "every MCP_SEALED_CLOSED_POLICIES or existing pending table must enforce mcp_sealed_closed",
    ).toEqual(expectedMcpClosedEntries.map((e) => `${activeTable(e.t)}.${e.n}`).sort());
    for (const p of mcpClosedPolicies) {
      const entry = expectedMcpClosedEntries.find((e) => activeTable(e.t) === p.rawT && e.n === p.n)!;
      expect([...p.text.matchAll(MCP_PREFIX_CLOSED)].length, `${p.rawT}.${p.n}: expected mcp_ prefix checks`).toBe(entry.expectedCount);
      expect([...p.rawText.matchAll(activeMcpPrefixClosed)].length, `${p.rawT}.${p.n}: uses active kernel schema ${activeKernelSchema}`).toBe(
        entry.expectedCount,
      );
      expect([p.cmd, p.perm], `${p.rawT}.${p.n}: exact command and restrictive flag`).toEqual([entry.cmd, entry.perm]);
    }
    if (briefing.entry.length > 0 || briefing.helper.length > 0 || briefing.hasCatalog || briefing.catalogTables.length > 0) {
      expect(briefing.entry.length, "enter_member_briefing_context must exist when briefing primitives exist").toBe(1);
      expect(briefing.helper.length, "ctx_briefing_user_id must exist when briefing primitives exist").toBe(1);
      expect(briefing.hasCatalog, "member_briefing_table must exist when briefing primitives exist").toBe(true);
      expect(
        briefing.catalogTables,
        "member_briefing_table must be a singleton in the active kernel schema",
      ).toEqual([`${activeKernelSchema}.member_briefing_table`]);
    }
    const pendingBriefingExistingSet = await resolvePendingExistingSet(
      "PENDING_BRIEFING_SEALED_CLOSED_POLICIES",
      PENDING_BRIEFING_SEALED_CLOSED_POLICIES,
      BRIEFING_SEALED_CLOSED_POLICIES,
    );
    const expectedBriefingClosedEntries = [
      ...BRIEFING_SEALED_CLOSED_POLICIES,
      ...PENDING_BRIEFING_SEALED_CLOSED_POLICIES.filter((e) => pendingBriefingExistingSet.has(activeTable(e.t))),
    ];
    // The named briefing-closed policies, when they exist (and across all pinned tables once briefing primitives exist), read only the exact 'member_briefing' kind exclusion via ctx_verified() ->> 'kind' IS DISTINCT FROM 'member_briefing'.
    const briefingClosedPolicies = found.policies.filter((x) =>
      expectedBriefingClosedEntries.some((entry) => activeTable(entry.t) === x.rawT && entry.n === x.n),
    );
    if (briefing.entry.length > 0 || briefing.helper.length > 0 || briefing.hasCatalog || briefing.catalogTables.length > 0) {
      expect(
        briefingClosedPolicies.map((p) => `${p.rawT}.${p.n}`).sort(),
        "every active BRIEFING_SEALED_CLOSED_POLICIES or existing pending table must enforce briefing_sealed_closed once member_briefing exists",
      ).toEqual(expectedBriefingClosedEntries.map((e) => `${activeTable(e.t)}.${e.n}`).sort());
    }
    const tenantRole = dbIds ? dbIds.role("tenant") : "ludy_tenant";
    for (const p of briefingClosedPolicies) {
      const entry = expectedBriefingClosedEntries.find((e) => activeTable(e.t) === p.rawT && e.n === p.n)!;
      expect([...p.text.matchAll(BRIEFING_SEALED_CLOSED)].length, `${p.rawT}.${p.n}: expected briefing_sealed_closed checks`).toBe(entry.expectedCount);
      expect([...p.rawText.matchAll(activeBriefingSealedClosed)].length, `${p.rawT}.${p.n}: uses active kernel schema ${activeKernelSchema}`).toBe(
        entry.expectedCount,
      );
      expect([p.cmd, p.perm], `${p.rawT}.${p.n}: exact command and restrictive flag`).toEqual([entry.cmd, entry.perm]);
      expect(p.roles, `${p.rawT}.${p.n}: canonical role target`).toEqual([...entry.roles]);
      expect(p.rawRoles, `${p.rawT}.${p.n}: active tenant role target ${tenantRole}`).toEqual([tenantRole]);
    }
    const pendingMemberVyExistingSet = await resolvePendingExistingSet(
      "PENDING_MEMBER_VY_SEALED_CLOSED_POLICIES",
      PENDING_MEMBER_VY_SEALED_CLOSED_POLICIES,
      MEMBER_VY_SEALED_CLOSED_POLICIES,
    );
    const expectedMemberVyClosedEntries = [
      ...MEMBER_VY_SEALED_CLOSED_POLICIES,
      ...PENDING_MEMBER_VY_SEALED_CLOSED_POLICIES.filter((e) => pendingMemberVyExistingSet.has(activeTable(e.t))),
    ];
    const memberVyClosedPolicies = found.policies.filter((x) =>
      expectedMemberVyClosedEntries.some((entry) => activeTable(entry.t) === x.rawT && entry.n === x.n),
    );
    expect(
      memberVyClosedPolicies.map((p) => `${p.rawT}.${p.n}`).sort(),
      "every MEMBER_VY_SEALED_CLOSED_POLICIES or existing pending table must enforce member_vy_sealed_closed",
    ).toEqual(expectedMemberVyClosedEntries.map((e) => `${activeTable(e.t)}.${e.n}`).sort());
    for (const p of memberVyClosedPolicies) {
      const entry = expectedMemberVyClosedEntries.find((e) => activeTable(e.t) === p.rawT && e.n === p.n)!;
      expect([...p.text.matchAll(MEMBER_VY_SEALED_CLOSED)].length, `${p.rawT}.${p.n}: expected member_vy_sealed_closed checks`).toBe(entry.expectedCount);
      expect([...p.rawText.matchAll(activeMemberVySealedClosed)].length, `${p.rawT}.${p.n}: uses active kernel schema ${activeKernelSchema}`).toBe(
        entry.expectedCount,
      );
      expect([p.cmd, p.perm], `${p.rawT}.${p.n}: exact command and restrictive flag`).toEqual([entry.cmd, entry.perm]);
      expect(p.roles, `${p.rawT}.${p.n}: canonical role target`).toEqual([...entry.roles]);
      expect(p.rawRoles, `${p.rawT}.${p.n}: active tenant role target ${tenantRole}`).toEqual([tenantRole]);
    }
    const byTablePolicy = (a: readonly (string | boolean)[], b: readonly (string | boolean)[]) => {
      const ta = String(a[0]);
      const tb = String(b[0]);
      if (ta !== tb) return ta < tb ? -1 : 1;
      const pa = String(a[1]);
      const pb = String(b[1]);
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    };
    const expectedPolicies = await expectedMemberPolicies();
    const expectedPolicyKeys = new Set(expectedPolicies.map(([t, n]) => `${t}.${n}`));
    expect(
      found.policies
        .filter((p) => readsSealedMember([p], undefined, briefing.allowedRawTables).length > 0)
        .map((p) => [p.t, p.n, p.cmd, p.perm])
        .sort(byTablePolicy),
      "policies that read the helper: (table, policy, command, permissive)",
    ).toEqual([...expectedPolicies].sort(byTablePolicy));
    expect(
      found.policies
        .filter((p) => hasForbiddenSealedRead(p, expectedPolicyKeys, undefined, briefing.allowedRawTables))
        .map((p) => `${p.t}.${p.n}`)
        .sort(),
      "policies reading ctx_acting_user_id must have zero forbidden sealed-context reads",
    ).toEqual([]);
  });

  it("sets aside only the one comparison of the sealed kind in allowlisted policies, and flags every other match (planted texts)", () => {
    const compare = "(( SELECT (crove_kernel.ctx_verified() ->> 'kind'::text)) = 'mcp_company'::text)";
    const compareLudy = "(( SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) = 'mcp_company'::text)";
    const prefixClosed = "(\"left\"((( SELECT crove_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text), 4) IS DISTINCT FROM 'mcp_'::text)";
    const prefixClosedLudy = "(\"left\"((( SELECT ludy_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text), 4) IS DISTINCT FROM 'mcp_'::text)";
    const briefingClosedDirect = "(( SELECT (crove_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'member_briefing'::text)";
    const briefingClosedDirectLudy = "(( SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'member_briefing'::text)";
    const briefingClosedSubsel = "((( SELECT crove_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text) IS DISTINCT FROM 'member_briefing'::text)";
    const briefingClosedSubselLudy = "((( SELECT ludy_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text) IS DISTINCT FROM 'member_briefing'::text)";
    const memberVyClosedDirect = "(( SELECT (crove_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'member_vy'::text)";
    const memberVyClosedDirectLudy = "(( SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'member_vy'::text)";
    const memberVyClosedSubsel = "((( SELECT crove_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text) IS DISTINCT FROM 'member_vy'::text)";
    const memberVyClosedSubselLudy = "((( SELECT ludy_kernel.ctx_verified() AS ctx_verified) ->> 'kind'::text) IS DISTINCT FROM 'member_vy'::text)";
    const roles = "m.role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])";
    const meeting = { t: "ludy_meetings.meeting", n: "meeting_read" };
    // The real shape is set aside for each allowlisted policy (in both crove_* and ludy_* spellings).
    expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ${compare}` }])).toEqual([]);
    expect(readsSealedMember([{ t: "ludy_meetings.meeting", n: "meeting_read", text: `(${roles}) OR ${compareLudy}` }])).toEqual([]);
    for (const entry of ALL_COMPANY_READ_POLICIES) {
      if (entry.allowRoleList) continue;
      expect(readsSealedMember([{ t: entry.t, n: entry.n, text: `true OR ${compare}` }]), `${entry.t}.${entry.n}`).toEqual([]);
    }
    for (const entry of ALL_MCP_SEALED_CLOSED_POLICIES) {
      const pred = entry.expectedCount === 2 ? `${prefixClosed} ${prefixClosed}` : prefixClosed;
      const text = entry.allowConversationReply ? `((source = 'kernel.conversation.reply'::text) OR ${pred})` : pred;
      expect(readsSealedMember([{ t: entry.t, n: entry.n, cmd: entry.cmd, perm: entry.perm, text }]), `${entry.t}.${entry.n}`).toEqual([]);
      const ludyText = entry.allowConversationReply
        ? `((source = 'kernel.conversation.reply'::text) OR ${prefixClosedLudy})`
        : entry.expectedCount === 2
          ? `${prefixClosedLudy} ${prefixClosedLudy}`
          : prefixClosedLudy;
      expect(readsSealedMember([{ t: entry.t, n: entry.n, cmd: entry.cmd, perm: entry.perm, text: ludyText }])).toEqual([]);
    }
    for (const entry of ALL_BRIEFING_SEALED_CLOSED_POLICIES) {
      for (const [label, pred] of [
        ["crove-direct", `${briefingClosedDirect} ${briefingClosedDirect}`],
        ["crove-subselect", `${briefingClosedSubsel} ${briefingClosedSubsel}`],
      ] as const) {
        const policy = {
          t: entry.t,
          n: entry.n,
          cmd: entry.cmd,
          perm: entry.perm,
          roles: ["ludy_tenant"],
          text: pred,
          taintedFnDeps: ["ludy_kernel.ctx_verified()"],
        };
        expect(readsSealedMember([policy]), `${entry.t}.${entry.n}:${label}`).toEqual([]);
        expect(hasForbiddenSealedRead(policy, new Set()), `${entry.t}.${entry.n}:${label}`).toBe(false);
      }
      for (const [label, pred] of [
        ["ludy-direct", `${briefingClosedDirectLudy} ${briefingClosedDirectLudy}`],
        ["ludy-subselect", `${briefingClosedSubselLudy} ${briefingClosedSubselLudy}`],
      ] as const) {
        const policy = {
          t: entry.t,
          n: entry.n,
          cmd: entry.cmd,
          perm: entry.perm,
          roles: ["ludy_tenant"],
          text: pred,
          taintedFnDeps: ["ludy_kernel.ctx_verified()"],
        };
        expect(readsSealedMember([policy]), `${entry.t}.${entry.n}:${label}`).toEqual([]);
        expect(hasForbiddenSealedRead(policy, new Set()), `${entry.t}.${entry.n}:${label}`).toBe(false);
      }
    }
    // Tampered briefing_sealed_closed policies are caught (wrong count / missing WITH CHECK, extra OR true, wrong kind literal, wrong cmd/perm, wrong polroles, extra ctx_briefing_user_id, or unlisted table).
    const tamperedBriefingClosed = [
      { label: "missing WITH CHECK", p: { t: "ludy_kernel.ai_run", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: briefingClosedDirect } },
      { label: "extra OR true", p: { t: "ludy_kernel.task", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: `${briefingClosedDirect} (${briefingClosedDirect} OR true)` } },
      {
        label: "wrong kind literal",
        p: {
          t: "ludy_kernel.mail_message",
          n: "briefing_sealed_closed",
          cmd: "*",
          perm: false,
          roles: ["ludy_tenant"],
          text: "(( SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'mcp_member'::text) ".repeat(2),
        },
      },
      { label: "wrong cmd", p: { t: "ludy_projects.project", n: "briefing_sealed_closed", cmd: "r", perm: false, roles: ["ludy_tenant"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
      { label: "permissive true", p: { t: "ludy_projects.project_task", n: "briefing_sealed_closed", cmd: "*", perm: true, roles: ["ludy_tenant"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
      { label: "wrong polroles (public)", p: { t: "ludy_kernel.ai_run", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["public"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
      { label: "wrong polroles (ludy_worker)", p: { t: "ludy_kernel.task", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["ludy_worker"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
      { label: "extra polroles (ludy_tenant + public)", p: { t: "ludy_projects.project", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant", "public"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
      {
        label: "mixed ctx_briefing_user_id",
        p: {
          t: "ludy_kernel.today_mail",
          n: "briefing_sealed_closed",
          cmd: "*",
          perm: false,
          roles: ["ludy_tenant"],
          text: `${briefingClosedDirect} ${briefingClosedDirect}`,
          taintedFnDeps: ["ludy_kernel.ctx_verified()", "ludy_kernel.ctx_briefing_user_id()"],
        },
      },
      { label: "unlisted table", p: { t: "ludy_finance.journal_entry", n: "briefing_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: `${briefingClosedDirect} ${briefingClosedDirect}` } },
    ] as const;
    for (const { label, p } of tamperedBriefingClosed) {
      expect(readsSealedMember([p]), `readsSealedMember:${label}`).toHaveLength(1);
      expect(hasForbiddenSealedRead(p, new Set()), `hasForbiddenSealedRead:${label}`).toBe(true);
    }
    for (const entry of ALL_MEMBER_VY_SEALED_CLOSED_POLICIES) {
      for (const [label, pred] of [
        ["crove-direct", `${memberVyClosedDirect} ${memberVyClosedDirect}`],
        ["crove-subselect", `${memberVyClosedSubsel} ${memberVyClosedSubsel}`],
      ] as const) {
        const policy = {
          t: entry.t,
          n: entry.n,
          cmd: entry.cmd,
          perm: entry.perm,
          roles: ["ludy_tenant"],
          text: pred,
          taintedFnDeps: ["ludy_kernel.ctx_verified()"],
        };
        expect(readsSealedMember([policy]), `${entry.t}.${entry.n}:${label}`).toEqual([]);
        expect(hasForbiddenSealedRead(policy, new Set()), `${entry.t}.${entry.n}:${label}`).toBe(false);
      }
      for (const [label, pred] of [
        ["ludy-direct", `${memberVyClosedDirectLudy} ${memberVyClosedDirectLudy}`],
        ["ludy-subselect", `${memberVyClosedSubselLudy} ${memberVyClosedSubselLudy}`],
      ] as const) {
        const policy = {
          t: entry.t,
          n: entry.n,
          cmd: entry.cmd,
          perm: entry.perm,
          roles: ["ludy_tenant"],
          text: pred,
          taintedFnDeps: ["ludy_kernel.ctx_verified()"],
        };
        expect(readsSealedMember([policy]), `${entry.t}.${entry.n}:${label}`).toEqual([]);
        expect(hasForbiddenSealedRead(policy, new Set()), `${entry.t}.${entry.n}:${label}`).toBe(false);
      }
    }
    const tamperedMemberVyClosed = [
      { label: "missing WITH CHECK", p: { t: "ludy_kernel.mail_message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: memberVyClosedDirect } },
      { label: "extra OR true", p: { t: "ludy_kernel.mail_event", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: `${memberVyClosedDirect} (${memberVyClosedDirect} OR true)` } },
      {
        label: "wrong kind literal",
        p: {
          t: "ludy_kernel.mail_suppression",
          n: "member_vy_sealed_closed",
          cmd: "*",
          perm: false,
          roles: ["ludy_tenant"],
          text: "(( SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) IS DISTINCT FROM 'mcp_member'::text) ".repeat(2),
        },
      },
      { label: "wrong cmd", p: { t: "ludy_kernel.inbound_message", n: "member_vy_sealed_closed", cmd: "r", perm: false, roles: ["ludy_tenant"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
      { label: "permissive true", p: { t: "ludy_kernel.mail_message", n: "member_vy_sealed_closed", cmd: "*", perm: true, roles: ["ludy_tenant"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
      { label: "wrong polroles (public)", p: { t: "ludy_kernel.mail_event", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["public"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
      { label: "wrong polroles (ludy_worker)", p: { t: "ludy_kernel.mail_suppression", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["ludy_worker"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
      { label: "extra polroles (ludy_tenant + public)", p: { t: "ludy_kernel.mail_message", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant", "public"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
      {
        label: "mixed ctx_acting_user_id",
        p: {
          t: "ludy_kernel.inbound_message",
          n: "member_vy_sealed_closed",
          cmd: "*",
          perm: false,
          roles: ["ludy_tenant"],
          text: `${memberVyClosedDirect} ${memberVyClosedDirect}`,
          taintedFnDeps: ["ludy_kernel.ctx_verified()", "ludy_kernel.ctx_acting_user_id()"],
        },
      },
      { label: "unlisted table", p: { t: "ludy_finance.journal_entry", n: "member_vy_sealed_closed", cmd: "*", perm: false, roles: ["ludy_tenant"], text: `${memberVyClosedDirect} ${memberVyClosedDirect}` } },
    ] as const;
    for (const { label, p } of tamperedMemberVyClosed) {
      expect(readsSealedMember([p]), `readsSealedMember(member_vy_sealed_closed):${label}`).toHaveLength(1);
      expect(hasForbiddenSealedRead(p, new Set()), `hasForbiddenSealedRead(member_vy_sealed_closed):${label}`).toBe(true);
    }
    // Conditional ctx_briefing_user_id() admission on allowlisted Meetings tables (and one narrow cataloged lookup) with cmd = 'r' and perm = false only.
    const briefingAllowed = new Set([...BRIEFING_ALLOWLISTED_TABLES, "ludy_kernel.member_briefing_directory"]);
    const validStandaloneBriefing = {
      t: "ludy_meetings.morning_brief_lines",
      n: "morning_brief_lines_read",
      cmd: "r",
      perm: false,
      text: "(user_id = ludy_kernel.ctx_briefing_user_id())",
      taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
    };
    expect(readsSealedMember([validStandaloneBriefing], undefined, briefingAllowed)).toEqual([]);
    expect(hasForbiddenSealedRead(validStandaloneBriefing, new Set(), undefined, briefingAllowed)).toBe(false);
    for (const [label, expr] of [
      ["crove-initplan", "(user_id = ( SELECT crove_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id))"],
      ["ludy-initplan", "(user_id = ( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id))"],
      ["crove-initplan-parens", "(( SELECT crove_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id))"],
      ["ludy-initplan-parens", "(( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id))"],
    ] as const) {
      const p = { ...validStandaloneBriefing, text: expr };
      expect(readsSealedMember([p], undefined, briefingAllowed), `readsSealedMember:${label}`).toEqual([]);
      expect(hasForbiddenSealedRead(p, new Set(), undefined, briefingAllowed), `hasForbiddenSealedRead:${label}`).toBe(false);
    }
    const validLookupBriefing = {
      t: "ludy_kernel.member_briefing_directory",
      n: "member_briefing_directory_read",
      cmd: "r",
      perm: false,
      text: "(( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL)",
      taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
    };
    expect(readsSealedMember([validLookupBriefing], undefined, briefingAllowed)).toEqual([]);
    expect(hasForbiddenSealedRead(validLookupBriefing, new Set(), undefined, briefingAllowed)).toBe(false);
    const validCombinedCompanyBriefing = {
      t: "ludy_meetings.meeting",
      n: "meeting_read",
      cmd: "r",
      perm: false,
      text: `(${roles}) OR ${compare} OR (( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL)`,
      taintedFnDeps: ["ludy_kernel.ctx_verified()", "ludy_kernel.ctx_briefing_user_id()"],
    };
    expect(readsSealedMember([validCombinedCompanyBriefing], undefined, briefingAllowed)).toEqual([]);
    expect(hasForbiddenSealedRead(validCombinedCompanyBriefing, new Set(), undefined, briefingAllowed)).toBe(false);
    // When meeting_read ALSO reads ctx_acting_user_id (member_vy_table), readsSealedMember keeps it for bidirectional member_vy_table audit while hasForbiddenSealedRead admits it.
    const combinedMemberAndBriefing = {
      t: "ludy_meetings.meeting",
      n: "meeting_read",
      cmd: "r",
      perm: false,
      text: `(${roles}) OR ${compare} OR (ludy_kernel.ctx_acting_user_id() IS NOT NULL) OR (( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL)`,
      taintedFnDeps: ["ludy_kernel.ctx_verified()", "ludy_kernel.ctx_acting_user_id()", "ludy_kernel.ctx_briefing_user_id()"],
    };
    expect(readsSealedMember([combinedMemberAndBriefing], undefined, briefingAllowed)).toEqual([
      { t: "ludy_meetings.meeting", n: "meeting_read" },
    ]);
    expect(
      hasForbiddenSealedRead(combinedMemberAndBriefing, new Set(["ludy_meetings.meeting.meeting_read"]), undefined, briefingAllowed),
    ).toBe(false);
    // Rejected ctx_briefing_user_id() shapes: absent allowance, perm=true, write cmd, omitted cmd/perm, unlisted table, wrapper, unqualified bare calls, or nonkernel shadows/aliases.
    expect(readsSealedMember([validStandaloneBriefing], undefined, new Set())).toHaveLength(1);
    expect(hasForbiddenSealedRead(validStandaloneBriefing, new Set(), undefined, new Set())).toBe(true);
    const tamperedBriefingPolicies = [
      { label: "permissive true", p: { ...validStandaloneBriefing, perm: true } },
      { label: "cmd *", p: { ...validStandaloneBriefing, cmd: "*" } },
      { label: "cmd insert", p: { ...validStandaloneBriefing, cmd: "a" } },
      { label: "cmd update", p: { ...validStandaloneBriefing, cmd: "w" } },
      { label: "cmd delete", p: { ...validStandaloneBriefing, cmd: "d" } },
      {
        label: "omitted cmd/perm",
        p: {
          t: validStandaloneBriefing.t,
          n: validStandaloneBriefing.n,
          text: validStandaloneBriefing.text,
          taintedFnDeps: validStandaloneBriefing.taintedFnDeps,
        },
      },
      { label: "unlisted task table", p: { ...validStandaloneBriefing, t: "ludy_kernel.task" } },
      { label: "unlisted notes table", p: { ...validStandaloneBriefing, t: "ludy_notes.note" } },
      { label: "unlisted crm table", p: { ...validStandaloneBriefing, t: "ludy_crm.deal" } },
      { label: "unlisted transcript table", p: { ...validStandaloneBriefing, t: "ludy_meetings.transcript_segment" } },
      {
        label: "wrapper function",
        p: {
          ...validStandaloneBriefing,
          text: "(ludy_meetings.wrap_briefing() IS NOT NULL)",
          taintedFnDeps: ["ludy_meetings.wrap_briefing()"],
        },
      },
      {
        label: "unqualified bare call",
        p: {
          ...validStandaloneBriefing,
          text: "(user_id = ctx_briefing_user_id())",
          taintedFnDeps: [],
        },
      },
      {
        label: "unqualified bare initPlan",
        p: {
          ...validStandaloneBriefing,
          text: "(user_id = ( SELECT ctx_briefing_user_id() AS ctx_briefing_user_id))",
          taintedFnDeps: [],
        },
      },
      {
        label: "nonkernel shadow dep",
        p: {
          ...validStandaloneBriefing,
          text: "(other_schema.ctx_briefing_user_id() IS NOT NULL)",
          taintedFnDeps: ["nonkernel:other_schema.ctx_briefing_user_id()"],
        },
      },
      {
        label: "nonkernel shadow text only",
        p: {
          ...validStandaloneBriefing,
          text: "(other_schema.ctx_briefing_user_id() IS NOT NULL)",
          taintedFnDeps: [],
        },
      },
      {
        label: "initPlan nonkernel shadow",
        p: {
          ...validStandaloneBriefing,
          text: "(user_id = ( SELECT other_schema.ctx_briefing_user_id() AS ctx_briefing_user_id))",
          taintedFnDeps: [],
        },
      },
      {
        label: "initPlan alias hiding other call",
        p: {
          ...validStandaloneBriefing,
          text: "(user_id = ( SELECT other_schema.fake() AS ctx_briefing_user_id))",
          taintedFnDeps: [],
        },
      },
      {
        label: "spaced nonkernel shadow text only",
        p: {
          ...validStandaloneBriefing,
          text: "(other_schema . ctx_briefing_user_id() IS NOT NULL)",
          taintedFnDeps: [],
        },
      },
      {
        label: "comment-spaced nonkernel shadow text only",
        p: {
          ...validStandaloneBriefing,
          text: "(other_schema /* c */ . ctx_briefing_user_id() IS NOT NULL)",
          taintedFnDeps: [],
        },
      },
      { label: "extra ctx_verified in standalone", p: { ...validStandaloneBriefing, text: `${validStandaloneBriefing.text} AND ${compare}` } },
      { label: "permissive on COMPANY_READ_POLICIES", p: { ...validCombinedCompanyBriefing, perm: true } },
      {
        label: "brand-twin rawT crove_meetings mismatch against ludy_meetings allowlist",
        p: { ...validStandaloneBriefing, rawT: "crove_meetings.morning_brief_lines" },
      },
      {
        label: "brand-twin rawT crove_kernel mismatch against ludy_kernel lookup allowlist",
        p: { ...validLookupBriefing, rawT: "crove_kernel.member_briefing_directory" },
      },
    ] as const;
    for (const { label, p } of tamperedBriefingPolicies) {
      expect(readsSealedMember([p], undefined, briefingAllowed), `readsSealedMember:${label}`).toHaveLength(1);
      expect(hasForbiddenSealedRead(p, new Set(), undefined, briefingAllowed), `hasForbiddenSealedRead:${label}`).toBe(true);
    }
    const briefingAllowedLudy = new Set(["ludy_meetings.morning_brief_lines", "ludy_kernel.member_briefing_directory"]);
    const ludyActivePolicy = { ...validStandaloneBriefing, rawT: "ludy_meetings.morning_brief_lines" };
    const croveTwinPolicy = { ...validStandaloneBriefing, rawT: "crove_meetings.morning_brief_lines" };
    expect(readsSealedMember([ludyActivePolicy], undefined, briefingAllowedLudy)).toEqual([]);
    expect(hasForbiddenSealedRead(ludyActivePolicy, new Set(), undefined, briefingAllowedLudy)).toBe(false);
    expect(readsSealedMember([croveTwinPolicy], undefined, briefingAllowedLudy)).toHaveLength(1);
    expect(hasForbiddenSealedRead(croveTwinPolicy, new Set(), undefined, briefingAllowedLudy)).toBe(true);
    // Tampered mcp_sealed_closed policies are caught (wrong count, missing WITH CHECK, extra OR predicate, reply exception added elsewhere, wrong cmd/perm, or unlisted table).
    expect(readsSealedMember([{ t: "ludy_kernel.mail_event", n: "mcp_sealed_closed", cmd: "*", perm: false, text: prefixClosed }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.mail_event", n: "mcp_sealed_closed", cmd: "*", perm: false, text: `${prefixClosed} (${prefixClosed} OR true)` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.mail_message", n: "mcp_sealed_closed", cmd: "r", perm: false, text: `((source = 'kernel.conversation.reply'::text) OR ${prefixClosed} OR true)` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_insert", cmd: "a", perm: false, text: `((source = 'kernel.conversation.reply'::text) OR ${prefixClosed})` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_insert", cmd: "*", perm: false, text: prefixClosed }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.mail_message", n: "mcp_sealed_closed_insert", cmd: "a", perm: true, text: prefixClosed }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "mcp_sealed_closed", text: prefixClosed }])).toHaveLength(1);
    // The same text on any other policy, table or name is flagged (so are the other allowlisted policies, should they ever hold the role list).
    expect(readsSealedMember([{ t: "ludy_meetings.meeting", n: "other_read", text: `(${roles}) OR ${compare}` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_meetings.meeting_result", n: "meeting_result_read", text: `(${roles}) OR ${compare}` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_kernel.conversation", n: "conversation_scope_read", text: `(${roles}) OR ${compare}` }])).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_notes.note", n: "meeting_read", text: `(${roles}) OR ${compare}` }])).toHaveLength(1);
    // Another policy holding the comparison beside any 'member' string is flagged.
    expect(readsSealedMember([{ t: "ludy_meetings.meeting_result", n: "meeting_result_read", text: `${compare} OR (x = 'member'::text)` }])).toHaveLength(1);
    // Any non-allowlisted policy reading ctx_verified (with any schema prefix or bare) WITHOUT 'member' or ctx_acting_user_id is flagged (#3771).
    for (const [label, expr] of [
      ["crove_kernel.ctx_verified without 'member'", compare],
      ["ludy_kernel.ctx_verified without 'member'", compareLudy],
      ["bare ctx_verified without 'member'", "(( SELECT (ctx_verified() ->> 'kind'::text)) = 'mcp_company'::text)"],
      ["arbitrary schema ctx_verified", "(( SELECT (other_schema.ctx_verified() ->> 'kind'::text)) = 'mcp_company'::text)"],
      ["raw current_setting('ludy.ctx')", "((current_setting('ludy.ctx'::text, true))::jsonb ->> 'kind'::text) = 'mcp_company'::text"],
      ["raw current_setting('crove.ctx')", "((current_setting('crove.ctx'::text, true))::jsonb ->> 'kind'::text) = 'mcp_company'::text"],
      ["raw current_setting('ludy.ctx_seal')", "current_setting('ludy.ctx_seal'::text, true) IS NOT NULL"],
      ["dynamic current_setting concatenation", "current_setting(('ludy.'::text || 'ctx'::text), true) IS NOT NULL"],
      ["pg_settings catalog query", "EXISTS (SELECT 1 FROM pg_settings WHERE name LIKE '%ctx%')"],
      ["pg_show_all_settings catalog query", "EXISTS (SELECT 1 FROM pg_show_all_settings() s WHERE s.name LIKE '%ctx%')"],
    ] as const) {
      expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "je_read", text: expr }]), label).toHaveLength(1);
    }
    // meeting_read with any other read of the sealed context or of the helper is flagged, whatever the key or kind it names.
    const extras = [
      "(ludy_kernel.ctx_acting_user_id() IS NOT NULL)",
      "((SELECT (ludy_kernel.ctx_verified() ->> 'member_vy'::text)) = 'x'::text)",
      "((SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) = 'mcp_member'::text)",
      "((SELECT (ludy_kernel.ctx_verified() #>> '{member}'::text[])) IS NOT NULL)",
      "((SELECT (ludy_kernel.ctx_verified() ->> 'member'::text)) IS NOT NULL)",
      `${compare}`,
    ];
    for (const extra of extras) expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ${compare} OR ${extra}` }]), extra).toHaveLength(1);
    // Direct reads of current or legacy sealed settings are flagged on allowlisted policies as well.
    expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ${compare} OR ((current_setting('crove.ctx'::text, true))::jsonb ->> 'member'::text) IS NOT NULL` }])).toHaveLength(1);
    expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ${compare} OR ((current_setting('ludy.ctx'::text, true))::jsonb ->> 'kind'::text) = 'mcp_company'::text` }])).toHaveLength(1);
    // meeting_read without the comparison, or with a different one, is flagged too.
    expect(readsSealedMember([{ ...meeting, text: `(${roles})` }])).toHaveLength(1);
    expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ((SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text)) = 'mcp_member'::text)` }])).toHaveLength(1);
    // Indirect reads through views (1-hop, chained, FROM ONLY, parenthesized) are caught even when the policy has no 'member' or ctx_verified text; harmless views/policies pass.
    const tainted = findTaintedViews([
      { name: "ludy_kernel.v_ctx", def: "SELECT (ludy_kernel.ctx_verified() ->> 'kind'::text) AS k" },
      { name: "ludy_kernel.v_guc", def: "SELECT (current_setting('crove.ctx'::text, true))::jsonb AS ctx" },
      { name: "ludy_kernel.v_chain", def: "SELECT k FROM ludy_kernel.v_ctx" },
      { name: "ludy_kernel.v_chain_only", def: "SELECT k FROM ONLY (ludy_kernel.v_ctx)" },
      { name: "ludy_kernel.v_mcp_helper", def: "SELECT ludy_kernel.conversation_access_mcp_member('direct', gen_random_uuid()) AS ok" },
      { name: "ludy_kernel.v_ok", def: "SELECT 1 AS ok" },
      { name: "ludy_kernel.ba_v_ctx", def: "SELECT 1 AS ok" },
    ]);
    expect([...tainted].sort()).toEqual([
      "ludy_kernel.v_chain",
      "ludy_kernel.v_chain_only",
      "ludy_kernel.v_ctx",
      "ludy_kernel.v_guc",
      "ludy_kernel.v_mcp_helper",
    ]);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "via_view", text: "(EXISTS (SELECT 1 FROM ludy_kernel.v_ctx))" }], tainted)).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "via_only_view", text: "(EXISTS (SELECT 1 FROM ONLY (v_ctx)))" }], tainted)).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "via_chain", text: "(EXISTS (SELECT 1 FROM ludy_kernel.v_chain))" }], tainted)).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "via_guc_view", text: "(EXISTS (SELECT 1 FROM ludy_kernel.v_guc))" }], tainted)).toHaveLength(1);
    expect(readsSealedMember([{ t: "ludy_finance.journal_entry", n: "via_mcp_view", text: "(EXISTS (SELECT 1 FROM ludy_kernel.v_mcp_helper))" }], tainted)).toHaveLength(1);
    expect(readsSealedMember([{ ...meeting, text: `(${roles}) OR ${compare} OR (EXISTS (SELECT 1 FROM ludy_kernel.v_chain))` }], tainted)).toHaveLength(1);
    expect(
      readsSealedMember(
        [
          {
            t: "ludy_finance.journal_entry",
            n: "harmless",
            text: "(org_id = ludy_kernel.ctx_org_id()) AND (EXISTS (SELECT 1 FROM ludy_kernel.v_ok)) AND (EXISTS (SELECT 1 FROM other_ludy_kernel.v_ctx)) AND (current_setting('application_name'::text, true) <> 'x'::text)",
          },
        ],
        tainted,
      ),
    ).toEqual([]);
    const briefingTainted = findTaintedViews([
      { name: "ludy_kernel.v_brief_helper", def: "SELECT ludy_kernel.ctx_briefing_user_id() AS uid" },
    ]);
    expect([...briefingTainted]).toEqual(["ludy_kernel.v_brief_helper"]);
    const briefingViewPolicy = {
      t: "ludy_meetings.morning_brief_lines",
      n: "via_brief_view",
      cmd: "r",
      perm: false,
      text: "(EXISTS (SELECT 1 FROM ludy_kernel.v_brief_helper))",
    };
    expect(readsSealedMember([briefingViewPolicy], briefingTainted, briefingAllowed)).toHaveLength(1);
    expect(hasForbiddenSealedRead(briefingViewPolicy, new Set(), briefingTainted, briefingAllowed)).toBe(true);
    // Lookup view audit requires security_invoker=true, rejects sealed-context escapes, tainted deps, missing binding/pg_depend, and nonkernel shadows while admitting clean invoker views.
    for (const [label, input] of [
      [
        "crove invoker+barrier direct",
        {
          viewDef:
            "SELECT tm.org_id, tm.user_id, u.display_name FROM tenant_member tm WHERE tm.org_id = crove_kernel.ctx_org_id() AND crove_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "crove_kernel",
        },
      ],
      [
        "ludy invoker+barrier direct",
        {
          viewDef:
            "SELECT tm.org_id, tm.user_id, u.display_name FROM tenant_member tm WHERE tm.org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "crove invoker+barrier initPlan",
        {
          viewDef:
            "SELECT tm.org_id, tm.user_id, u.display_name FROM tenant_member tm WHERE tm.org_id = ( SELECT crove_kernel.ctx_org_id() AS ctx_org_id) AND ( SELECT crove_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "crove_kernel",
        },
      ],
      [
        "ludy invoker+barrier initPlan",
        {
          viewDef:
            "SELECT tm.org_id, tm.user_id, u.display_name FROM tenant_member tm WHERE tm.org_id = ( SELECT ludy_kernel.ctx_org_id() AS ctx_org_id) AND ( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "ludy invoker+barrier canonical pg_get_viewdef wrapped",
        {
          viewDef:
            "SELECT d.user_id, d.display_name FROM ludy_kernel.member_briefing_directory_rows() d(org_id, user_id, display_name) WHERE ((d.org_id = ( SELECT ludy_kernel.ctx_org_id() AS ctx_org_id)) AND (( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL))",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "ludy invoker+barrier pretty reversed equality",
        {
          viewDef:
            "SELECT d.user_id, d.display_name FROM ludy_kernel.member_briefing_directory_rows() d WHERE (( SELECT ludy_kernel.ctx_org_id() AS ctx_org_id)) = d.org_id AND ( SELECT ludy_kernel.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: true,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "clean invoker view",
        {
          viewDef: "SELECT org_id, user_id, display_name FROM ludy_kernel.member_display_name",
          reloptions: ["security_invoker=true"],
          taintedViewDeps: [],
          taintedFnDeps: [],
          hasActiveOrgBindDep: false,
          activeKernelSchema: "ludy_kernel",
        },
      ],
    ] as const) {
      expect(isAllowedBriefingLookupView(input), label).toBe(true);
    }
    const validInvokerDeps = {
      taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()"],
      hasActiveOrgBindDep: true,
      activeKernelSchema: "ludy_kernel",
    };
    for (const [label, input] of [
      [
        "security_barrier=true without security_invoker=true (valid bindings and pg_depend)",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT tm.org_id, tm.user_id, u.display_name FROM tenant_member tm WHERE tm.org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_barrier=true"],
        },
      ],
      [
        "security_barrier=true without security_invoker=true (no sealed deps)",
        {
          viewDef: "SELECT org_id, user_id, display_name FROM ludy_kernel.member_display_name",
          reloptions: ["security_barrier=true"],
          taintedViewDeps: [],
          taintedFnDeps: [],
          hasActiveOrgBindDep: false,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "invoker view reading ctx_verified",
        {
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing'",
          reloptions: ["security_invoker=true"],
          taintedFnDeps: ["ludy_kernel.ctx_verified()"],
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "invoker+barrier view reading ctx_verified",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL AND (ludy_kernel.ctx_verified() ->> 'kind') = 'user'",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()", "ludy_kernel.ctx_verified()"],
        },
      ],
      [
        "invoker+barrier view reading ctx_acting_user_id",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL AND ludy_kernel.ctx_acting_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()", "ludy_kernel.ctx_acting_user_id()"],
        },
      ],
      [
        "invoker+barrier view reading raw GUC",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL AND current_setting('ludy.ctx', true) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker+barrier view reading ctx_mcp_member_id",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL AND ludy_kernel.ctx_mcp_member_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "view with tainted wrapper fn dep",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: ["ludy_kernel.ctx_briefing_user_id()", "ludy_kernel.wrap_ctx()"],
        },
      ],
      [
        "view depending on tainted view",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM v_inner WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedViewDeps: ["ludy_kernel.v_ctx"],
        },
      ],
      [
        "invoker view with ctx_briefing_user_id missing ctx_org_id binding",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          hasActiveOrgBindDep: false,
        },
      ],
      [
        "invoker view calling ctx_org_id() IS NOT NULL without org_id equality binding",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE ludy_kernel.ctx_org_id() IS NOT NULL AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view comparing org_id <> ctx_org_id() instead of equality",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id <> ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view binding wrong column user_id to ctx_org_id()",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE user_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view binding suffix-mismatched org_id_alt to ctx_org_id()",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id_alt = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view binding crove_kernel.ctx_org_id() while activeKernelSchema is ludy_kernel",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = crove_kernel.ctx_org_id() AND ludy_kernel.ctx_org_id() IS NOT NULL AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "invoker view with padded string literal spoofing org_id equality",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE ' org_id = ludy_kernel.ctx_org_id() ' <> '' AND ludy_kernel.ctx_org_id() IS NOT NULL AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view placing org_id equality in SELECT list only",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT (org_id = ludy_kernel.ctx_org_id())::text AS display_name, user_id FROM tm WHERE ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view weakening org_id equality with OR",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE (org_id = ludy_kernel.ctx_org_id() OR true) AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view negating org_id equality with NOT (...)",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE NOT (org_id = ludy_kernel.ctx_org_id()) AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with public.ctx_org_id shadow",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = public.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with unqualified bare ctx_org_id",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with nonkernel ctx_org_id",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = evil.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view missing pg_depend for ctx_org_id (string spoof)",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE 'ludy_kernel.ctx_org_id()' <> '' AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          hasActiveOrgBindDep: false,
        },
      ],
      [
        "invoker view missing pg_depend for ctx_briefing_user_id (string spoof)",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND 'ludy_kernel.ctx_briefing_user_id()' <> ''",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: [],
        },
      ],
      [
        "invoker view using crove_kernel decoy under ludy_kernel active schema",
        {
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = crove_kernel.ctx_org_id() AND crove_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: ["nonkernel:crove_kernel.ctx_briefing_user_id()"],
          hasActiveOrgBindDep: false,
          activeKernelSchema: "ludy_kernel",
        },
      ],
      [
        "view with neither security_barrier nor security_invoker",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL",
          reloptions: null,
        },
      ],
      [
        "invoker view with spaced nonkernel ctx_briefing_user_id",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND other_schema . ctx_briefing_user_id() IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with initPlan other_schema.ctx_briefing_user_id",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ( SELECT other_schema.ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with initPlan alias hiding fake call",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ( SELECT other_schema.fake() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
      [
        "invoker view with unqualified bare ctx_briefing_user_id",
        {
          ...validInvokerDeps,
          viewDef: "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ( SELECT ctx_briefing_user_id() AS ctx_briefing_user_id) IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
          taintedFnDeps: [],
        },
      ],
      [
        "view with comment-obfuscated ctx_verified",
        {
          ...validInvokerDeps,
          viewDef:
            "SELECT org_id, user_id, display_name FROM tm WHERE org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_briefing_user_id() IS NOT NULL AND ctx_verified /* c */ () IS NOT NULL",
          reloptions: ["security_invoker=true", "security_barrier=true"],
        },
      ],
    ] as const) {
      expect(isAllowedBriefingLookupView(input), label).toBe(false);
    }
    // SQL comment stripper lexer regression cases: CR line comments, ident$ identifiers, UTF-8 dollar tags, CASE'\'/ée'\', and E'...' newline continuation.
    expect(stripSqlComments("SELECT 1 -- cr\r+ probe_3771 /* c */ . fn_sql /* c */ ()")).toContain("probe_3771   . fn_sql   ()");
    expect(stripSqlComments("DECLARE a$$foo$ int := 1; RETURN probe_3771 /* c */ . fn_sql /* c */ () || a$$foo$;")).toContain(
      "probe_3771   . fn_sql   ()",
    );
    expect(stripSqlComments("DECLARE a text := $é$/*$é$; RETURN probe_3771 /* c */ . fn_sql /* c */ ();")).toContain("probe_3771   . fn_sql   ()");
    expect(stripSqlComments("SELECT CASE'\\'; RETURN probe_3771 /* c */ . fn_sql /* c */ ();")).toContain("probe_3771   . fn_sql   ()");
    expect(stripSqlComments("SELECT ée'\\'; RETURN probe_3771 /* c */ . fn_sql /* c */ ();")).toContain("probe_3771   . fn_sql   ()");
    expect(stripSqlComments("SELECT E'a'\r\n-- ignored ' quote\r\n'\\'' || probe_3771 /* c */ . fn_sql /* c */ ();")).toContain(
      "probe_3771   . fn_sql   ()",
    );
  });

  it("catches real PostgreSQL policies that read ctx_verified without 'member', read sealed-context GUCs via current_setting, read via views/chained views, or call tainted helpers", async () => {
    const activeKernel = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    const activeMeetings = dbIds ? dbIds.schema("meetings") : "ludy_meetings";
    const tenantRole = dbIds ? dbIds.role("tenant") : "ludy_tenant";
    const result = await admin(async (c) => {
      await rawQuery(c, "BEGIN");
      try {
        await rawQuery(
          c,
          `CREATE SCHEMA probe_3771;
           CREATE FUNCTION probe_3771.ctx_verified() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{"kind":"mcp_company"}'::jsonb $$;
           CREATE FUNCTION probe_3771.ctx_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT (${activeKernel}.ctx_verified() ->> 'org')::uuid $$;
           CREATE FUNCTION probe_3771.ctx_mcp_engage_write() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT (${activeKernel}.ctx_verified() ->> 'kind') = 'mcp_company' $$;
           CREATE FUNCTION probe_3771.fn_sql() RETURNS text LANGUAGE sql STABLE AS $$ SELECT ${activeKernel}.ctx_verified() ->> 'kind' $$;
           CREATE FUNCTION probe_3771.fn_plpgsql() RETURNS text LANGUAGE plpgsql STABLE AS $$ BEGIN RETURN current_setting('ludy.ctx', true)::jsonb ->> 'kind'; END $$;
           CREATE FUNCTION probe_3771.fn_chain() RETURNS text LANGUAGE sql STABLE AS $$ SELECT probe_3771.fn_sql() $$;
           CREATE FUNCTION probe_3771.fn_wrap_engage() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT ${activeKernel}.ctx_mcp_engage_write() $$;
           CREATE FUNCTION probe_3771.fn_comment_call() RETURNS text LANGUAGE plpgsql STABLE AS $$
           BEGIN
             RETURN probe_3771 /* comment */ . fn_sql /* comment */ ();
           END $$;
           CREATE FUNCTION probe_3771.fn_quoted_guc() RETURNS text LANGUAGE plpgsql STABLE AS $$
           BEGIN
             RETURN pg_catalog."current_setting" /* comment */ ('ludy.' || 'ctx', true)::jsonb ->> 'kind';
           END $$;
           CREATE FUNCTION probe_3771.fn_dollar_block() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := $tag$/*$tag$;
           BEGIN
             IF a IS NOT NULL THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_dollar_line() RETURNS text LANGUAGE plpgsql STABLE AS $$
           BEGIN
             RETURN $tag$--$tag$ || probe_3771 /* c */ . fn_sql /* c */ ();
           END $$;
           CREATE FUNCTION probe_3771.fn_cr_comment() RETURNS text LANGUAGE plpgsql STABLE AS $$
           BEGIN
             RETURN probe_3771
             -- cr comment${"\r"}/* c */ . fn_sql /* c */ ();
           END $$;
           CREATE FUNCTION probe_3771.fn_ident_dollar() RETURNS text LANGUAGE plpgsql STABLE AS $outer$
           DECLARE a$$foo$ text := 'ok';
           BEGIN
             RETURN probe_3771 /* c */ . fn_sql /* c */ () || a$$foo$;
           END $outer$;
           CREATE FUNCTION probe_3771.fn_utf8_dollar() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := $é$/*$é$;
           BEGIN
             IF a IS NOT NULL THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_escape_continue() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := E'first'
             -- comment between continued parts
             '\\'';
           BEGIN
             IF a IS NOT NULL THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_case_escape_traps() RETURNS text LANGUAGE plpgsql STABLE AS $$
           BEGIN
             RETURN CASE'\\' WHEN '\\' THEN probe_3771 /* c */ . fn_sql /* c */ () END;
           END $$;
           CREATE FUNCTION probe_3771.fn_std_strings() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
           BEGIN
             PERFORM set_config('standard_conforming_strings', 'off', true);
             RETURN true;
           END $$;
           CREATE FUNCTION probe_3771.fn_pos_params(a text, b text) RETURNS text LANGUAGE sql STABLE AS $$
             SELECT COALESCE($1, $2, probe_3771 /* c */ . fn_sql /* c */ ())
           $$;
           CREATE FUNCTION probe_3771.fn_atomic_sql() RETURNS text LANGUAGE sql STABLE
           BEGIN ATOMIC
             RETURN $tên$/*$tên$ || probe_3771 /* c */ . fn_sql /* c */ ();
           END;
           CREATE FUNCTION probe_3771.fn_dollar_apostrophe() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := $tag$it's$tag$;
           BEGIN
             IF a IS NOT NULL THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_escape_quote() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := E'\\'';
           BEGIN
             IF a IS NOT NULL THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_quoted_ident_traps() RETURNS text LANGUAGE plpgsql STABLE AS $$
           DECLARE "/*" text := ''; "a'b" text := '';
           BEGIN
             IF "/*" = "a'b" THEN RETURN probe_3771 /* c */ . fn_sql /* c */ (); END IF;
             RETURN NULL;
           END $$;
           CREATE FUNCTION probe_3771.fn_dollar_acting() RETURNS uuid LANGUAGE plpgsql STABLE AS $$
           DECLARE a text := $tag$/*$tag$;
           BEGIN
             IF a IS NOT NULL THEN RETURN ${activeKernel}.ctx_acting_user_id(); END IF;
             RETURN NULL;
           END $$;

           CREATE VIEW probe_3771.v_ctx AS SELECT (${activeKernel}.ctx_verified() ->> 'kind') AS kind;
           CREATE VIEW probe_3771.v_crove_guc WITH (security_invoker = true) AS SELECT (current_setting('crove.ctx', true)::jsonb ->> 'kind') AS kind;
           CREATE VIEW probe_3771.v_chain AS SELECT kind FROM probe_3771.v_crove_guc;
           CREATE VIEW probe_3771.v_ludy_guc AS SELECT (current_setting('ludy.ctx', true)::jsonb ->> 'kind') AS kind;
           CREATE VIEW probe_3771.v_via_fn AS SELECT probe_3771.fn_sql() AS kind;
           CREATE MATERIALIZED VIEW probe_3771.mv_ctx AS SELECT (${activeKernel}.ctx_verified() ->> 'kind') AS kind;
           CREATE VIEW probe_3771.v_ok AS SELECT 1 AS ok;

           CREATE FUNCTION probe_3771.fn_via_view() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM probe_3771.v_ludy_guc) $$;

           CREATE TABLE probe_3771.t (org_id uuid, id uuid);
           ALTER TABLE probe_3771.t ENABLE ROW LEVEL SECURITY;

           CREATE POLICY p_ctx ON probe_3771.t FOR SELECT USING ((SELECT ${activeKernel}.ctx_verified() ->> 'kind') = 'mcp_company');
           CREATE POLICY p_ludy_guc ON probe_3771.t FOR SELECT USING ((current_setting('ludy.ctx', true)::jsonb ->> 'kind') = 'mcp_company');
           CREATE POLICY p_crove_guc ON probe_3771.t FOR SELECT USING ((current_setting('crove.ctx', true)::jsonb ->> 'kind') = 'mcp_company');
           CREATE POLICY p_seal_guc ON probe_3771.t FOR SELECT USING (current_setting('ludy.ctx_seal', true) IS NOT NULL);
           CREATE POLICY p_dyn_guc ON probe_3771.t FOR SELECT USING (current_setting('ludy.' || 'ctx', true) IS NOT NULL);
           CREATE POLICY p_pg_settings ON probe_3771.t FOR SELECT USING (EXISTS (SELECT 1 FROM pg_catalog.pg_settings WHERE name LIKE '%ctx%'));
           CREATE POLICY p_view_ctx ON probe_3771.t FOR SELECT USING (EXISTS (SELECT 1 FROM probe_3771.v_ctx WHERE kind = 'mcp_company'));
           CREATE POLICY p_view_chain ON probe_3771.t FOR SELECT USING (EXISTS (SELECT 1 FROM probe_3771.v_chain WHERE kind = 'mcp_company'));
           CREATE POLICY p_view_with_check ON probe_3771.t FOR INSERT WITH CHECK (EXISTS (SELECT 1 FROM probe_3771.v_ludy_guc WHERE kind = 'mcp_company'));
           CREATE POLICY p_view_fn ON probe_3771.t FOR SELECT USING (EXISTS (SELECT 1 FROM probe_3771.v_via_fn WHERE kind = 'mcp_company'));
           CREATE POLICY p_matview ON probe_3771.t FOR SELECT USING (EXISTS (SELECT 1 FROM probe_3771.mv_ctx WHERE kind = 'mcp_company'));
           CREATE POLICY p_fn_sql ON probe_3771.t FOR SELECT USING (probe_3771.fn_sql() = 'mcp_company');
           CREATE POLICY p_fn_plpgsql ON probe_3771.t FOR SELECT USING (probe_3771.fn_plpgsql() = 'mcp_company');
           CREATE POLICY p_fn_chain ON probe_3771.t FOR SELECT USING (probe_3771.fn_chain() = 'mcp_company');
           CREATE POLICY p_fn_view ON probe_3771.t FOR SELECT USING (probe_3771.fn_via_view());
           CREATE POLICY p_fn_comment_call ON probe_3771.t FOR SELECT USING (probe_3771.fn_comment_call() = 'mcp_company');
           CREATE POLICY p_fn_quoted_guc ON probe_3771.t FOR SELECT USING (probe_3771.fn_quoted_guc() = 'mcp_company');
           CREATE POLICY p_fn_dollar_block ON probe_3771.t FOR SELECT USING (probe_3771.fn_dollar_block() = 'mcp_company');
           CREATE POLICY p_fn_dollar_line ON probe_3771.t FOR SELECT USING (probe_3771.fn_dollar_line() = 'mcp_company');
           CREATE POLICY p_fn_cr_comment ON probe_3771.t FOR SELECT USING (probe_3771.fn_cr_comment() = 'mcp_company');
           CREATE POLICY p_fn_ident_dollar ON probe_3771.t FOR SELECT USING (probe_3771.fn_ident_dollar() = 'mcp_company');
           CREATE POLICY p_fn_utf8_dollar ON probe_3771.t FOR SELECT USING (probe_3771.fn_utf8_dollar() = 'mcp_company');
           CREATE POLICY p_fn_escape_continue ON probe_3771.t FOR SELECT USING (probe_3771.fn_escape_continue() = 'mcp_company');
           CREATE POLICY p_fn_case_escape ON probe_3771.t FOR SELECT USING (probe_3771.fn_case_escape_traps() = 'mcp_company');
           CREATE POLICY p_fn_std_strings ON probe_3771.t FOR SELECT USING (probe_3771.fn_std_strings());
           CREATE POLICY p_fn_pos_params ON probe_3771.t FOR SELECT USING (probe_3771.fn_pos_params(NULL, NULL) = 'mcp_company');
           CREATE POLICY p_fn_atomic_sql ON probe_3771.t FOR SELECT USING (probe_3771.fn_atomic_sql() = 'mcp_company');
           CREATE POLICY p_fn_dollar_apostrophe ON probe_3771.t FOR SELECT USING (probe_3771.fn_dollar_apostrophe() = 'mcp_company');
           CREATE POLICY p_fn_escape_quote ON probe_3771.t FOR SELECT USING (probe_3771.fn_escape_quote() = 'mcp_company');
           CREATE POLICY p_fn_quoted_ident ON probe_3771.t FOR SELECT USING (probe_3771.fn_quoted_ident_traps() = 'mcp_company');
           CREATE POLICY p_fn_dollar_acting ON probe_3771.t FOR SELECT USING (probe_3771.fn_dollar_acting() IS NOT NULL);
           CREATE POLICY p_mcp_member_leak ON probe_3771.t FOR SELECT USING (${activeKernel}.ctx_mcp_member_id() IS NOT NULL);
           CREATE POLICY p_spoof_std ON probe_3771.t FOR SELECT USING (org_id = probe_3771.ctx_org_id());
           CREATE POLICY p_spoof_mcp ON probe_3771.t FOR SELECT USING (probe_3771.ctx_mcp_engage_write());
           CREATE POLICY p_wrap_mcp ON probe_3771.t FOR SELECT USING (probe_3771.fn_wrap_engage());
           CREATE POLICY p_ok ON probe_3771.t FOR SELECT USING (
             org_id = ${activeKernel}.ctx_org_id()
             AND EXISTS (SELECT 1 FROM probe_3771.v_ok)
             AND current_setting('application_name', true) <> 'blocked'
           );`,
        );
        // Also verify an unqualified bare ctx_verified() call, Unicode-escaped identifier U&"...", and tampered allowlisted policies are caught.
        await rawQuery(c, "SET LOCAL search_path = probe_3771, pg_catalog");
        await rawQuery(c, `CREATE FUNCTION probe_3771.fn_unicode() RETURNS text LANGUAGE sql STABLE AS $$ SELECT U&"\\0063tx_verified"() ->> 'kind' $$`);
        await rawQuery(c, `CREATE POLICY p_fn_unicode ON probe_3771.t FOR SELECT USING (probe_3771.fn_unicode() = 'mcp_company')`);
        await rawQuery(c, `CREATE POLICY p_bare_ctx ON probe_3771.t FOR SELECT USING ((ctx_verified() ->> 'kind') = 'mcp_company')`);
        await rawQuery(c, "SET LOCAL search_path = pg_catalog, pg_temp");
        await rawQuery(c, `DROP POLICY meeting_result_read ON ${activeMeetings}.meeting_result`);
        await rawQuery(
          c,
          `CREATE POLICY meeting_result_read ON ${activeMeetings}.meeting_result AS RESTRICTIVE FOR SELECT TO ${tenantRole}
           USING (((SELECT ${activeKernel}.ctx_verified() ->> 'kind') = 'mcp_company') OR EXISTS (SELECT 1 FROM probe_3771.v_ctx))`,
        );
        await rawQuery(c, `DROP POLICY mcp_sealed_closed ON ${activeKernel}.mail_event`);
        await rawQuery(
          c,
          `CREATE POLICY mcp_sealed_closed ON ${activeKernel}.mail_event AS RESTRICTIVE FOR ALL TO ${tenantRole}
           USING (pg_catalog.left(((SELECT ${activeKernel}.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_' OR true)`,
        );
        const scan = await scanPolicyContextReads(c, dbIds);
        const briefingForProbe = await briefingObjects(scan, c);
        return {
          taintedViews: scan.taintedViewRawNames
            .filter((v) => !briefingForProbe.allowedLookupRawViews.includes(v))
            .sort(),
          readers: scan.readers,
          flagged: readsSealedMember(scan.policies, undefined, briefingForProbe.allowedRawTables)
            .map((p) => `${p.t}.${p.n}`)
            .sort(),
          policies: scan.policies,
          briefingAllowedTables: briefingForProbe.allowedRawTables,
        };
      } finally {
        await rawQuery(c, "ROLLBACK").catch(() => {});
      }
    });

    expect(result.taintedViews).toEqual([
      "probe_3771.mv_ctx",
      "probe_3771.v_chain",
      "probe_3771.v_crove_guc",
      "probe_3771.v_ctx",
      "probe_3771.v_ludy_guc",
      "probe_3771.v_via_fn",
    ]);
    expect(result.readers).toEqual(["probe_3771.fn_dollar_acting()"]);
    const expectedPoliciesForProbe = await expectedMemberPolicies();
    const expectedProbePolicyKeys = new Set(expectedPoliciesForProbe.map(([t, n]) => `${t}.${n}`));
    const probeTamperedOnly = [
      "ludy_kernel.mail_event.mcp_sealed_closed",
      "ludy_meetings.meeting_result.meeting_result_read",
      "probe_3771.t.p_bare_ctx",
      "probe_3771.t.p_crove_guc",
      "probe_3771.t.p_ctx",
      "probe_3771.t.p_dyn_guc",
      "probe_3771.t.p_fn_atomic_sql",
      "probe_3771.t.p_fn_case_escape",
      "probe_3771.t.p_fn_chain",
      "probe_3771.t.p_fn_comment_call",
      "probe_3771.t.p_fn_cr_comment",
      "probe_3771.t.p_fn_dollar_acting",
      "probe_3771.t.p_fn_dollar_apostrophe",
      "probe_3771.t.p_fn_dollar_block",
      "probe_3771.t.p_fn_dollar_line",
      "probe_3771.t.p_fn_escape_continue",
      "probe_3771.t.p_fn_escape_quote",
      "probe_3771.t.p_fn_ident_dollar",
      "probe_3771.t.p_fn_plpgsql",
      "probe_3771.t.p_fn_pos_params",
      "probe_3771.t.p_fn_quoted_guc",
      "probe_3771.t.p_fn_quoted_ident",
      "probe_3771.t.p_fn_sql",
      "probe_3771.t.p_fn_std_strings",
      "probe_3771.t.p_fn_unicode",
      "probe_3771.t.p_fn_utf8_dollar",
      "probe_3771.t.p_fn_view",
      "probe_3771.t.p_ludy_guc",
      "probe_3771.t.p_matview",
      "probe_3771.t.p_mcp_member_leak",
      "probe_3771.t.p_pg_settings",
      "probe_3771.t.p_seal_guc",
      "probe_3771.t.p_spoof_mcp",
      "probe_3771.t.p_spoof_std",
      "probe_3771.t.p_view_chain",
      "probe_3771.t.p_view_ctx",
      "probe_3771.t.p_view_fn",
      "probe_3771.t.p_view_with_check",
      "probe_3771.t.p_wrap_mcp",
    ];
    const expectedFlagged = [
      ...new Set([
        ...expectedPoliciesForProbe.map(([t, n]) => `${t}.${n}`),
        ...probeTamperedOnly,
      ]),
    ].sort();
    expect(result.flagged).toEqual(expectedFlagged);
    expect(result.flagged).not.toContain("probe_3771.t.p_ok");
    const forbiddenFlagged = result.policies
      .filter((p) => hasForbiddenSealedRead(p, expectedProbePolicyKeys, new Set(result.taintedViews), result.briefingAllowedTables))
      .map((p) => `${p.t}.${p.n}`)
      .sort();
    expect(forbiddenFlagged).toEqual([...probeTamperedOnly].sort());
    expect(forbiddenFlagged).not.toContain("probe_3771.t.p_ok");
  });

  it("audits real PG17 security_invoker lookup views via rawQuery and pg_depend without canonicalizing active kernel schemas", async () => {
    const activeKernel = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    await admin(async (c) => {
      await rawQuery(c, "BEGIN");
      try {
        const pre = (
          await rawQuery<{ has_helper: boolean; has_catalog: boolean; has_crove_procs: boolean }>(
            c,
            `SELECT to_regprocedure($1) IS NOT NULL AS has_helper,
                    to_regclass($2) IS NOT NULL AS has_catalog,
                    (to_regprocedure('crove_kernel.ctx_org_id()') IS NOT NULL OR to_regprocedure('crove_kernel.ctx_briefing_user_id()') IS NOT NULL) AS has_crove_procs`,
            [`${activeKernel}.ctx_briefing_user_id()`, `${activeKernel}.member_briefing_table`],
          )
        ).rows[0]!;
        if (!pre.has_helper) {
          await rawQuery(
            c,
            `CREATE FUNCTION ${activeKernel}.ctx_briefing_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$
               SELECT CASE WHEN (${activeKernel}.ctx_verified() ->> 'kind') = 'member_briefing'
                           THEN (${activeKernel}.ctx_verified() ->> 'member')::uuid
                           ELSE NULL::uuid END
             $$`,
          );
        }
        await rawQuery(
          c,
          `CREATE SCHEMA probe_brief;
           CREATE TABLE probe_brief.src (org_id uuid, user_id uuid, display_name text);
           CREATE VIEW probe_brief.v_clean_lookup WITH (security_invoker = true, security_barrier = true) AS
             SELECT org_id, user_id, display_name
             FROM probe_brief.src
             WHERE org_id = (SELECT ${activeKernel}.ctx_org_id())
               AND user_id = (SELECT ${activeKernel}.ctx_briefing_user_id());
           CREATE VIEW probe_brief.v_barrier_only WITH (security_barrier = true) AS
             SELECT org_id, user_id, display_name
             FROM probe_brief.src
             WHERE org_id = (SELECT ${activeKernel}.ctx_org_id())
               AND user_id = (SELECT ${activeKernel}.ctx_briefing_user_id());
           CREATE VIEW probe_brief.v_unbound_org WITH (security_invoker = true, security_barrier = true) AS
             SELECT org_id, user_id, display_name
             FROM probe_brief.src
             WHERE ${activeKernel}.ctx_org_id() IS NOT NULL
               AND user_id = (SELECT ${activeKernel}.ctx_briefing_user_id());
           CREATE SCHEMA probe_decoy;
           CREATE FUNCTION probe_decoy.ctx_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
           CREATE FUNCTION probe_decoy.ctx_briefing_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
           CREATE VIEW probe_brief.v_decoy WITH (security_invoker = true, security_barrier = true) AS
             SELECT org_id, user_id, display_name
             FROM probe_brief.src
             WHERE org_id = (SELECT probe_decoy.ctx_org_id())
               AND user_id = (SELECT probe_decoy.ctx_briefing_user_id());`,
        );
        const testCroveDecoy = activeKernel !== "crove_kernel" && !pre.has_crove_procs;
        if (testCroveDecoy) {
          await rawQuery(
            c,
            `CREATE SCHEMA IF NOT EXISTS crove_kernel;
             CREATE FUNCTION crove_kernel.ctx_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
             CREATE FUNCTION crove_kernel.ctx_briefing_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$
               SELECT (${activeKernel}.ctx_verified() ->> 'member')::uuid
             $$;
             CREATE VIEW probe_brief.v_crove_decoy WITH (security_invoker = true, security_barrier = true) AS
               SELECT org_id, user_id, display_name
               FROM probe_brief.src
               WHERE org_id = (SELECT crove_kernel.ctx_org_id())
                 AND user_id = (SELECT crove_kernel.ctx_briefing_user_id());`,
          );
        }
        if (!pre.has_catalog) {
          await rawQuery(
            c,
            `CREATE TABLE ${activeKernel}.member_briefing_table (table_name text PRIMARY KEY, mode text NOT NULL);
             INSERT INTO ${activeKernel}.member_briefing_table (table_name, mode) VALUES ('probe_brief.v_clean_lookup', 'read');`,
          );
        }

        const scan = await scanPolicyContextReads(c, dbIds);
        const readRawViewMeta = async (viewName: string) =>
          (
            await rawQuery<{ reloptions: string[] | null; view_def: string | null }>(
              c,
              `SELECT c.reloptions, pg_catalog.pg_get_viewdef(c.oid, true) AS view_def
               FROM pg_catalog.pg_class c
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'probe_brief' AND c.relname = $1`,
              [viewName],
            )
          ).rows[0]!;

        const checkView = async (viewName: string) => {
          const meta = await readRawViewMeta(viewName);
          const scannedView = scan.scannedViews.find((v) => v.name === `probe_brief.${viewName}`);
          expect(scannedView, `scanned view for probe_brief.${viewName}`).toBeDefined();
          if (!scannedView) throw new Error(`scanned view for probe_brief.${viewName} missing`);
          const prettyOk = isAllowedBriefingLookupView({
            viewDef: meta.view_def ?? "",
            reloptions: meta.reloptions,
            taintedViewDeps: scannedView.taintedViewDeps,
            taintedFnDeps: scannedView.taintedFnDeps,
            hasActiveOrgBindDep: scannedView.hasActiveOrgBindDep,
            activeKernelSchema: activeKernel,
          });
          const unprettyOk = isAllowedBriefingLookupView({
            viewDef: scannedView.def,
            reloptions: meta.reloptions,
            taintedViewDeps: scannedView.taintedViewDeps,
            taintedFnDeps: scannedView.taintedFnDeps,
            hasActiveOrgBindDep: scannedView.hasActiveOrgBindDep,
            activeKernelSchema: activeKernel,
          });
          return { meta, scannedView, prettyOk, unprettyOk };
        };

        const clean = await checkView("v_clean_lookup");
        expect(clean.meta.view_def ?? "", "rawQuery preserves active kernel schema in pretty viewdef").toContain(
          `${activeKernel}.ctx_briefing_user_id()`,
        );
        if (activeKernel !== "crove_kernel") {
          expect(clean.meta.view_def ?? "", "rawQuery must not canonicalize active kernel schema to crove_kernel").not.toContain(
            "crove_kernel.",
          );
        }
        expect(clean.prettyOk, "PG17 pretty viewdef passes for active-schema initPlan lookup view").toBe(true);
        expect(clean.unprettyOk, "PG17 canonical viewdef passes for active-schema initPlan lookup view").toBe(true);

        const barrierOnly = await checkView("v_barrier_only");
        expect(barrierOnly.prettyOk, "barrier-only lookup view without security_invoker rejected on pretty viewdef").toBe(false);
        expect(barrierOnly.unprettyOk, "barrier-only lookup view without security_invoker rejected on canonical viewdef").toBe(false);
        expect(scan.taintedViews, "barrier-only lookup view remains in taintedViews").toContain("probe_brief.v_barrier_only");

        const unboundOrg = await checkView("v_unbound_org");
        expect(unboundOrg.scannedView.hasActiveOrgBindDep, "unbound org view still has ctx_org_id pg_depend").toBe(true);
        expect(unboundOrg.prettyOk, "unbound org view without org_id equality rejected on pretty viewdef").toBe(false);
        expect(unboundOrg.unprettyOk, "unbound org view without org_id equality rejected on canonical viewdef").toBe(false);
        expect(scan.taintedViews, "unbound org view remains in taintedViews").toContain("probe_brief.v_unbound_org");

        if (!pre.has_catalog) {
          const briefing = await briefingObjects(scan, c);
          expect(briefing.allowedLookupViews, "briefingObjects admits verified clean lookup view").toEqual([
            "probe_brief.v_clean_lookup",
          ]);
        }

        const decoy = await checkView("v_decoy");
        expect(decoy.prettyOk, "non-kernel decoy lookup view rejected on pretty viewdef").toBe(false);
        expect(decoy.unprettyOk, "non-kernel decoy lookup view rejected on canonical viewdef").toBe(false);
        expect(decoy.scannedView.hasActiveOrgBindDep, "decoy lacks active ctx_org_id pg_depend").toBe(false);

        if (testCroveDecoy) {
          const croveDecoy = await checkView("v_crove_decoy");
          expect(croveDecoy.prettyOk, "crove_kernel decoy rejected under ludy_kernel pretty viewdef").toBe(false);
          expect(croveDecoy.unprettyOk, "crove_kernel decoy rejected under ludy_kernel canonical viewdef").toBe(false);
          expect(croveDecoy.scannedView.hasActiveOrgBindDep, "crove_kernel decoy lacks ludy_kernel.ctx_org_id pg_depend").toBe(
            false,
          );
          expect(scan.taintedViews, "crove_kernel decoy remains in taintedViews").toContain("probe_brief.v_crove_decoy");
        }
      } finally {
        await rawQuery(c, "ROLLBACK").catch(() => {});
      }

      if (activeKernel !== "crove_kernel") {
        await rawQuery(c, "BEGIN");
        try {
          const preTwin = (
            await rawQuery<{ has_helper: boolean; has_catalog: boolean }>(
              c,
              `SELECT to_regprocedure($1) IS NOT NULL AS has_helper,
                      to_regclass($2) IS NOT NULL AS has_catalog`,
              [`${activeKernel}.ctx_briefing_user_id()`, `${activeKernel}.member_briefing_table`],
            )
          ).rows[0]!;
          if (!preTwin.has_helper) {
            await rawQuery(
              c,
              `CREATE FUNCTION ${activeKernel}.ctx_briefing_user_id() RETURNS uuid LANGUAGE sql STABLE AS $$
                 SELECT CASE WHEN (${activeKernel}.ctx_verified() ->> 'kind') = 'member_briefing'
                             THEN (${activeKernel}.ctx_verified() ->> 'member')::uuid
                             ELSE NULL::uuid END
               $$`,
            );
          }
          await rawQuery(
            c,
            `CREATE SCHEMA probe_brief_twin;
             CREATE TABLE probe_brief_twin.src (org_id uuid, user_id uuid, display_name text);
             CREATE SCHEMA IF NOT EXISTS crove_kernel;
             CREATE VIEW ${activeKernel}.v_probe_twin_lookup WITH (security_invoker = true, security_barrier = true) AS
               SELECT org_id, user_id, display_name
               FROM probe_brief_twin.src
               WHERE org_id = (SELECT ${activeKernel}.ctx_org_id())
                 AND user_id = (SELECT ${activeKernel}.ctx_briefing_user_id());
             CREATE VIEW crove_kernel.v_probe_twin_lookup WITH (security_barrier = true) AS
               SELECT org_id, user_id, display_name
               FROM probe_brief_twin.src
               WHERE org_id = (SELECT ${activeKernel}.ctx_org_id())
                 AND user_id = (SELECT ${activeKernel}.ctx_briefing_user_id());`,
          );
          let catalogPrepared = false;
          if (!preTwin.has_catalog) {
            await rawQuery(
              c,
              `CREATE TABLE ${activeKernel}.member_briefing_table (table_name text PRIMARY KEY, mode text NOT NULL);
               INSERT INTO ${activeKernel}.member_briefing_table (table_name, mode)
               VALUES ('${activeKernel}.v_probe_twin_lookup', 'read');`,
            );
            catalogPrepared = true;
          } else {
            const existingLookup = await rawQuery<{ table_name: string }>(
              c,
              `SELECT table_name FROM ${activeKernel}.member_briefing_table
               WHERE table_name !~ '^(crove|ludy)_meetings\\.'
               ORDER BY 1`,
            );
            if (existingLookup.rows.length === 1) {
              await rawQuery(
                c,
                `UPDATE ${activeKernel}.member_briefing_table SET table_name = $1 WHERE table_name = $2`,
                [`${activeKernel}.v_probe_twin_lookup`, existingLookup.rows[0]!.table_name],
              );
              catalogPrepared = true;
            } else if (existingLookup.rows.length === 0) {
              const catCols = (
                await rawQuery<{ column_name: string }>(
                  c,
                  `SELECT column_name FROM information_schema.columns
                   WHERE table_schema = $1 AND table_name = 'member_briefing_table'`,
                  [activeKernel],
                )
              ).rows.map((r) => r.column_name);
              if (catCols.includes("adr")) {
                await rawQuery(
                  c,
                  `INSERT INTO ${activeKernel}.member_briefing_table (table_name, mode, adr)
                   VALUES ($1, 'read', 'ADR-0049')`,
                  [`${activeKernel}.v_probe_twin_lookup`],
                );
                catalogPrepared = true;
              } else if (catCols.includes("table_name") && catCols.includes("mode")) {
                await rawQuery(
                  c,
                  `INSERT INTO ${activeKernel}.member_briefing_table (table_name, mode)
                   VALUES ($1, 'read')`,
                  [`${activeKernel}.v_probe_twin_lookup`],
                );
                catalogPrepared = true;
              }
            }
          }
          const twinScan = await scanPolicyContextReads(c, dbIds);
          const activeTwinScanned = twinScan.scannedViews.find(
            (v) => v.rawName === `${activeKernel}.v_probe_twin_lookup`,
          );
          const rogueTwinScanned = twinScan.scannedViews.find(
            (v) => v.rawName === "crove_kernel.v_probe_twin_lookup",
          );
          expect(activeTwinScanned, "active-schema clean twin view must appear by rawName").toBeDefined();
          expect(rogueTwinScanned, "crove_kernel non-invoker twin view must appear by rawName").toBeDefined();
          expect(
            twinScan.taintedViewRawNames,
            "active-schema clean twin view appears in raw tainted views before allowlisting",
          ).toContain(`${activeKernel}.v_probe_twin_lookup`);
          expect(
            twinScan.taintedViewRawNames,
            "crove_kernel non-invoker twin view appears in raw tainted views",
          ).toContain("crove_kernel.v_probe_twin_lookup");
          if (!activeTwinScanned || !rogueTwinScanned) {
            throw new Error("brand-twin views missing from scannedViews");
          }
          const readTwinMeta = async (schema: string, viewName: string) =>
            (
              await rawQuery<{ reloptions: string[] | null; view_def: string | null }>(
                c,
                `SELECT c.reloptions, pg_catalog.pg_get_viewdef(c.oid, true) AS view_def
                 FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = $1 AND c.relname = $2`,
                [schema, viewName],
              )
            ).rows[0]!;
          const activeTwinMeta = await readTwinMeta(activeKernel, "v_probe_twin_lookup");
          const rogueTwinMeta = await readTwinMeta("crove_kernel", "v_probe_twin_lookup");
          expect(
            isAllowedBriefingLookupView({
              viewDef: activeTwinMeta.view_def ?? "",
              reloptions: activeTwinMeta.reloptions,
              taintedViewDeps: activeTwinScanned.taintedViewDeps,
              taintedFnDeps: activeTwinScanned.taintedFnDeps,
              hasActiveOrgBindDep: activeTwinScanned.hasActiveOrgBindDep,
              activeKernelSchema: activeKernel,
            }),
            "active-schema clean invoker twin passes lookup view audit",
          ).toBe(true);
          expect(
            isAllowedBriefingLookupView({
              viewDef: rogueTwinMeta.view_def ?? "",
              reloptions: rogueTwinMeta.reloptions,
              taintedViewDeps: rogueTwinScanned.taintedViewDeps,
              taintedFnDeps: rogueTwinScanned.taintedFnDeps,
              hasActiveOrgBindDep: rogueTwinScanned.hasActiveOrgBindDep,
              activeKernelSchema: activeKernel,
            }),
            "same-name crove_kernel non-invoker twin fails lookup view audit",
          ).toBe(false);
          if (catalogPrepared) {
            const twinBriefing = await briefingObjects(twinScan, c);
            expect(
              twinBriefing.allowedLookupRawViews,
              "briefingObjects admits only active-schema clean lookup twin",
            ).toEqual([`${activeKernel}.v_probe_twin_lookup`]);
            const unexcusedTaintedRaw = twinScan.taintedViewRawNames.filter(
              (v) => !twinBriefing.allowedLookupRawViews.includes(v),
            );
            expect(
              unexcusedTaintedRaw,
              "same-name crove_kernel non-invoker twin stays flagged after raw-name filtering",
            ).toContain("crove_kernel.v_probe_twin_lookup");
            expect(
              unexcusedTaintedRaw,
              "active-schema clean lookup twin is excluded after raw-name filtering",
            ).not.toContain(`${activeKernel}.v_probe_twin_lookup`);
          }
        } finally {
          await rawQuery(c, "ROLLBACK").catch(() => {});
        }
      }
    });
  });

  it("catches tampered briefing_sealed_closed polroles in real PostgreSQL", async () => {
    const activeKernel = dbIds ? dbIds.schema("kernel") : "ludy_kernel";
    const tenantRole = dbIds ? dbIds.role("tenant") : "ludy_tenant";
    const workerRole = dbIds ? dbIds.role("worker") : "ludy_worker";
    await admin(async (c) => {
      await rawQuery(c, "BEGIN");
      try {
        for (const [label, roleClause, expectedRawRoles, expectedCanonRoles] of [
          ["TO PUBLIC", "TO PUBLIC", ["public"], ["public"]],
          [`TO ${workerRole}`, `TO ${workerRole}`, [workerRole], ["ludy_worker"]],
          [`TO ${tenantRole}, ${workerRole}`, `TO ${tenantRole}, ${workerRole}`, [tenantRole, workerRole].sort(), ["ludy_tenant", "ludy_worker"].sort()],
        ] as const) {
          await rawQuery(c, `DROP POLICY IF EXISTS briefing_sealed_closed ON ${activeKernel}.ai_run`);
          await rawQuery(
            c,
            `CREATE POLICY briefing_sealed_closed ON ${activeKernel}.ai_run AS RESTRICTIVE FOR ALL ${roleClause}
             USING (((SELECT ${activeKernel}.ctx_verified() ->> 'kind') IS DISTINCT FROM 'member_briefing'))
             WITH CHECK (((SELECT ${activeKernel}.ctx_verified() ->> 'kind') IS DISTINCT FROM 'member_briefing'))`,
          );
          const scan = await scanPolicyContextReads(c, dbIds);
          const scanned = scan.policies.find(
            (p) => p.rawT === `${activeKernel}.ai_run` && p.n === "briefing_sealed_closed",
          );
          expect(scanned, `${label}: scanned policy present`).toBeDefined();
          expect(scanned?.rawRoles, `${label}: rawRoles`).toEqual([...expectedRawRoles]);
          expect(scanned?.roles, `${label}: canonical roles`).toEqual([...expectedCanonRoles]);
          expect(
            readsSealedMember([scanned!]).map((p) => `${p.t}.${p.n}`),
            `${label}: flagged by readsSealedMember`,
          ).toEqual(["ludy_kernel.ai_run.briefing_sealed_closed"]);
          expect(hasForbiddenSealedRead(scanned!, new Set()), `${label}: flagged by hasForbiddenSealedRead`).toBe(true);
        }
      } finally {
        await rawQuery(c, "ROLLBACK").catch(() => {});
      }
    });
  });

  // ---- The catalog -----------------------------------------------------------------------------------------------------------
  it("holds only the catalog's tables, matches the policies in both directions, and is written by no login", async () => {
    // The catalog and the entry arrive together: one without the other is a half-built stage B.
    expect(has.catalog, "the catalog exists exactly when the entry does").toBe(
      has.entry,
    );
    const catalog = await readCatalogTables();
    for (const [table, mode] of Object.entries(CORE_CATALOG)) {
      expect(
        catalog.find((r) => r.table_name === table)?.mode,
        `core catalog table ${table}`,
      ).toBe(mode);
    }
    for (const row of catalog) {
      expect(CATALOG[row.table_name], `catalog row ${row.table_name}`).toBe(
        row.mode,
      );
      expect(
        row.table_name === "ludy_kernel.party" || row.table_name.startsWith("ludy_crm."),
        `${row.table_name}: party and CRM tables must never enter member_vy_table`,
      ).toBe(false);
    }
    const tables = (
      await admin((c) =>
        c.query<{ t: string; cmd: string }>(
          `SELECT DISTINCT p.polrelid::regclass::text AS t, p.polcmd::text AS cmd FROM pg_policy p
           WHERE coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') ~* 'ctx_acting_user_id'`,
        ),
      )
    ).rows;
    expect(
      [...new Set(tables.map((r) => r.t))].sort(),
      "policies that read the helper, against the catalog's tables",
    ).toEqual(catalog.map((r) => r.table_name).sort());
    for (const row of tables.filter((p) => p.cmd !== "r")) {
      expect(
        catalog.find((r) => r.table_name === row.t)?.mode,
        `${row.t} has a write-covering policy that reads the helper`,
      ).toBe("write");
    }
    // Every crove_* role that is not a superuser (a login, a tenant role, the auth reader, the prober, the reporter): none writes the catalog,
    // by table privilege or by a column privilege.
    const privileges = await admin((c) =>
      c.query<{ r: string; p: string }>(
        `SELECT r.rolname AS r, p AS p FROM pg_roles r, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
         WHERE ((r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%') AND r.rolname NOT LIKE '%\\_test\\_%' AND r.rolname NOT LIKE 'crove\\_test%' AND r.rolname NOT LIKE 'ludy\\_test%' AND r.rolname <> 'ludy_migrate_test') AND NOT r.rolsuper
           AND (has_table_privilege(r.rolname, 'ludy_kernel.member_vy_table', p)
                OR (p IN ('INSERT', 'UPDATE') AND has_any_column_privilege(r.rolname, 'ludy_kernel.member_vy_table', p)))`,
      ),
    );
    expect(privileges.rows, "roles that can write the catalog").toEqual([]);
    for (const login of ["ludy_app", "ludy_worker"]) {
      const written = await outcome(
        inContext(
          login === "ludy_app" ? appUrl : workerUrl,
          userEnter(users.owner),
          (c) =>
            c.query(
              "INSERT INTO ludy_kernel.member_vy_table (table_name, mode, adr) VALUES ('ludy_meetings.transcript_segment', 'write', 'ADR-0049')",
            ),
        ),
      );
      expect(written, `${login} inserting a catalog row`).toMatchObject({
        ok: false,
        code: "42501",
      });
    }
  });

  // ---- The entry -----------------------------------------------------------------------------------------------------------
  it("enters a member-mode context for a live run of an active member, with the member's own rights and the sealed shape", async () => {
    const run = await liveRun("limited");
    const seal = await inContext(
      workerUrl,
      memberEnter(run.agentId, run.runId),
      sealOf,
    );
    // The member's role and entity scope are exactly what enter_user_context seals for them: an entity-limited member's Vy sees only those entities.
    const user = await inContext(appUrl, userEnter(users.limited), sealOf);
    expect(
      user.le_scope,
      "an entity-limited member has a scope to compare",
    ).toEqual([branch]);
    expect(seal).toMatchObject({
      org: orgId,
      actor: "agent",
      user: null,
      kind: "member_vy",
      member: users.limited,
      agent: run.agentId,
      run: run.runId,
      role: user.role,
      le_scope: user.le_scope,
      flags: [],
    });
    // The exact key set: a new field in the seal is a decision to review. The run starts tainted (nothing a model produced is trusted).
    expect(Object.keys(seal).sort(), "the seal's keys").toEqual([
      "actor",
      "agent",
      "flags",
      "kind",
      "le_scope",
      "max_risk",
      "member",
      "module",
      "org",
      "position",
      "role",
      "run",
      "tainted",
      "user",
      "v",
    ]);
    expect(seal.tainted, "a member-mode run is tainted").toBe(true);
    expect(seal.position ?? null, "a member's Vy holds no seat").toBeNull();
    expect(["R0", "R1"], "max_risk is R1 at most").toContain(seal.max_risk);
    const whole = await asVy("vyUser", (c) => sealOf(c));
    expect(whole).toMatchObject({
      kind: "member_vy",
      member: users.vyUser,
      le_scope: ["*"],
    });
  });

  it("refuses the entry, each with its own cause: org, agent, run, member and the other orgs", async () => {
    const refused = (
      o: { ok: boolean; code?: string; message?: string },
      why: string,
      re?: RegExp,
    ) => {
      expect(o, why).toMatchObject({ ok: false, code: "42501" });
      if (re) expect(o.message, `${why}: its code`).toMatch(re);
    };
    // Each change is undone, and the case uses a fresh run each time.
    const changed = async (apply: string, undo: string) => {
      const run = await liveRun("vyUser");
      await admin((c) =>
        c.query(
          apply.replaceAll("$RUN", run.runId).replaceAll("$AGENT", run.agentId),
        ),
      );
      try {
        return await outcome(
          inContext(
            workerUrl,
            memberEnter(run.agentId, run.runId),
            async () => "entered",
          ),
        );
      } finally {
        await admin((c) =>
          c.query(
            undo
              .replaceAll("$RUN", run.runId)
              .replaceAll("$AGENT", run.agentId),
          ),
        );
      }
    };
    const member = (set: string) =>
      `UPDATE ludy_kernel.tenant_member SET ${set} WHERE org_id = '${orgId}' AND user_id = '${users.vyUser}'`;
    refused(
      await changed(
        `SET session_replication_role = replica; UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = '${orgId}'`,
        `SET session_replication_role = replica; UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = '${orgId}'`,
      ),
      "an org that is not active",
      /TENANT_NOT_ACTIVE/,
    );
    refused(
      await changed(
        `UPDATE ludy_kernel.agent SET status = 'paused' WHERE org_id = '${orgId}' AND id = '$AGENT'`,
        `UPDATE ludy_kernel.agent SET status = 'active' WHERE org_id = '${orgId}' AND id = '$AGENT'`,
      ),
      "an agent that is not active",
      /AGENT_NOT_ACTIVE/,
    );
    refused(
      await changed(
        `UPDATE ludy_kernel.ai_run SET status = 'succeeded', finished_at = now() WHERE org_id = '${orgId}' AND id = '$RUN'`,
        `SELECT 1`,
      ),
      "a run that is no longer running",
      /AGENT_RUN_NOT_LIVE/,
    );
    refused(
      await changed(
        `SET LOCAL session_replication_role = replica; UPDATE ludy_kernel.ai_run SET started_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE org_id = '${orgId}' AND id = '$RUN'`,
        `SELECT 1`,
      ),
      "an expired run",
      /AGENT_RUN_NOT_LIVE/,
    );
    refused(
      await changed(member("role = 'viewer'"), member("role = 'member'")),
      "a member demoted to a viewer without a grant",
      /MEMBER_NOT_ACTIVE|VY_NOT_ALLOWED/,
    );
    refused(
      await changed(
        `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by) VALUES ('${orgId}', '${users.vyUser}', 'vy.use', false, '${users.owner}')`,
        `DELETE FROM ludy_kernel.member_permission_override WHERE org_id = '${orgId}' AND user_id = '${users.vyUser}'`,
      ),
      "a member whose vy.use is denied",
      /MEMBER_NOT_ACTIVE|VY_NOT_ALLOWED/,
    );
    refused(
      await changed(
        `UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = '${users.vyUser}'`,
        `UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = '${users.vyUser}'`,
      ),
      "a disabled account",
      /MEMBER_NOT_ACTIVE|VY_NOT_ALLOWED/,
    );
    refused(
      await changed(
        `DELETE FROM ludy_kernel.tenant_member WHERE org_id = '${orgId}' AND user_id = '${users.vyUser}'`,
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ('${orgId}', '${users.vyUser}', 'member')`,
      ),
      "a member who was removed",
      /MEMBER_NOT_ACTIVE|VY_NOT_ALLOWED/,
    );
    // The org-chart agent and another org's entry, and the API login, are refused by the same entry.
    const run = await liveRun("vyUser");
    refused(
      await outcome(
        inContext(
          workerUrl,
          memberEnter(orgChart.agentId, orgChart.runId),
          async () => 1,
        ),
      ),
      "an org-chart agent",
    );
    refused(
      await outcome(
        inContext(
          workerUrl,
          memberEnter(run.agentId, run.runId, otherOrg),
          async () => 1,
        ),
      ),
      "the member's agent named in another org",
    );
    refused(
      await outcome(
        inContext(
          workerUrl,
          memberEnter(run.agentId, orgChart.runId),
          async () => 1,
        ),
      ),
      "the member's agent with another agent's run",
    );
    refused(
      await outcome(
        inContext(
          workerUrl,
          memberEnter(run.agentId, randomUUID()),
          async () => 1,
        ),
      ),
      "a run that does not exist",
    );
    refused(
      await outcome(
        inContext(appUrl, memberEnter(run.agentId, run.runId), async () => 1),
      ),
      "the API login",
    );
    // Control: everything restored, the member's live run enters.
    expect(
      (await entry("vyUser")).ok,
      "the member's live run once everything is restored",
    ).toBe(true);
  });

  it("refuses the entry under an org, module or agent kill switch and under the global ai switch, and under a spent hard-stop budget", async () => {
    const engage = (scope: string, target: string) =>
      admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, $2, $3, $4) RETURNING id`,
              [orgId, scope, target, users.owner],
            )
          ).rows[0]?.id as string,
      );
    const release = (id: string) =>
      admin((c) =>
        c.query(
          `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3`,
          [orgId, users.owner, id],
        ),
      );
    const agentId = await ensureAgent("vyUser");
    for (const [scope, target] of [
      ["org", "*"],
      ["module", "notes"],
      ["agent", agentId],
    ] as const) {
      const id = await engage(scope, target);
      const refused = await entry("vyUser");
      expect(refused, `a ${scope} kill switch`).toMatchObject({
        ok: false,
        code: "42501",
      });
      expect(
        refused.ok ? "" : refused.message,
        `a ${scope} kill switch: its code`,
      ).toMatch(/KILL_SWITCH_ON/);
      await release(id);
      expect(
        (await entry("vyUser")).ok,
        `after releasing the ${scope} switch`,
      ).toBe(true);
    }
    const unrelated = await engage("module", "finance");
    expect(
      (await entry("vyUser")).ok,
      "a switch for another module stops nothing",
    ).toBe(true);
    await release(unrelated);
    const set = (engaged: boolean) =>
      admin((c) =>
        c.query(
          `SELECT ludy_kernel.global_kill_switch_set('ai', $1, 'diễn tập', 'ops')`,
          [engaged],
        ),
      );
    await set(true);
    try {
      const refused = await entry("vyUser");
      expect(refused, "the operator's global ai switch").toMatchObject({
        ok: false,
        code: "42501",
      });
      expect(refused.ok ? "" : refused.message).toMatch(/KILL_SWITCH_ON/);
    } finally {
      await set(false);
    }
    // A spent hard-stop budget at each scope refuses the entry (decision 6: per org, per module, per agent), and one for another module stops nothing.
    const withBudget = async (scope: string, target: string) => {
      const id = await admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, updated_by) VALUES ($1, $2, $3, 0, $4) RETURNING id`,
              [orgId, scope, target, users.owner],
            )
          ).rows[0]?.id as string,
      );
      try {
        return await entry("vyUser");
      } finally {
        await admin((c) =>
          c.query(
            `DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1 AND id = $2`,
            [orgId, id],
          ),
        );
      }
    };
    for (const [scope, target] of [
      ["org", "*"],
      ["module", "notes"],
      ["agent", agentId],
    ] as const) {
      const refused = await withBudget(scope, target);
      expect(
        refused,
        `a spent hard-stop budget for the ${scope}`,
      ).toMatchObject({ ok: false, code: "42501" });
      expect(refused.ok ? "" : refused.message).toMatch(/BUDGET_EXHAUSTED/);
    }
    expect(
      (await withBudget("module", "finance")).ok,
      "a spent budget for another module stops nothing",
    ).toBe(true);
    expect(
      (await entry("vyUser")).ok,
      "the member's live run once the budget is cleared",
    ).toBe(true);
  });

  it("takes FOR SHARE on the member's membership row, so a removal waits for an entering transaction (55P03)", async () => {
    const run = await liveRun("vyUser");
    const holder = createDbClient({ connectionString: workerUrl }, dbIds);
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await memberEnter(run.agentId, run.runId)(holder);
      // The entering transaction is still open: a second connection cannot take a row lock on the membership. A DELETE and a role change
      // (a demotion to a viewer) both wait, so the lock is FOR SHARE and not merely FOR KEY SHARE, which a role change would not meet.
      for (const [why, sql] of [
        [
          "a removal",
          `DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`,
        ],
        [
          "a demotion to a viewer",
          `UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`,
        ],
      ] as const) {
        const blocked = await outcome(
          admin(async (c) => {
            await c.query("BEGIN");
            await c.query("SET LOCAL lock_timeout = '400ms'");
            try {
              return await c.query(sql, [orgId, users.vyUser]);
            } finally {
              await c.query("ROLLBACK");
            }
          }),
        );
        expect(blocked, `${why} while an entry is open`).toMatchObject({
          ok: false,
          code: "55P03",
        });
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end();
    }
  });

  it("enters in a READ ONLY transaction without the membership lock, reads as the member and writes nothing", async () => {
    const run = await liveRun("vyUser");
    const mine = await addResult(run.runId, users.vyUser);
    const c = createDbClient({ connectionString: workerUrl }, dbIds);
    await c.connect();
    try {
      await c.query("BEGIN READ ONLY");
      await memberEnter(run.agentId, run.runId)(c);
      expect(
        await sealOf(c),
        "a read-only entry seals the same shape",
      ).toMatchObject({
        kind: "member_vy",
        member: users.vyUser,
        tainted: true,
      });
      const read = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.member_vy_result`,
      );
      expect(
        read.rows.map((r) => r.id),
        "a read-only member-mode context reads its member's results",
      ).toEqual([mine]);
      const write = await outcome(
        c.query(
          `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'x' WHERE id = $1`,
          [mine],
        ),
      );
      expect(write, "a write in a read-only transaction").toMatchObject({
        ok: false,
        code: "25006",
      });
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.end();
    }
  });

  it("seals tainted true whatever the run row says", async () => {
    const run = await liveRun("vyUser");
    await admin((a) =>
      a.query(
        `UPDATE ludy_kernel.ai_run SET tainted = false WHERE org_id = $1 AND id = $2`,
        [orgId, run.runId],
      ),
    );
    const seal = await inContext(
      workerUrl,
      memberEnter(run.agentId, run.runId),
      sealOf,
    );
    expect(seal.tainted, "the seal of a member-mode run").toBe(true);
  });

  it("keeps the 4-hour bound of a member Vy run when expires_at or started_at is updated later", async () => {
    const run = await liveRun("vyUser");
    const update = (set: string) =>
      outcome(
        admin((a) =>
          a.query(
            `UPDATE ludy_kernel.ai_run SET ${set} WHERE org_id = $1 AND id = $2`,
            [orgId, run.runId],
          ),
        ),
      );
    // Positive control: a later expiry inside the bound is accepted, so the refusals below are about the bound.
    expect(
      (await update("expires_at = started_at + interval '3 hours'")).ok,
      "expires_at inside 4 hours",
    ).toBe(true);
    expect(
      (await update("expires_at = started_at + interval '4 hours'")).ok,
      "expires_at at exactly 4 hours",
    ).toBe(true);
    for (const [why, set] of [
      ["expires_at a day after the start", "expires_at = started_at + interval '1 day'"],
      ["the start moved a day back", "started_at = started_at - interval '1 day'"],
      // Both moved a day forward (the new expiry is 3 hours after the new start): still counted from the original start.
      ["both timestamps moved a day forward", "started_at = started_at + interval '1 day', expires_at = started_at + interval '1 day 3 hours'"],
    ] as const) {
      const refused = await update(set);
      // Before the clean-up migration the trigger watched agent_id alone; the bound is expected from it on.
      expect(refused, why).toMatchObject({ ok: false, code: "23514" });
    }
  });

  // ---- Writes ----------------------------------------------------------------------------------------------------------------
  it("refuses a member-mode context every guarded table that is not a catalog 'write' table, enumerated from the catalog (AGENT_FORBIDDEN)", async () => {
    const tables = (
      await admin((c) =>
        c.query<{ name: string }>(
          `SELECT n.nspname || '.' || c.relname AS name
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE (n.nspname LIKE 'crove\\_%' OR n.nspname LIKE 'ludy\\_%') AND n.nspname <> 'ludy_meta' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
             AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'agent_write_guard' AND NOT t.tgisinternal AND t.tgenabled = 'O')
           ORDER BY 1`,
        ),
      )
    ).rows.map((r) => r.name);
    const catalogWrite = Object.entries(CATALOG)
      .filter(([, m]) => m === "write")
      .map(([t]) => t);
    const probed = tables.filter(
      (t) => !catalogWrite.includes(t) && !NARROW.includes(t),
    );
    expect(probed.length, "an enumeration with teeth").toBeGreaterThan(40);
    const run = await liveRun("vyUser");
    const refusals = await admin(async (c) => {
      const found: Array<[string, string]> = [];
      await c.query("BEGIN");
      try {
        await memberEnter(run.agentId, run.runId)(c);
        for (const name of probed) {
          await c.query("SAVEPOINT probe");
          const [schema, table] = name.split(".") as [string, string];
          const out = await c
            .query(`INSERT INTO ${schema}."${table}" DEFAULT VALUES`)
            .then(
              () => "inserted",
              (e: { message: string }) => e.message,
            );
          await c.query("ROLLBACK TO SAVEPOINT probe");
          found.push([name, out]);
        }
      } finally {
        await c.query("ROLLBACK");
      }
      return found;
    });
    expect(
      refusals.filter(([, out]) => out !== "AGENT_FORBIDDEN"),
      "tables that did not refuse with AGENT_FORBIDDEN",
    ).toEqual([]);
  });

  it("pins each exempt and narrow table by its own rule: audit detail, keys, wakeups, tasks, comments, activity, proposals, notifications, memory and notes", async () => {
    const taskId = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type) VALUES ($1, 'Việc', 'human', 'user') RETURNING id`,
            [orgId],
          )
        ).rows[0]?.id as string,
    );
    const forbidden = { ok: false, code: "42501", message: "AGENT_FORBIDDEN" };
    await asVy("vyUser", async (c, run) => {
      const attempt = async (sql: string, params: unknown[] = []) => {
        await c.query("SAVEPOINT s");
        const o = await outcome(c.query(sql, params));
        await c.query("ROLLBACK TO SAVEPOINT s");
        return o;
      };
      const audit = (
        detail: unknown,
        cols: { command?: string; target?: string | null; sha?: string; outcome?: string } = {},
      ) =>
        attempt(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, input_sha256, detail) VALUES ($1, 'agent', $2, $3, $4, $8, $5, $6, $7::jsonb)`,
          [
            orgId,
            run.agentId,
            cols.command ?? "kernel.member_vy.result.store",
            randomUUID(),
            cols.target === undefined ? null : cols.target,
            cols.sha ?? HASH,
            JSON.stringify(detail),
            cols.outcome ?? "ok",
          ],
        );
      // The audit row of this agent and run with ids, enums and numbers passes (the positive control): the real command, a 64-hex hash and a
      // detail of known shapes. Text anywhere else, in any column or key, never does, not even an ASCII slug a person could have typed.
      // The ids it names are the run's own: the run, the result row of the run and that result's subject. The write guard binds them to the run
      // (#2822), so a fixture that names another id would be refused; these pass whether or not the guard checks them yet.
      const ownSubject = randomUUID();
      const ownResult = await addResult(run.runId, users.vyUser, "running", ownSubject);
      const goodDetail = {
        agentRun: run.runId,
        runId: run.runId,
        resultId: ownResult,
        subjectId: ownSubject,
        subjectType: "note",
        feature: "notes.summary",
        status: "ready",
        bodyLength: 120,
      };
      // The runtime stores a keyed input hash ("k1:" and 64 hex) unless it runs in plain sha256 mode: both are hashes.
      const keyed = await audit(goodDetail, { sha: `k1:${HASH}` });
      expect(keyed.ok || keyed.message, "a keyed input hash").toBe(true);
      // The bounds are inclusive and a code the runtime raises passes (the controls for the negatives below).
      const edge = await audit({
        agentRun: run.runId,
        code: "AGENT_FORBIDDEN",
        errorCode: "AGENT_FORBIDDEN",
        rule: "P03",
        bodyLength: 10000000,
      });
      expect(
        edge.ok || edge.message,
        "a known code, a rule and a number at the bound",
      ).toBe(true);
      // The two member-mode commands and the one target type they use pass (the controls for the enumerated names).
      for (const [why, cols] of [
        ["the store command with its run as the target", { command: "kernel.member_vy.result.store", target: "kernel.ai_run" }],
        ["the audio command with no target", { command: "kernel.member_vy.meeting_audio.open" }],
      ] as const) {
        const ok = await audit(goodDetail, cols);
        expect(ok.ok || ok.message, why).toBe(true);
      }
      // The refusal of a command member mode may not run is audited (#2822 part 3c): outcome denied, a registered-command-shaped name, and a
      // detail of code, rule and agentRun only. The control first, then each way out of it.
      const denied = { agentRun: run.runId, code: "AGENT_FORBIDDEN", rule: "member_vy_context" };
      const deniedRow = await audit(denied, { command: "kernel.task.create", target: "kernel.task", outcome: "denied" });
      expect(deniedRow.ok || deniedRow.message, "a denied refusal row of a command outside kernel.member_vy").toBe(true);
      for (const [why, detail, cols] of [
        ["a denied row with a key off code, rule and agentRun", { ...denied, status: "ready" }, { command: "kernel.task.create", outcome: "denied" }],
        ["a denied row with an id key", { ...denied, resultId: randomUUID() }, { command: "kernel.task.create", outcome: "denied" }],
        ["a denied row with text in the code", { ...denied, code: "Gọi anh Nam 0909123456" }, { command: "kernel.task.create", outcome: "denied" }],
        ["a denied row of another run", { ...denied, agentRun: randomUUID() }, { command: "kernel.task.create", outcome: "denied" }],
        ["a denied row with text as the command", denied, { command: "Gọi anh Nam 0909123456", outcome: "denied" }],
        ["a denied row with an uppercase command", denied, { command: "Kernel.Task.Create", outcome: "denied" }],
        ["a denied row with text as the target type", denied, { command: "kernel.task.create", target: "Tóm tắt riêng", outcome: "denied" }],
        ["a failed row of a command outside kernel.member_vy", denied, { command: "kernel.task.create", outcome: "failed" }],
        ["an ok row of a command outside kernel.member_vy", denied, { command: "kernel.task.create", outcome: "ok" }],
      ] as const) {
        expect(await audit(detail, cols), why).toMatchObject(forbidden);
      }
      // The bound: twenty denied rows for one run (kept here, not rolled back), and the twenty-first is refused.
      for (let i = 0; i < 20; i++) {
        const kept = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES ($1, 'agent', $2, 'kernel.task.create', $3, 'denied', $4, $5::jsonb)`,
            [orgId, run.agentId, randomUUID(), HASH, JSON.stringify(denied)],
          ),
        );
        expect(kept.ok || kept.message, `denied row ${i + 1} of 20`).toBe(true);
      }
      expect(
        await audit(denied, { command: "kernel.task.create", outcome: "denied" }),
        "the twenty-first denied row of the run",
      ).toMatchObject(forbidden);
      const clean = await audit(goodDetail);
      expect(
        clean.ok || clean.message,
        "an audit row with ids and numbers only",
      ).toBe(true);
      for (const [why, detail, cols] of [
        [
          "planted text in a listed key",
          {
            agentRun: run.runId,
            feature: "Tóm tắt riêng: khách đề nghị giảm giá 12%",
          },
          {},
        ],
        [
          "an ASCII slug in feature",
          { agentRun: run.runId, feature: "goi_anh_Nam_0909123456" },
          {},
        ],
        [
          "an ASCII slug in status",
          { agentRun: run.runId, status: "goi_anh_Nam" },
          {},
        ],
        [
          "a code with digits",
          { agentRun: run.runId, code: "GOI_0909123456" },
          {},
        ],
        [
          "a rule that is none of the runtime's",
          { agentRun: run.runId, rule: "goi_anh_nam" },
          {},
        ],
        [
          "an id that is no uuid",
          { agentRun: run.runId, resultId: "khach-hang-Nam" },
          {},
        ],
        [
          "a code the runtime never raises",
          { agentRun: run.runId, code: "GOI_ANH_NAM" },
          {},
        ],
        [
          "an errorCode the runtime never raises",
          { agentRun: run.runId, errorCode: "GOI_ANH_NAM" },
          {},
        ],
        ["a fractional number", { agentRun: run.runId, bodyLength: 1.5 }, {}],
        [
          "a number over ten million",
          { agentRun: run.runId, bodyLength: 10000001 },
          {},
        ],
        ["a negative number", { agentRun: run.runId, bodyLength: -1 }, {}],
        ["a number as a string", { agentRun: run.runId, bodyLength: "12" }, {}],
        ["a key off the list", { agentRun: run.runId, summary: "x" }, {}],
        ["a nested value", { agentRun: run.runId, status: { a: 1 } }, {}],
        ["another run", { agentRun: randomUUID() }, {}],
        ["text in command", goodDetail, { command: "Gọi anh Nam 0909123456" }],
        [
          "a command off the member_vy names",
          goodDetail,
          { command: "kernel.task.create" },
        ],
        ["text in target_type", goodDetail, { target: "Tóm tắt riêng" }],
        // Shape-valid but not listed (#2822 part 3): the names are enumerated, so a command or a target type nobody declared for member mode is refused.
        [
          "a kernel.member_vy command that is not a member-mode command",
          goodDetail,
          { command: "kernel.member_vy.memory.save" },
        ],
        ["a slug target type that is not listed", goodDetail, { target: "kernel.task" }],
        [
          "text in input_sha256",
          goodDetail,
          { sha: "Tóm tắt riêng: khách đề nghị giảm giá 12%" },
        ],
        ["a hash of the wrong length", goodDetail, { sha: "x" }],
      ] as const) {
        expect(await audit(detail, cols), why).toMatchObject(forbidden);
      }
      expect(
        await attempt(`INSERT INTO ludy_kernel.agent_wakeup DEFAULT VALUES`),
        "a wakeup",
      ).toMatchObject(forbidden);
      // A member's Vy holds no seat, so a NULL seat matches a task nobody is assigned to: the org-chart claim rule would pass. It must not.
      // A task its run already holds a lease on (seeded as the superuser) is no way in either: no claim, no release, no comment.
      const heldTask = await admin(
        async (a) =>
          (
            await a.query<{ id: string }>(
              `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, status, checkout_run_id, lock_expires_at, fence) VALUES ($1, 'Việc đang giữ', 'human', 'user', 'in_progress', $2, now() + interval '10 minutes', 1) RETURNING id`,
              [orgId, run.runId],
            )
          ).rows[0]?.id as string,
      );
      for (const [why, sql, params] of [
        [
          "claiming an owner's unassigned task",
          `UPDATE ludy_kernel.task SET checkout_run_id = $2, fence = fence + 1, lock_expires_at = now() + interval '10 minutes', status = 'in_progress' WHERE id = $1`,
          [taskId, run.runId],
        ],
        [
          "releasing the lease its run holds",
          `UPDATE ludy_kernel.task SET checkout_run_id = NULL, lock_expires_at = NULL WHERE id = $1`,
          [heldTask],
        ],
        [
          "a comment as an agent on a task its run holds",
          `INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type) VALUES ($1, $2, 'Gọi anh Nam 0909123456', 'agent')`,
          [orgId, heldTask],
        ],
        [
          "a comment as a user on a task its run holds",
          `INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type) VALUES ($1, $2, 'x', 'user')`,
          [orgId, heldTask],
        ],
        [
          "a comment on an unassigned task",
          `INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type) VALUES ($1, $2, 'x', 'agent')`,
          [orgId, taskId],
        ],
      ] as const) {
        expect(await attempt(sql, [...params]), why).toMatchObject(forbidden);
      }
      // Tasks, comments and activity carry their own rules (no seat, no lease, an org-visible sink); the context writes none.
      for (const [why, sql, params] of [
        [
          "a task",
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type) VALUES ($1, 'Việc', 'human', 'agent')`,
          [orgId],
        ],
        [
          "a task comment",
          `INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type) VALUES ($1, $2, 'x', 'agent')`,
          [orgId, taskId],
        ],
        [
          "an activity row",
          `INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary) VALUES ($1, 'kernel.party', $2, 'note', 'x')`,
          [orgId, randomUUID()],
        ],
        [
          "a proposal",
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, legal_entity_id) VALUES ($1, 'x', 'kernel.task.create', 'x', '{}', NULL)`,
          [orgId],
        ],
        [
          "a notification",
          `INSERT INTO ludy_kernel.notification (org_id, user_id, kind, dedupe_key) VALUES ($1, $2, 'kernel.x', 'k')`,
          [orgId, users.owner],
        ],
      ] as const) {
        const o = await attempt(sql, [...params]);
        expect(o, `member-mode context writing ${why}`).toMatchObject({
          ok: false,
          code: "42501",
        });
      }
      // Memory: a background run reads its member's memory and writes none (decisions 3 and 5): not insert, update or delete.
      const memoryId = randomUUID();
      await admin((a) =>
        a.query(
          `INSERT INTO ludy_kernel.member_vy_memory (org_id, id, member_user_id, body) VALUES ($1, $2, $3, 'Gọi khách là anh')`,
          [orgId, memoryId, users.vyUser],
        ),
      );
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.member_vy_memory (org_id, member_user_id, body) VALUES ($1, $2, 'do mô hình viết')`,
          [orgId, users.vyUser],
        ),
        "a memory insert",
      ).toMatchObject({ ok: false, code: "42501" });
      // An update or a delete finds no row the policy admits, or is refused: either way it changes nothing (read back below).
      for (const [why, sql] of [
        [
          "a memory update",
          `UPDATE ludy_kernel.member_vy_memory SET body = 'đổi' WHERE id = $1`,
        ],
        [
          "a memory delete",
          `DELETE FROM ludy_kernel.member_vy_memory WHERE id = $1`,
        ],
      ] as const) {
        const o = await attempt(sql, [memoryId]);
        expect(o.ok ? o.value.rowCount : o.code, why).toBe(o.ok ? 0 : "42501");
      }
      const seen = await c.query<{ body: string }>(
        `SELECT body FROM ludy_kernel.member_vy_memory`,
      );
      expect(
        seen.rows.map((r) => r.body),
        "the member's memory it may read",
      ).toEqual(["Gọi khách là anh"]);
    });
    await asVy("vyUser", async (c) => {
      // The member's own notes and the shared ones its role and scope may read; never another member's private note; no write.
      const seen = (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_notes.note ORDER BY title`,
        )
      ).rows.map((r) => r.title);
      expect(seen, "notes a member-mode context reads").toEqual([
        "Chung",
        "Của tôi",
      ]);
      const written = await outcome(
        c.query(
          `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title) VALUES ($1, $2, 'private', 'Vy viết')`,
          [orgId, users.vyUser],
        ),
      );
      expect(written, "a note written by a member-mode context").toMatchObject({
        ok: false,
        code: "42501",
      });
    });
    // An entity-limited member's Vy reads no shared note (note_read's rule for the member), only its member's own.
    await asVy("limited", async (c) => {
      expect(
        (await c.query<{ title: string }>(`SELECT title FROM ludy_notes.note`))
          .rows,
        "an entity-limited member's Vy",
      ).toEqual([]);
    });
  });

  it("binds the ids in a member-mode audit row to the run's own result: runId, resultId, subjectId and subjectType, in an audit row, a cached response and a denied row (#2822)", async () => {
    const forbidden = { ok: false, code: "42501", message: "AGENT_FORBIDDEN" };
    // The audit row of the agent and run in context, tried in a savepoint (as the guard sees any writer).
    const tryAudit = async (
      c: pg.Client,
      run: { agentId: string; runId: string },
      detail: unknown,
      cols: { command?: string; target?: string | null; targetId?: string | null; outcome?: string } = {},
    ) => {
      await c.query("SAVEPOINT s");
      const o = await outcome(
        c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, input_sha256, detail, target_id) VALUES ($1, 'agent', $2, $3, $4, $8, $5, $6, $7::jsonb, $9)`,
          [orgId, run.agentId, cols.command ?? "kernel.member_vy.result.store", randomUUID(), cols.target === undefined ? null : cols.target, HASH, JSON.stringify(detail), cols.outcome ?? "ok", cols.targetId ?? null],
        ),
      );
      await c.query("ROLLBACK TO SAVEPOINT s");
      return o;
    };
    // The responses an idempotency key of the run caches, each tried in a savepoint as the superuser, so a missing privilege cannot stand in for the guard.
    const tryKeys = (run: { agentId: string; runId: string }, responses: unknown[]) =>
      admin(async (c) => {
        await c.query("BEGIN");
        try {
          await memberEnter(run.agentId, run.runId)(c);
          const out: Awaited<ReturnType<typeof outcome>>[] = [];
          for (const response of responses) {
            await c.query("SAVEPOINT s");
            out.push(
              await outcome(
                c.query(
                  `INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response) VALUES ($1, $2, $3, 'kernel.member_vy.result.store', $4, $5::jsonb)`,
                  [orgId, `agent:${run.agentId}:${run.runId}`, randomUUID(), HASH, JSON.stringify(response)],
                ),
              ),
            );
            await c.query("ROLLBACK TO SAVEPOINT s");
          }
          return out;
        } finally {
          await c.query("ROLLBACK");
        }
      });
    // Another member's run with its result: the ids a run must not borrow.
    const foreignRun = await liveRun("other");
    const foreignSubject = randomUUID();
    const foreignResult = await addResult(foreignRun.runId, users.other, "running", foreignSubject);
    const denied = (run: { runId: string }) => ({ agentRun: run.runId, code: "AGENT_FORBIDDEN", rule: "member_vy_context" });

    // A run with its result row: its own ids pass, no other does.
    await asVy("vyUser", async (c, run) => {
      const ownSubject = randomUUID();
      const ownResult = await addResult(run.runId, users.vyUser, "running", ownSubject);
      const base = { agentRun: run.runId };
      for (const [why, detail] of [
        ["all of its own ids", { ...base, runId: run.runId, resultId: ownResult, subjectId: ownSubject, subjectType: "note", status: "ready" }],
        ["its result id alone", { ...base, resultId: ownResult }],
        ["its subject alone", { ...base, subjectId: ownSubject, subjectType: "note" }],
        ["no ids at all", { ...base, status: "ready", bodyLength: 3 }],
      ] as const) {
        const ok = await tryAudit(c, run, detail);
        expect(ok.ok || ok.message, why).toBe(true);
      }
      for (const [why, detail] of [
        ["a run id that is not the run's own", { ...base, runId: randomUUID() }],
        ["a result id that is not the run's result", { ...base, resultId: randomUUID() }],
        ["a subject id that is not the result's subject", { ...base, subjectId: randomUUID() }],
        ["a subject type that is not the result's (a known word, the wrong one)", { ...base, subjectType: "meeting" }],
        ["another run's id", { ...base, runId: foreignRun.runId }],
        ["another run's result id", { ...base, resultId: foreignResult }],
        ["another run's subject id", { ...base, subjectId: foreignSubject }],
        ["all of another run's ids", { ...base, runId: foreignRun.runId, resultId: foreignResult, subjectId: foreignSubject, subjectType: "note" }],
        ["its own result id with another run's subject", { ...base, resultId: ownResult, subjectId: foreignSubject }],
      ] as const) {
        expect(await tryAudit(c, run, detail), why).toMatchObject(forbidden);
      }
      // The meeting audio command's audit row names the subject: the one of the run's result (with the right command and target).
      const audio = await tryAudit(c, run, { ...base, runId: run.runId, subjectId: ownSubject, count: 3 }, { command: "kernel.member_vy.meeting_audio.open" });
      expect(audio.ok || audio.message, "the audio command naming its run's subject").toBe(true);
      expect(await tryAudit(c, run, { ...base, runId: run.runId, subjectId: foreignSubject, count: 3 }, { command: "kernel.member_vy.meeting_audio.open" }), "the audio command naming another subject").toMatchObject(forbidden);
      // The same binding on the response an idempotency key caches.
      const keyResponses = [
        { resultId: ownResult, status: "ready" },
        { resultId: randomUUID() },
        { resultId: foreignResult },
        { subjectId: foreignSubject },
      ];
      const keyOutcomes = await tryKeys(run, keyResponses);
      expect(keyOutcomes[0]?.ok || (keyOutcomes[0] as { message?: string }).message, "a cached response naming the run's own result").toBe(true);
      for (const [why, o] of [
        ["a cached response naming a free result id", keyOutcomes[1]],
        ["a cached response naming another run's result", keyOutcomes[2]],
        ["a cached response naming another run's subject", keyOutcomes[3]],
      ] as const) {
        expect(o, why).toMatchObject(forbidden);
      }
      // A denied-refusal row (#2943) carries code, rule and agentRun and no other key, so it cannot carry an id of any kind; the binding covers it all the same.
      const deniedOk = await tryAudit(c, run, denied(run), { command: "kernel.task.create", target: "kernel.task", outcome: "denied" });
      expect(deniedOk.ok || deniedOk.message, "the control: a denied row of the run").toBe(true);
      for (const [why, detail] of [
        ["a denied row with a free run id", { ...denied(run), runId: randomUUID() }],
        ["a denied row with another run's id", { ...denied(run), runId: foreignRun.runId }],
        ["a denied row with another run's result id", { ...denied(run), resultId: foreignResult }],
        ["a denied row with its own result id (the denied rows carry no ids)", { ...denied(run), resultId: ownResult }],
      ] as const) {
        expect(await tryAudit(c, run, detail, { command: "kernel.task.create", target: "kernel.task", outcome: "denied" }), why).toMatchObject(forbidden);
      }
    });

    // The target of an audit row is bound as well: none, or the run itself as a kernel.ai_run; a denied row (whose target the runtime takes from the model's
    // input) has none.
    await asVy("vyUser", async (c, run) => {
      const base = { agentRun: run.runId };
      for (const [why, cols] of [
        ["no target", {}],
        ["the run itself as its target", { target: "kernel.ai_run", targetId: run.runId }],
      ] as const) {
        const ok = await tryAudit(c, run, base, cols);
        expect(ok.ok || ok.message, why).toBe(true);
      }
      for (const [why, cols] of [
        ["a free target id", { target: "kernel.ai_run", targetId: randomUUID() }],
        ["another run's id as the target", { target: "kernel.ai_run", targetId: foreignRun.runId }],
        ["a target id with no target type", { targetId: run.runId }],
        ["the run's id under another target type", { target: "kernel.task", targetId: run.runId }],
      ] as const) {
        expect(await tryAudit(c, run, base, cols), why).toMatchObject(forbidden);
      }
      const deniedCols = { command: "kernel.task.create", target: "kernel.task", outcome: "denied" };
      for (const [why, targetId] of [
        ["a denied row with a free target id", randomUUID()],
        ["a denied row with another run's id as its target", foreignRun.runId],
        ["a denied row with the run's own id as its target", run.runId],
      ] as const) {
        expect(await tryAudit(c, run, denied(run), { ...deniedCols, targetId }), why).toMatchObject(forbidden);
      }
    });

    // A run with no result row yet: none of resultId, subjectId and subjectType is allowed (absent, or null, which the shape check refuses).
    await asVy("limited", async (c, run) => {
      const base = { agentRun: run.runId };
      for (const [why, detail] of [
        ["no ids at all", { ...base, status: "running", bodyLength: 0 }],
        ["its own run id", { ...base, runId: run.runId }],
      ] as const) {
        const ok = await tryAudit(c, run, detail);
        expect(ok.ok || ok.message, why).toBe(true);
      }
      for (const [why, detail] of [
        ["a result id when the run has no result", { ...base, resultId: randomUUID() }],
        ["a subject id when the run has no result", { ...base, subjectId: randomUUID() }],
        ["a subject type when the run has no result", { ...base, subjectType: "note" }],
        ["a null result id (the shape check refuses a null)", { ...base, resultId: null }],
        ["another run's result id", { ...base, resultId: foreignResult }],
        ["another run's subject id", { ...base, subjectId: foreignSubject }],
        ["a free run id", { ...base, runId: randomUUID() }],
      ] as const) {
        expect(await tryAudit(c, run, detail), why).toMatchObject(forbidden);
      }
      const keyOutcomes = await tryKeys(run, [{ status: "ready" }, { resultId: randomUUID() }]);
      expect(keyOutcomes[0]?.ok, "a cached response with no ids").toBe(true);
      expect(keyOutcomes[1], "a cached response with a result id when the run has none").toMatchObject(forbidden);
    });
  });

  it("keeps exactly twenty denied refusal rows of a run when thirty transactions of it insert at once (the bound is counted under a lock)", async () => {
    const run = await liveRun("vyUser");
    const denied = { agentRun: run.runId, code: "AGENT_FORBIDDEN", rule: "member_vy_context" };
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        outcome(
          inContext(
            workerUrl,
            memberEnter(run.agentId, run.runId),
            (c) =>
              c.query(
                `INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail) VALUES ($1, 'agent', $2, 'kernel.task.create', $3, 'denied', $4, $5::jsonb)`,
                [orgId, run.agentId, randomUUID(), HASH, JSON.stringify(denied)],
              ),
            true,
          ),
        ),
      ),
    );
    expect(results.filter((r) => r.ok).length, "the transactions that kept their row").toBe(20);
    expect(results.filter((r) => !r.ok).map((r) => (r as { code?: string }).code), "the ten that were refused").toEqual(Array(10).fill("42501"));
    const kept = await admin((c) =>
      c.query(`SELECT count(*)::int AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND actor_id = $2 AND outcome = 'denied' AND detail ->> 'agentRun' = $3`, [orgId, run.agentId, run.runId]),
    );
    expect(kept.rows[0].n, "denied rows kept for the run").toBe(20);
  });

  it("reads the private Vy rows from no SQL function outside the frozen list (the prosrc scan of the sinks invariant, #2822)", async () => {
    // The SQL functions whose body names member_vy_result or member_vy_memory when the list was made. Frozen: a function not here that names them fails, so the list
    // changes only by an owner decision. The match is case-sensitive: the error code MEMBER_VY_RESULT_RUN_MISMATCH is not a table name (the source half is test/invariant/member-vy-sinks.test.ts).
    const FROZEN = [
      "ludy_kernel.agent_write_guard",
      "ludy_kernel.member_vy_former_members_due",
      "ludy_kernel.member_vy_member_data_purge",
      "ludy_kernel.member_vy_private_counts",
      "ludy_kernel.member_vy_result_bind",
      "ludy_kernel.member_vy_results_due",
      "ludy_kernel.member_vy_results_expire",
      "ludy_kernel.member_vy_run_finish",
      "ludy_kernel.member_vy_runs_cancel",
      "ludy_kernel.org_purge",
      "ludy_meetings.audio_for_member_vy",
      // The owner's erasure (#5950): drops the private Vy results of the meetings it rewrote, a definer because the results are sealed per member and the erasure runs as the owner. Deletes rows, returns a count, never text.
      "ludy_meetings.erase_drop_private_results",
      // The recorder's redaction (#6038): drops EVERY member's private Vy results of the meeting it rewrote (the caller's own drop reaches the caller's alone), a definer for the same reason. Deletes rows and cancels running runs for one meeting the caller records, returns a count, never text.
      "ludy_meetings.redact_drop_private_results",
      "ludy_meetings.meeting_discard_transcribe",
      "ludy_meetings.member_vy_media_files",
      // The live notes door (#3110): reads the run's waiting result row as audio_for_member_vy does, for the live pieces of the recorder's own meeting.
      "ludy_meetings.live_for_member_vy",
      // The notes discard trigger (#3453): cancels running note-bound Vy runs and deletes matching member_vy_result rows on note delete.
      "ludy_notes.note_discard_vy",
    ];
    // Functions whose change has not landed yet (the two-step rule of AGENTS.md: this file runs from the base branch): accepted while absent, and held to the list the moment
    // they exist. Empty: the frozen list above is exact. Add an entry here only in an invariant-only PR that precedes the change.
    const PENDING: string[] = [];
    const found = await admin((c) =>
      c.query<{ fn: string }>(
        `SELECT n.nspname || '.' || p.proname AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE (n.nspname LIKE 'crove\\_%' OR n.nspname LIKE 'ludy\\_%') AND (p.prosrc ~ 'member_vy_(result|memory)' OR p.prosrc ~ $$member_vy_['"]?\\s*\\|\\|$$) ORDER BY 1`,
      ),
    );
    const names = [...new Set(found.rows.map((r) => r.fn))];
    expect(names.filter((n) => !FROZEN.includes(n) && !PENDING.includes(n)), "SQL functions that read the private Vy rows and are not on the frozen list").toEqual([]);
    // Each entry still reads them: a function that no longer does is removed from the list in the change that makes it so.
    expect(FROZEN.filter((n) => !names.includes(n)), "frozen entries that no longer read them").toEqual([]);
  });

  it("lets a member-mode context emit no event and keep no idempotency text: outbox_pending, emit() and an own-run key (AGENT_FORBIDDEN)", async () => {
    const run = await liveRun("vyUser");
    // As the superuser, so a missing privilege cannot stand in for the guard: the guard fires on the row, whoever writes it.
    const attempts = await admin(async (c) => {
      await c.query("BEGIN");
      try {
        await memberEnter(run.agentId, run.runId)(c);
        const attempt = async (sql: string, params: unknown[] = []) => {
          await c.query("SAVEPOINT s");
          const o = await outcome(c.query(sql, params));
          await c.query("ROLLBACK TO SAVEPOINT s");
          return o;
        };
        const ownKey = `agent:${run.agentId}:${run.runId}`;
        const key = (
          k: string,
          command: string,
          sha: string,
          response: unknown,
        ) =>
          attempt(
            `INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              orgId,
              ownKey,
              k,
              command,
              sha,
              response === null ? null : JSON.stringify(response),
            ],
          );
        return {
          // emit() with any type and a free-text payload, a declared-looking type with ids only, and a direct outbox_pending row.
          emitText: await attempt(
            `SELECT ludy_kernel.emit('kernel.x', '{"t":"Tóm tắt riêng"}'::jsonb, gen_random_uuid())`,
          ),
          emitIds: await attempt(
            `SELECT ludy_kernel.emit('kernel.member_vy.result.stored', jsonb_build_object('resultId', gen_random_uuid()), gen_random_uuid())`,
          ),
          pending: await attempt(
            `INSERT INTO ludy_kernel.outbox_pending DEFAULT VALUES`,
          ),
          // The run's own key: ids and a hash pass (the control); text in the key, the command, the hash or the response never does.
          // This run has no result row, so the response names no result id (the guard accepts only the id of the run's own result, #2822).
          keyOk: await key(
            randomUUID(),
            "kernel.member_vy.result.store",
            HASH,
            { status: "ready", bodyLength: 3 },
          ),
          keyHex: await key(HASH, "kernel.member_vy.result.store", HASH, null),
          keySlug: await key(
            "goi_anh_Nam",
            "kernel.member_vy.result.store",
            HASH,
            null,
          ),
          keyText: await key(
            "Gọi anh Nam",
            "kernel.member_vy.result.store",
            HASH,
            { resultId: randomUUID() },
          ),
          commandText: await key(
            randomUUID(),
            "Gọi anh Nam 0909123456",
            HASH,
            null,
          ),
          hashText: await key(
            randomUUID(),
            "kernel.member_vy.result.store",
            "Tóm tắt riêng",
            null,
          ),
          responseText: await key(
            randomUUID(),
            "kernel.member_vy.result.store",
            HASH,
            { feature: "Tóm tắt riêng: khách đề nghị giảm giá 12%" },
          ),
          responseSlug: await key(
            randomUUID(),
            "kernel.member_vy.result.store",
            HASH,
            { status: "goi_anh_Nam_0909123456" },
          ),
          otherRun: await attempt(
            `INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256) VALUES ($1, $2, 'k', 'kernel.member_vy.result.store', $3)`,
            [orgId, `agent:${run.agentId}:${randomUUID()}`, HASH],
          ),
        };
      } finally {
        await c.query("ROLLBACK");
      }
    });
    const forbidden = { ok: false, code: "42501", message: "AGENT_FORBIDDEN" };
    for (const [why, o] of [
      ["emit() with free text", attempts.emitText],
      [
        "emit() with ids only (no event type is declared for member mode)",
        attempts.emitIds,
      ],
      ["a direct outbox_pending row", attempts.pending],
      ["text in the idempotency key", attempts.keyText],
      ["an ASCII slug as the idempotency key", attempts.keySlug],
      ["text in the idempotency command", attempts.commandText],
      ["text in the request hash", attempts.hashText],
      ["text in the stored response", attempts.responseText],
      ["an ASCII slug in the stored response", attempts.responseSlug],
      ["another run's idempotency key", attempts.otherRun],
    ] as const) {
      expect(o, why).toMatchObject(forbidden);
    }
    for (const [why, o] of [
      ["an idempotency key of the run's own that is a uuid", attempts.keyOk],
      ["an idempotency key that is a 64-hex hash", attempts.keyHex],
    ] as const) {
      expect(o.ok || o.message, why).toBe(true);
    }
  });

  it("writes only its own result: the run's result updates, another member's is out of reach, and the cross-member insert is refused", async () => {
    // An earlier run's result of the same member, then the run under test (a new run cancels the earlier one).
    const earlier = await liveRun("vyUser");
    const earlierResult = await addResult(earlier.runId, users.vyUser);
    const run = await liveRun("vyUser");
    const mine = await addResult(run.runId, users.vyUser);
    const otherRun = await liveRun("other");
    const theirs = await addResult(otherRun.runId, users.other);
    await inContext(
      workerUrl,
      memberEnter(run.agentId, run.runId),
      async (c) => {
        const own = await outcome(
          c.query(
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'Tóm tắt' WHERE id = $1`,
            [mine],
          ),
        );
        expect(
          own.ok && own.value.rowCount,
          "updating the run's own result (the positive control)",
        ).toBe(1);
        const foreign = await outcome(
          c.query(
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'x' WHERE id = $1`,
            [theirs],
          ),
        );
        expect(
          foreign.ok && foreign.value.rowCount,
          "updating another member's result",
        ).toBe(0);
        const read = await c.query<{ id: string; member_user_id: string }>(
          `SELECT id, member_user_id FROM ludy_kernel.member_vy_result`,
        );
        const ids = read.rows.map((r) => r.id);
        expect(
          ids,
          "the run's own result and its member's earlier one",
        ).toEqual(expect.arrayContaining([mine, earlierResult]));
        expect(ids, "another member's result").not.toContain(theirs);
        expect(
          read.rows.filter((r) => r.member_user_id !== users.vyUser),
          "results of any other member",
        ).toEqual([]);
        // What it may not do to its own result and run: clear the taint, delete the result, lower private_read, extend or untaint the run.
        // Each is refused or finds nothing to change; the state is read back below.
        for (const [why, sql, params] of [
          [
            "clearing the taint of its own result",
            `UPDATE ludy_kernel.member_vy_result SET tainted = false WHERE id = $1`,
            [mine],
          ],
          [
            "lowering private_read of its own result",
            `UPDATE ludy_kernel.member_vy_result SET private_read = false WHERE id = $1`,
            [mine],
          ],
          [
            "rewriting the same member's result of another run",
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'Gọi anh Nam' WHERE id = $1`,
            [earlierResult],
          ],
          [
            "moving its own result to another run",
            `UPDATE ludy_kernel.member_vy_result SET run_id = '${earlier.runId}' WHERE id = $1`,
            [mine],
          ],
          [
            "an update that writes a body and clears the taint together",
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'x', tainted = false WHERE id = $1`,
            [mine],
          ],
          [
            "deleting its own result",
            `DELETE FROM ludy_kernel.member_vy_result WHERE id = $1`,
            [mine],
          ],
          [
            "clearing the taint of its own run",
            `UPDATE ludy_kernel.ai_run SET tainted = false WHERE id = $1`,
            [run.runId],
          ],
          [
            "extending its own run",
            `UPDATE ludy_kernel.ai_run SET expires_at = expires_at + interval '1 day' WHERE id = $1`,
            [run.runId],
          ],
          [
            "moving its own run to another status",
            `UPDATE ludy_kernel.ai_run SET status = 'succeeded' WHERE id = $1`,
            [run.runId],
          ],
        ] as const) {
          await c.query("SAVEPOINT pin");
          const o = await outcome(c.query(sql, [...params]));
          await c.query("ROLLBACK TO SAVEPOINT pin");
          // Extending its own run is refused by the guard (42501) or, once the 4-hour bound also holds on update (#2822), by the bound (23514);
          // either way no row moves. The two-step rule: this accepts both before the change lands.
          const refusals = why === "extending its own run" ? ["42501", "23514"] : ["42501"];
          if (o.ok) expect(o.value.rowCount, why).toBe(0);
          else expect(refusals, why).toContain(o.code);
        }
        await c.query("SAVEPOINT own_insert");
        const ownInsert = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, expires_at) VALUES ($1, $2, $3, 'notes.summary', 'note', $4, now() + interval '30 minutes')`,
            [orgId, users.vyUser, run.runId, randomUUID()],
          ),
        );
        await c.query("ROLLBACK TO SAVEPOINT own_insert");
        expect(
          ownInsert,
          "a new result for its own member and run (results are made by the member's own command)",
        ).toMatchObject({ ok: false, code: "42501" });
        const cross = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, expires_at) VALUES ($1, $2, $3, 'notes.summary', 'note', $4, now() + interval '30 minutes')`,
            [orgId, users.other, otherRun.runId, randomUUID()],
          ),
        );
        expect(cross, "a result for another member").toMatchObject({
          ok: false,
          code: "42501",
        });
      },
    );
  });

  // ---- #2822, from the Platform PO's review of #2800 ----------------------------------------------------------------------------------
  // A refusal with its code, message and DETAIL (the trigger names its table there), so a case can tell which trigger refused.
  const refusal = <T>(p: Promise<T>) =>
    p.then(
      () => ({ ok: true as const, code: "", message: "", detail: "" }),
      (error: { code?: string; message: string; detail?: string }) => ({
        ok: false as const,
        code: error.code ?? "",
        message: error.message,
        detail: error.detail ?? "",
      }),
    );
  // The tables the write guard leaves alone, read from the catalog (no enabled agent_write_guard row trigger), so a table that drops out
  // of the guard later is in this list without anyone adding it.
  const unguardedTables = () =>
    admin(
      async (c) =>
        (
          await c.query<{ name: string; exempt: boolean }>(
            `SELECT n.nspname || '.' || c.relname AS name, ludy_kernel.agent_write_exempt(c.oid::regclass) AS exempt
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE (n.nspname LIKE 'crove\\_%' OR n.nspname LIKE 'ludy\\_%') AND n.nspname <> 'ludy_meta' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
               AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'agent_write_guard' AND NOT t.tgisinternal
                                 AND t.tgenabled IN ('O', 'A') AND t.tgfoid = 'ludy_kernel.agent_write_guard()'::regprocedure)
             ORDER BY 1`,
          )
        ).rows,
    );
  // ai_run keeps its own-run rule (the guard's catalog branch, through its own trigger) and activity its stamp (AGENT_FORBIDDEN in
  // activity_stamp_agent); every other table the guard leaves alone refuses a member-mode context outright, before any other trigger.
  const OWN_RULE = ["ludy_kernel.activity", "ludy_kernel.ai_run"];

  it("puts a00_member_vy_forbid on every table the write guard leaves alone but ai_run and activity, read from the catalog, first of its row triggers", async () => {
    const unguarded = await unguardedTables();
    const names = unguarded.map((r) => r.name);
    // The known exempt tables are all found (the enumeration has teeth), and the catalog and agent_write_exempt agree on each.
    expect(names, "the exempt tables of 20261019010000").toEqual(
      expect.arrayContaining([
        "ludy_kernel.activity",
        "ludy_kernel.ai_run",
        "ludy_kernel.outbox_event",
        "ludy_kernel.refusal_tally",
        "ludy_kernel.task",
        "ludy_kernel.task_comment",
      ]),
    );
    expect(
      unguarded.filter((r) => !r.exempt).map((r) => r.name),
      "tables without the guard that agent_write_exempt does not exempt",
    ).toEqual([]);
    const forbidTables = names.filter((n) => !OWN_RULE.includes(n));
    const triggers = await admin(
      async (c) =>
        (
          await c.query<{ name: string; tgname: string; tgtype: number; tgenabled: string; fn: string }>(
            `SELECT n.nspname || '.' || c.relname AS name, t.tgname, t.tgtype::int AS tgtype, t.tgenabled::text AS tgenabled,
                    t.tgfoid::regprocedure::text AS fn
             FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE NOT t.tgisinternal AND n.nspname || '.' || c.relname = ANY ($1::text[])
             ORDER BY 1, t.tgname COLLATE "C"`,
            [forbidTables],
          )
        ).rows,
    );
    // tgtype 31: ROW (1) | BEFORE (2) | INSERT (4) | DELETE (8) | UPDATE (16), with no column list, enabled, the forbid function.
    for (const table of forbidTables) {
      const own = triggers.filter((t) => t.name === table);
      expect(
        own.filter((t) => t.tgname === "a00_member_vy_forbid").map((t) => [t.tgtype, ["O", "A"].includes(t.tgenabled), t.fn]),
        `${table}: a00_member_vy_forbid, BEFORE INSERT OR UPDATE OR DELETE FOR EACH ROW, enabled, member_vy_forbid()`,
      ).toEqual([[31, true, "ludy_kernel.member_vy_forbid()"]]);
      // Row triggers fire in name order: no BEFORE row trigger may run ahead of it (and refuse or rewrite with another rule first).
      expect(
        own.filter((t) => (t.tgtype & 3) === 3)[0]?.tgname,
        `${table}: the first BEFORE row trigger`,
      ).toBe("a00_member_vy_forbid");
    }
    // And each one refuses: an insert in a member-mode context, as the superuser so no grant or RLS stands in, is refused by a00 itself
    // (its DETAIL names the table) before any NOT NULL, rule or other trigger of the table.
    const run = await liveRun("vyUser");
    const probes = await admin(async (c) => {
      const found: Array<[string, unknown]> = [];
      await c.query("BEGIN");
      try {
        await memberEnter(run.agentId, run.runId)(c);
        for (const table of forbidTables) {
          const [schema, name] = table.split(".") as [string, string];
          await c.query("SAVEPOINT probe");
          found.push([table, await refusal(c.query(`INSERT INTO ${schema}."${name}" DEFAULT VALUES`))]);
          await c.query("ROLLBACK TO SAVEPOINT probe");
        }
      } finally {
        await c.query("ROLLBACK");
      }
      return found;
    });
    for (const [table, o] of probes) {
      expect(o, `${table}: an insert in member mode`).toEqual({
        ok: false,
        code: "42501",
        message: "AGENT_FORBIDDEN",
        detail: dbIds ? dbIds.table(table) : table,
      });
    }
  });

  it("refuses refusal_tally_note, the worker-granted tally definer, in a member-mode context (a00 on refusal_tally, AGENT_FORBIDDEN)", async () => {
    const run = await liveRun("vyUser");
    const before = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.refusal_tally WHERE org_id = $1`, [orgId])
        ).rows[0]?.n,
    );
    const noted = await inContext(
      workerUrl,
      memberEnter(run.agentId, run.runId),
      (c) =>
        refusal(
          c.query(
            `SELECT ludy_kernel.refusal_tally_note('kernel.task.create', 'AGENT_FORBIDDEN', false, 20, 200, 5, 600)`,
          ),
        ),
      true,
    );
    expect(noted, "refusal_tally_note in member mode").toEqual({
      ok: false,
      code: "42501",
      message: "AGENT_FORBIDDEN",
      detail: `${dbIds?.schema("kernel") ?? "ludy_kernel"}.refusal_tally`,
    });
    // The control: the same call in an org-chart agent context counts (the function and its grant work; only member mode is refused).
    const control = await inContext(workerUrl, agentEnter, (c) =>
      refusal(
        c.query(
          `SELECT ludy_kernel.refusal_tally_note('kernel.task.create', 'AGENT_FORBIDDEN', false, 20, 200, 5, 600)`,
        ),
      ),
    );
    expect(control, "refusal_tally_note in an org-chart agent context (the control)").toMatchObject({ ok: true });
    const after = await admin(
      async (c) =>
        (
          await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.refusal_tally WHERE org_id = $1`, [orgId])
        ).rows[0]?.n,
    );
    expect(after, "no tally row from the member-mode call").toBe(before);
  });

  it("refuses moving its own result to another run on the row itself, as the superuser so the column grant cannot stand in (AGENT_FORBIDDEN)", async () => {
    // An earlier run of the same member with no result of its own, so no unique key stands in for the guard either.
    const earlier = await liveRun("vyUser");
    const run = await liveRun("vyUser");
    const mine = await addResult(run.runId, users.vyUser);
    const moved = await admin(async (c) => {
      await c.query("BEGIN");
      try {
        await memberEnter(run.agentId, run.runId)(c);
        // The control: the same superuser in the same context updates its own result in place.
        await c.query("SAVEPOINT s");
        const own = await refusal(
          c.query(`UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = 'Tóm tắt' WHERE id = $1`, [mine]),
        );
        await c.query("ROLLBACK TO SAVEPOINT s");
        // An earlier run of the same member: member_vy_result_bind alone lets it through (same member, same agent).
        const move = await refusal(
          c.query(`UPDATE ludy_kernel.member_vy_result SET run_id = $2 WHERE id = $1`, [mine, earlier.runId]),
        );
        return { own, move };
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(moved.own, "updating its own result in place (the control)").toMatchObject({ ok: true });
    expect(moved.move, "moving its own result to the member's earlier run").toEqual({
      ok: false,
      code: "42501",
      message: "AGENT_FORBIDDEN",
      detail: `${dbIds?.schema("kernel") ?? "ludy_kernel"}.member_vy_result`,
    });
    // Through the worker login the column grant refuses first (run_id is not updatable by ludy_tenant): pinned too, with its own code.
    const viaWorker = await inContext(workerUrl, memberEnter(run.agentId, run.runId), (c) =>
      refusal(c.query(`UPDATE ludy_kernel.member_vy_result SET run_id = $2 WHERE id = $1`, [mine, earlier.runId])),
    );
    expect(viaWorker, "moving its own result through the worker login").toMatchObject({
      ok: false,
      code: "42501",
      message: "permission denied for table member_vy_result",
    });
  });

  it("refuses rewriting its own result after the member accepted it (taint already false): the row must stay tainted", async () => {
    const run = await liveRun("vyUser");
    const mine = await addResult(run.runId, users.vyUser, "ready");
    // The member's acceptance clears the taint in the member's own context; here as the superuser outside any context.
    await admin((c) => c.query(`UPDATE ludy_kernel.member_vy_result SET tainted = false WHERE id = $1`, [mine]));
    const forbidden = { ok: false, code: "42501", message: "AGENT_FORBIDDEN", detail: `${dbIds?.schema("kernel") ?? "ludy_kernel"}.member_vy_result` };
    for (const url of [workerUrl, adminUrl]) {
      const who = url === workerUrl ? "the worker login" : "the superuser";
      const attempts = await inContext(url, memberEnter(run.agentId, run.runId), async (c) => {
        const attempt = async (sql: string) => {
          await c.query("SAVEPOINT s");
          const o = await refusal(c.query(sql, [mine]));
          await c.query("ROLLBACK TO SAVEPOINT s");
          return o;
        };
        return {
          body: await attempt(`UPDATE ludy_kernel.member_vy_result SET body = 'Gọi anh Nam 0909123456' WHERE id = $1`),
          status: await attempt(`UPDATE ludy_kernel.member_vy_result SET status = 'failed', body = NULL, error_code = 'AGENT_FORBIDDEN' WHERE id = $1`),
          revision: await attempt(`UPDATE ludy_kernel.member_vy_result SET source_revision = 2 WHERE id = $1`),
          noop: await attempt(`UPDATE ludy_kernel.member_vy_result SET body = body WHERE id = $1`),
        };
      });
      expect(attempts.body, `${who}: rewriting the accepted body`).toEqual(forbidden);
      expect(attempts.status, `${who}: failing the accepted result`).toEqual(forbidden);
      expect(attempts.revision, `${who}: moving the accepted result's revision`).toEqual(forbidden);
      expect(attempts.noop, `${who}: an update that changes nothing on the accepted result`).toEqual(forbidden);
    }
    const kept = await admin(
      async (c) =>
        (
          await c.query<{ body: string | null; tainted: boolean; status: string }>(
            `SELECT body, tainted, status FROM ludy_kernel.member_vy_result WHERE id = $1`,
            [mine],
          )
        ).rows[0],
    );
    expect(kept, "the accepted result as the member left it").toEqual({ body: "x", tainted: false, status: "ready" });
  });

  // The Platform PO's ruling (#2822): after the member accepted a result, the run may still replace it, but only by a rewrite that puts the mark back (tainted = true): the new
  // text is the model's again and reads as suggested, never as accepted. This pins that behaviour; "no rewrite after accept at all" would be a different design.
  it("accepts a rewrite of an accepted result only when it sets the taint again, and the row then reads as tainted", async () => {
    const run = await liveRun("vyUser");
    const mine = await addResult(run.runId, users.vyUser, "ready");
    await admin((c) => c.query(`UPDATE ludy_kernel.member_vy_result SET tainted = false WHERE id = $1`, [mine]));
    for (const url of [workerUrl, adminUrl]) {
      const who = url === workerUrl ? "the worker login" : "the superuser";
      const out = await inContext(url, memberEnter(run.agentId, run.runId), async (c) => {
        await c.query("SAVEPOINT s");
        const rewritten = await c.query<{ body: string | null; tainted: boolean }>(`UPDATE ludy_kernel.member_vy_result SET body = 'Bản viết lại của Vy', tainted = true WHERE id = $1 RETURNING body, tainted`, [mine]);
        await c.query("ROLLBACK TO SAVEPOINT s");
        return rewritten.rows;
      });
      expect(out, `${who}: a rewrite that sets the taint again is accepted, and the row is tainted`).toEqual([{ body: "Bản viết lại của Vy", tainted: true }]);
    }
    const kept = await admin((c) => c.query<{ body: string | null; tainted: boolean }>(`SELECT body, tainted FROM ludy_kernel.member_vy_result WHERE id = $1`, [mine]));
    expect(kept.rows[0], "the probes were rolled back: the accepted result is as the member left it").toEqual({ body: "x", tainted: false });
  });

  describe("system-startable feature catalog and narrow system-insert gate (#5073)", () => {
    it("keeps member_vy_system_feature migration-only and admits system inserts only under exact guards", async () => {
      const systemStartableEntries = Object.entries(MEMBER_VY_FEATURES)
        .filter(([, def]) => (def as { readonly systemStartable?: boolean }).systemStartable === true)
        .map(([feature, def]) => ({ feature, module: def.module }))
        .sort((a, b) => (a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0));

      const vyRun = await liveRun("vyUser");

      if (!hasSystemFeature) {
        expect(
          systemStartableEntries,
          "no feature may declare systemStartable before member_vy_system_feature exists",
        ).toEqual([]);
        const agentFail = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
               VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, randomUUID(), users.sysUser],
            ),
          ),
        );
        expect(agentFail, "system cannot insert member_vy agent before Step 1").toMatchObject({ ok: false, code: "42501" });

        const runFail = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
               VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
              [orgId, randomUUID(), vyRun.agentId],
            ),
          ),
        );
        expect(runFail, "system cannot insert member_vy ai_run before Step 1").toMatchObject({ ok: false, code: "42501" });

        const resultFail = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.member_vy_result
               (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
               VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
              [orgId, randomUUID(), users.vyUser, vyRun.runId, randomUUID()],
            ),
          ),
        );
        expect(resultFail, "system cannot insert member_vy_result before Step 1").toMatchObject({ ok: false, code: "42501" });

        await inContext(workerUrl, systemEnter, async (c) => {
          const seen = await c.query("SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1", [orgId]);
          expect(seen.rowCount, "system sees zero member_vy_result rows").toBe(0);
        });
        return;
      }

      const brandWritePrivs = await admin((c) =>
        auditRoleTablePrivileges(c, dbIds, "ludy_kernel.member_vy_system_feature", [
          "INSERT",
          "UPDATE",
          "DELETE",
          "TRUNCATE",
        ]),
      );
      expect(
        brandWritePrivs.filter((r) => r.ok),
        "runtime roles must have zero write table privileges on member_vy_system_feature",
      ).toEqual([]);

      const extraWritePrivs = await admin((c) =>
        c.query<{ r: string; p: string }>(
          `SELECT role_name AS r, priv AS p FROM (
             SELECT 'public'::text AS role_name, p AS priv,
                    (pg_catalog.has_table_privilege('public', 'ludy_kernel.member_vy_system_feature', p)
                     OR (p IN ('INSERT', 'UPDATE') AND pg_catalog.has_any_column_privilege('public', 'ludy_kernel.member_vy_system_feature', p))) AS ok
             FROM pg_catalog.unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
             UNION ALL
             SELECT r.rolname AS role_name, p AS priv,
                    (pg_catalog.has_table_privilege(r.oid, cls.oid, p)
                     OR (p IN ('INSERT', 'UPDATE') AND pg_catalog.has_any_column_privilege(r.oid, cls.oid, p))) AS ok
             FROM pg_catalog.pg_roles r
             CROSS JOIN pg_catalog.unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p
             CROSS JOIN (SELECT oid, relowner FROM pg_catalog.pg_class WHERE oid = 'ludy_kernel.member_vy_system_feature'::regclass) AS cls
             WHERE NOT r.rolsuper
               AND r.oid <> cls.relowner
               AND r.rolname NOT LIKE 'pg\\_%'
               AND r.rolname NOT LIKE '%\\_test\\_%'
               AND r.rolname NOT LIKE 'crove\\_test%'
               AND r.rolname NOT LIKE 'ludy\\_test%'
               AND r.rolname <> 'ludy_migrate_test'
           ) s WHERE s.ok`,
        ),
      );
      expect(
        extraWritePrivs.rows,
        "PUBLIC and all non-system non-owner roles must have zero table or column write privileges on member_vy_system_feature",
      ).toEqual([]);

      const guard = await admin((c) =>
        c.query<{ tgname: string; tgenabled: string; fn: string }>(
          `SELECT t.tgname, t.tgenabled::text AS tgenabled, t.tgfoid::regprocedure::text AS fn
           FROM pg_trigger t
           WHERE t.tgrelid = 'ludy_kernel.member_vy_system_feature'::regclass
             AND NOT t.tgisinternal
             AND t.tgname = 'agent_write_guard'`,
        ),
      );
      expect(guard.rows, "agent_write_guard installed on member_vy_system_feature").toHaveLength(1);
      expect(["O", "A"]).toContain(guard.rows[0]?.tgenabled);
      expect(guard.rows[0]?.fn).toBe("ludy_kernel.agent_write_guard()");

      for (const [label, url, enter] of [
        ["ludy_app", appUrl, userEnter(users.owner)],
        ["ludy_worker", workerUrl, systemEnter],
      ] as const) {
        const directInsert = await outcome(
          inContext(url, enter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr) VALUES ('notes.summary', 'notes', 'ADR-0049')`,
            ),
          ),
        );
        expect(directInsert, `${label} inserting into member_vy_system_feature`).toMatchObject({ ok: false, code: "42501" });
      }

      const catalogRows = (
        await admin((c) =>
          c.query<{ feature: string; module: string }>(
            "SELECT feature, module FROM ludy_kernel.member_vy_system_feature ORDER BY 1",
          ),
        )
      ).rows;
      // Graduated in #13418 Step 1 (from Step 0 #13385 / #13397, Refs #13366), #13450 (Epic #13392, ADR-0049 2026-12-28 amendment),
      // and #13559 Step 1 (from Step 0 #13567, Refs #13355, ADR-0071):
      // mail.triage_and_extract, meetings.brief_daily, meetings.summary, meetings.transcribe, and vy.routine_run are all required
      // in both MEMBER_VY_FEATURES and ludy_kernel.member_vy_system_feature with exact DB-to-code parity.
      const requiredSystemFeatures = [
        { feature: "mail.triage_and_extract", module: "mail" },
        { feature: "meetings.brief_daily", module: "meetings" },
        { feature: "meetings.summary", module: "meetings" },
        { feature: "meetings.transcribe", module: "meetings" },
        { feature: "vy.routine_run", module: "kernel" },
      ];
      const pendingSystemFeatures: Array<{ feature: string; module: string }> = [];
      const pendingFeatureKeys = new Set(pendingSystemFeatures.map((r) => `${r.feature}:${r.module}`));
      const allowedFeatureKeys = new Set([...requiredSystemFeatures, ...pendingSystemFeatures].map((r) => `${r.feature}:${r.module}`));
      expect(
        catalogRows.filter((r) => !pendingFeatureKeys.has(`${r.feature}:${r.module}`)),
        "member_vy_system_feature required rows",
      ).toEqual(requiredSystemFeatures);
      expect(
        catalogRows.filter((r) => !allowedFeatureKeys.has(`${r.feature}:${r.module}`)),
        "member_vy_system_feature unexpected rows",
      ).toEqual([]);
      expect(
        systemStartableEntries,
        "MEMBER_VY_FEATURES systemStartable (feature, module) entries match member_vy_system_feature",
      ).toEqual(catalogRows);

      const dualModeCols = (
        await admin((c) =>
          c.query<{ attname: string; typname: string; attnotnull: boolean; default_expr: string | null }>(
            `SELECT a.attname,
                    t.typname,
                    a.attnotnull,
                    pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_expr
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
             LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE a.attrelid = 'ludy_kernel.member_vy_system_feature'::regclass
               AND a.attname IN ('allow_user_start', 'counts_only')
               AND NOT a.attisdropped
             ORDER BY 1`,
          ),
        )
      ).rows;
      expect([0, 2], "member_vy_system_feature must have both dual-mode columns or neither").toContain(dualModeCols.length);
      const hasDualModeCols = dualModeCols.length === 2;
      const allowDualFeatures = new Set(["meetings.transcribe", "meetings.summary"]);
      if (catalogRows.some((r) => allowDualFeatures.has(r.feature))) {
        expect(
          hasDualModeCols,
          "allow_user_start and counts_only columns are required when meetings.transcribe or meetings.summary is cataloged",
        ).toBe(true);
      }
      if (hasDualModeCols) {
        expect(dualModeCols, "dual-mode columns keep fail-closed NOT NULL boolean defaults").toEqual([
          { attname: "allow_user_start", typname: "bool", attnotnull: true, default_expr: "false" },
          { attname: "counts_only", typname: "bool", attnotnull: true, default_expr: "true" },
        ]);
        const dualRows = (
          await admin((c) =>
            c.query<{ feature: string; module: string; allow_user_start: boolean; counts_only: boolean }>(
              "SELECT feature, module, allow_user_start, counts_only FROM ludy_kernel.member_vy_system_feature ORDER BY 1",
            ),
          )
        ).rows;
        for (const row of dualRows) {
          if (allowDualFeatures.has(row.feature)) {
            expect(row.module, `${row.feature} module`).toBe("meetings");
            expect(row.allow_user_start, `${row.feature} stays user-startable`).toBe(true);
            expect(row.counts_only, `${row.feature} stores full private JSON result`).toBe(false);
          } else {
            expect(row.allow_user_start, `${row.feature} stays system-only`).toBe(false);
            expect(row.counts_only, `${row.feature} stays counts-only`).toBe(true);
          }
        }
      }

      const memberActiveExec = await admin((c) =>
        auditRoleFunctionExecute(
          c,
          dbIds,
          "ludy_kernel.member_vy_member_active(uuid,uuid)",
          ["crove_worker"],
          "non_system",
        ),
      );
      expect(
        memberActiveExec.rows.filter((r) => r.ok !== r.expected && r.rolname !== "ludy_migrate_test"),
        "member_vy_member_active stays worker-only across all non-system roles",
      ).toEqual([]);
      const memberActivePublic = await admin((c) =>
        c.query<{ ok: boolean }>(
          "SELECT pg_catalog.has_function_privilege('public', 'ludy_kernel.member_vy_member_active(uuid,uuid)', 'EXECUTE') AS ok",
        ),
      );
      expect(memberActivePublic.rows[0]?.ok, "member_vy_member_active must not be executable by PUBLIC").toBe(false);

      const vyNoteId = (
        await admin((c) =>
          c.query<{ id: string }>(
            "SELECT id FROM ludy_notes.note WHERE org_id = $1 AND author_user_id = $2 LIMIT 1",
            [orgId, users.vyUser],
          ),
        )
      ).rows[0]?.id;
      expect(vyNoteId, "seeded note for vyUser exists for note_member_vy_guard").toBeTruthy();

      const interactiveResult = await outcome(
        inContext(appUrl, userEnter(users.vyUser), (c) =>
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES ($1, $2, $3, $4, 'notes.summary', 'note', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
            [orgId, randomUUID(), users.vyUser, vyRun.runId, vyNoteId],
          ),
        ),
      );
      expect(
        interactiveResult.ok,
        "ludy_app member insert still succeeds without EXECUTE on worker-only helpers",
      ).toBe(true);

      const sysAgentId = randomUUID();
      const dailyRunId = randomUUID();
      const resultId = randomUUID();
      const subjectId = randomUUID();

      await inContext(workerUrl, systemEnter, async (c) => {
        const ag = await c.query(
          `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
           VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
          [orgId, sysAgentId, users.sysUser],
        );
        expect(ag.rowCount, "system inserts member_vy agent for active vy.use member").toBe(1);

        await c.query("SAVEPOINT sp_wrong_mod");
        const wrongModuleRun = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
            [orgId, randomUUID(), sysAgentId],
          ),
        );
        await c.query("ROLLBACK TO SAVEPOINT sp_wrong_mod");
        expect(wrongModuleRun, "system cannot insert ai_run with meetings.brief_daily under wrong module notes").toMatchObject({
          ok: false,
          code: "42501",
        });

        const run = await c.query(
          `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
           VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
          [orgId, dailyRunId, sysAgentId],
        );
        expect(run.rowCount, "system inserts ai_run for listed (feature, module) pair").toBe(1);

        for (const [badFeature, badModule] of [
          ["notes.summary", "notes"],
          ["meetings.brief", "meetings"],
        ] as const) {
          await c.query("SAVEPOINT sp_bad_run");
          const badRun = await outcome(
            c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
               VALUES ($1, $2, $3, $4, 'running', true, now(), now() + interval '30 minutes', $5)`,
              [orgId, randomUUID(), sysAgentId, badModule, badFeature],
            ),
          );
          await c.query("ROLLBACK TO SAVEPOINT sp_bad_run");
          expect(badRun, `system cannot insert ai_run for unlisted feature ${badFeature}`).toMatchObject({
            ok: false,
            code: "42501",
          });
        }

        await c.query("SAVEPOINT sp_ret");
        const insertReturning = await outcome(
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')
             RETURNING id`,
            [orgId, randomUUID(), users.sysUser, dailyRunId, subjectId],
          ),
        );
        await c.query("ROLLBACK TO SAVEPOINT sp_ret");
        expect(insertReturning, "system cannot INSERT ... RETURNING on member_vy_result").toMatchObject({
          ok: false,
          code: "42501",
        });

        for (const [label, targetUser, targetRunId, status, body, feat] of [
          ["ready with body", users.sysUser, dailyRunId, "ready", "text", "meetings.brief_daily"],
          ["failed without body", users.sysUser, dailyRunId, "failed", null, "meetings.brief_daily"],
          ["running with non-null body", users.sysUser, dailyRunId, "running", "text", "meetings.brief_daily"],
          ["unlisted notes.summary on matching run", users.vyUser, vyRun.runId, "running", null, "notes.summary"],
          ["unlisted meetings.brief", users.sysUser, dailyRunId, "running", null, "meetings.brief"],
        ] as const) {
          await c.query("SAVEPOINT sp_bad_res");
          const badRes = await outcome(
            c.query(
              `INSERT INTO ludy_kernel.member_vy_result
               (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
               VALUES ($1, $2, $3, $4, $5, 'meetings.brief_daily', $6, $7, $8, true, true, now() + interval '30 minutes')`,
              [orgId, randomUUID(), targetUser, targetRunId, feat, subjectId, status, body],
            ),
          );
          await c.query("ROLLBACK TO SAVEPOINT sp_bad_res");
          expect(badRes, `system rejected for member_vy_result (${label})`).toMatchObject({
            ok: false,
            code: "42501",
          });
        }

        const okRes = await c.query(
          `INSERT INTO ludy_kernel.member_vy_result
           (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
           VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
          [orgId, resultId, users.sysUser, dailyRunId, subjectId],
        );
        expect(okRes.rowCount, "system inserts empty running member_vy_result for listed feature").toBe(1);

        const readRes = await c.query(
          "SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2",
          [orgId, resultId],
        );
        expect(readRes.rowCount, "system cannot SELECT member_vy_result").toBe(0);

        const checkNoWrite = async (savepoint: string, label: string, sqlText: string, params: readonly unknown[] = []) => {
          await c.query(`SAVEPOINT ${savepoint}`);
          const res = await c.query(sqlText, [...params]).then(
            (r) => ({ ok: true as const, rowCount: r.rowCount ?? 0 }),
            (e: { code?: string }) => ({ ok: false as const, code: e.code ?? "" }),
          );
          await c.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          if (res.ok) {
            expect(res.rowCount, `${label}: zero rows changed`).toBe(0);
          } else {
            expect(res.code, `${label}: refused with 42501`).toBe("42501");
          }
        };

        await checkNoWrite(
          "sp_upd_filtered",
          "system cannot UPDATE filtered member_vy_result",
          "UPDATE ludy_kernel.member_vy_result SET body = 'tamper', status = 'ready' WHERE org_id = $1 AND id = $2",
          [orgId, resultId],
        );
        await checkNoWrite(
          "sp_upd_sweep",
          "system cannot UPDATE unfiltered member_vy_result",
          "UPDATE ludy_kernel.member_vy_result SET body = 'tamper', status = 'ready'",
        );
        await checkNoWrite(
          "sp_del_filtered",
          "system cannot DELETE filtered member_vy_result",
          "DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2",
          [orgId, resultId],
        );
        await checkNoWrite(
          "sp_del_sweep",
          "system cannot DELETE unfiltered member_vy_result",
          "DELETE FROM ludy_kernel.member_vy_result",
        );
      });

      const viewerAgentFail = await outcome(
        inContext(workerUrl, systemEnter, (c) =>
          c.query(
            `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
             VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
            [orgId, randomUUID(), users.viewer],
          ),
        ),
      );
      expect(viewerAgentFail, "system cannot insert member_vy agent for viewer without vy.use").toMatchObject({
        ok: false,
        code: "42501",
      });

      const crossOrgAgentFail = await outcome(
        inContext(workerUrl, systemEnter, (c) =>
          c.query(
            `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
             VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
            [otherOrg, randomUUID(), users.other],
          ),
        ),
      );
      expect(crossOrgAgentFail, "system in orgId cannot insert member_vy agent in otherOrg").toMatchObject({
        ok: false,
        code: "42501",
      });

      const vyAgentId = await ensureAgent("vyUser");
      await admin((c) =>
        c.query(
          `UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now()
           WHERE org_id = $1 AND agent_id = $2 AND status = 'running' AND feature = 'meetings.brief_daily'`,
          [orgId, vyAgentId],
        ),
      );
      const seededDailyRunId = randomUUID();
      await inContext(
        workerUrl,
        systemEnter,
        (c) =>
          c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
            [orgId, seededDailyRunId, vyAgentId],
          ),
        true,
      );

      const appOwnerDailyFail = await outcome(
        inContext(appUrl, userEnter(users.owner), (c) =>
          c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
            [orgId, randomUUID(), users.vyUser, seededDailyRunId, subjectId],
          ),
        ),
      );
      expect(
        appOwnerDailyFail,
        "ludy_app (owner) cannot insert meetings.brief_daily result row for vyUser",
      ).toMatchObject({ ok: false, code: "42501" });

      const savedCatalog = hasDualModeCols
        ? (
            await admin((c) =>
              c.query<{ feature: string; module: string; adr: string; allow_user_start: boolean; counts_only: boolean }>(
                "SELECT feature, module, adr, allow_user_start, counts_only FROM ludy_kernel.member_vy_system_feature ORDER BY 1",
              ),
            )
          ).rows
        : (
            await admin((c) =>
              c.query<{ feature: string; module: string; adr: string }>(
                "SELECT feature, module, adr FROM ludy_kernel.member_vy_system_feature ORDER BY 1",
              ),
            )
          ).rows;
      await admin((c) => c.query("DELETE FROM ludy_kernel.member_vy_system_feature"));
      try {
        const emptyAgentFail = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
               VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
              [orgId, randomUUID(), users.sysUser],
            ),
          ),
        );
        expect(emptyAgentFail, "system cannot insert member_vy agent when member_vy_system_feature is empty").toMatchObject({
          ok: false,
          code: "42501",
        });
        const emptyRunFail = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
               VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
              [orgId, randomUUID(), vyAgentId],
            ),
          ),
        );
        expect(emptyRunFail, "system cannot insert ai_run when member_vy_system_feature is empty").toMatchObject({
          ok: false,
          code: "42501",
        });
      } finally {
        await admin(async (c) => {
          for (const row of savedCatalog) {
            if ("allow_user_start" in row && "counts_only" in row) {
              await c.query(
                `INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr, allow_user_start, counts_only)
                 VALUES ($1, $2, $3, $4, $5) ON CONFLICT (feature) DO NOTHING`,
                [row.feature, row.module, row.adr, row.allow_user_start, row.counts_only],
              );
            } else {
              await c.query(
                "INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr) VALUES ($1, $2, $3) ON CONFLICT (feature) DO NOTHING",
                [row.feature, row.module, row.adr],
              );
            }
          }
        });
      }

      const assertIndependentResultLayer = async (layerLabel: string) => {
        await inContext(workerUrl, systemEnter, async (c) => {
          for (const [caseLabel, targetUser, targetRunId, status, body, feat] of [
            ["ready with body", users.vyUser, seededDailyRunId, "ready", "text", "meetings.brief_daily"],
            ["failed without body", users.vyUser, seededDailyRunId, "failed", null, "meetings.brief_daily"],
            ["running with non-null body", users.vyUser, seededDailyRunId, "running", "text", "meetings.brief_daily"],
            ["unlisted notes.summary on matching run", users.vyUser, vyRun.runId, "running", null, "notes.summary"],
            ["viewer without vy.use", users.viewer, seededDailyRunId, "running", null, "meetings.brief_daily"],
          ] as const) {
            await c.query("SAVEPOINT sp_ind_bad");
            const bad = await outcome(
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, $5, 'meetings.brief_daily', $6, $7, $8, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), targetUser, targetRunId, feat, subjectId, status, body],
              ),
            );
            await c.query("ROLLBACK TO SAVEPOINT sp_ind_bad");
            expect(bad, `${layerLabel} rejects (${caseLabel})`).toMatchObject({ ok: false, code: "42501" });
          }

          await c.query("SAVEPOINT sp_ind_ok");
          const ok = await c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
            [orgId, randomUUID(), users.vyUser, seededDailyRunId, subjectId],
          );
          await c.query("ROLLBACK TO SAVEPOINT sp_ind_ok");
          expect(ok.rowCount, `${layerLabel} accepts valid empty running row`).toBe(1);
        });

        await admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by)
             VALUES ($1, $2, 'vy.use', false, $3)`,
            [orgId, users.vyUser, users.owner],
          ),
        );
        try {
          const deniedOwnRun = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), users.vyUser, seededDailyRunId, subjectId],
              ),
            ),
          );
          expect(
            deniedOwnRun,
            `${layerLabel} rejects vyUser own daily run once vy.use is denied`,
          ).toMatchObject({ ok: false, code: "42501" });
        } finally {
          await admin((c) =>
            c.query(
              `DELETE FROM ludy_kernel.member_permission_override
               WHERE org_id = $1 AND user_id = $2 AND permission = 'vy.use'`,
              [orgId, users.vyUser],
            ),
          );
        }
      };

      try {
        await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result DISABLE TRIGGER member_vy_result_bind"));
        try {
          await assertIndependentResultLayer("member_vy_result RLS policies without trigger");
          const appOwnerWithoutTrigger = await outcome(
            inContext(appUrl, userEnter(users.owner), (c) =>
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), users.vyUser, seededDailyRunId, subjectId],
              ),
            ),
          );
          expect(
            appOwnerWithoutTrigger,
            "member_vy_result RLS policies without trigger reject ludy_app (owner) inserting vyUser daily row",
          ).toMatchObject({ ok: false, code: "42501" });
        } finally {
          await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result ENABLE TRIGGER member_vy_result_bind"));
        }

        await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result DISABLE ROW LEVEL SECURITY"));
        try {
          await assertIndependentResultLayer("member_vy_result_bind trigger without RLS");
          const wrongMemberOnValidRun = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), users.other, seededDailyRunId, subjectId],
              ),
            ),
          );
          expect(
            wrongMemberOnValidRun,
            "member_vy_result_bind without RLS rejects active other member on valid vyUser daily run",
          ).toMatchObject({ ok: false, code: "42501" });
        } finally {
          await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result ENABLE ROW LEVEL SECURITY"));
        }

        for (const [label, applySql, undoSql] of [
          [
            "disabled user account",
            `UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id IN ('${users.vyUser}', '${users.sysUser}')`,
            `UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id IN ('${users.vyUser}', '${users.sysUser}')`,
          ],
          [
            "vy.use denied override",
            `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by)
             VALUES ('${orgId}', '${users.vyUser}', 'vy.use', false, '${users.owner}'),
                    ('${orgId}', '${users.sysUser}', 'vy.use', false, '${users.owner}')`,
            `DELETE FROM ludy_kernel.member_permission_override
             WHERE org_id = '${orgId}' AND user_id IN ('${users.vyUser}', '${users.sysUser}') AND permission = 'vy.use'`,
          ],
          [
            "removed tenant member",
            `DELETE FROM ludy_kernel.tenant_member WHERE org_id = '${orgId}' AND user_id IN ('${users.vyUser}', '${users.sysUser}')`,
            `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
             VALUES ('${orgId}', '${users.vyUser}', 'member'), ('${orgId}', '${users.sysUser}', 'member')`,
          ],
        ] as const) {
          await admin((c) => c.query(applySql));
          try {
            const blockedAgentOnSys = await outcome(
              inContext(workerUrl, systemEnter, (c) =>
                c.query(
                  `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
                   VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
                  [orgId, randomUUID(), users.sysUser],
                ),
              ),
            );
            expect(blockedAgentOnSys, `system cannot insert agent for ${label}`).toMatchObject({
              ok: false,
              code: "42501",
            });

            const blockedRun = await outcome(
              inContext(workerUrl, systemEnter, (c) =>
                c.query(
                  `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
                   VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
                  [orgId, randomUUID(), vyAgentId],
                ),
              ),
            );
            expect(blockedRun, `system cannot insert ai_run for ${label}`).toMatchObject({ ok: false, code: "42501" });

            const blockedRes = await outcome(
              inContext(workerUrl, systemEnter, (c) =>
                c.query(
                  `INSERT INTO ludy_kernel.member_vy_result
                   (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                   VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                  [orgId, randomUUID(), users.vyUser, seededDailyRunId, randomUUID()],
                ),
              ),
            );
            expect(blockedRes, `system cannot insert member_vy_result for ${label}`).toMatchObject({
              ok: false,
              code: "42501",
            });
          } finally {
            await admin((c) => c.query(undoSql));
          }
        }
      } finally {
        await admin((c) =>
          c.query(`UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
            seededDailyRunId,
          ]),
        );
      }

      const wrongModRunId = randomUUID();
      await admin(async (c) => {
        await c.query("BEGIN");
        try {
          await c.query("SET LOCAL session_replication_role = replica");
          await c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES ($1, $2, $3, 'notes', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
            [orgId, wrongModRunId, vyAgentId],
          );
          await c.query("COMMIT");
        } catch (err) {
          await c.query("ROLLBACK");
          throw err;
        }
      });
      try {
        await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result DISABLE ROW LEVEL SECURITY"));
        try {
          const wrongActiveMemberRes = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), users.other, wrongModRunId, subjectId],
              ),
            ),
          );
          expect(
            wrongActiveMemberRes,
            "member_vy_result_bind rejects active other member paired with vyUser daily run",
          ).toMatchObject({ ok: false, code: "42501" });

          const wrongModRes = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
                 VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
                [orgId, randomUUID(), users.vyUser, wrongModRunId, subjectId],
              ),
            ),
          );
          expect(
            wrongModRes,
            "member_vy_result_bind without RLS rejects valid feature paired with mismatched run module",
          ).toMatchObject({ ok: false, code: "42501" });
        } finally {
          await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result ENABLE ROW LEVEL SECURITY"));
        }
      } finally {
        await admin((c) =>
          c.query(`UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
            wrongModRunId,
          ]),
        );
      }
    });

    it("enforces counts-only bodies on member_vy_result, immutable module on system ai_run, and click-feature exclusion on expired system cleanup (#5073)", async () => {
      if (!hasSystemFeature) return;

      const vyRun = await liveRun("vyUser");
      const dailyRunId = randomUUID();
      const dailyResultId = randomUUID();
      await inContext(
        workerUrl,
        systemEnter,
        async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
            [orgId, dailyRunId, vyRun.agentId],
          );
          await c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES ($1, $2, $3, $4, 'meetings.brief_daily', 'meetings.brief_daily', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
            [orgId, dailyResultId, users.vyUser, dailyRunId, randomUUID()],
          );
        },
        true,
      );
      try {
        const userSysRun = await outcome(
          inContext(appUrl, userEnter(users.vyUser), (c) =>
            c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
               VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
              [orgId, randomUUID(), vyRun.agentId],
            ),
          ),
        );
        expect(userSysRun, "user context cannot insert system-only feature ai_run row").toMatchObject({ ok: false, code: "42501" });

        const modChange = await outcome(
          admin((c) => c.query(`UPDATE ludy_kernel.ai_run SET module = 'notes' WHERE org_id = $1 AND id = $2`, [orgId, dailyRunId])),
        );
        expect(modChange, "ai_run.module is immutable on system-startable member_vy runs").toMatchObject({ ok: false, code: "42501" });

        await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result DISABLE ROW LEVEL SECURITY"));
        try {
          const sysResultMutate = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `UPDATE ludy_kernel.member_vy_result SET status = 'failed', tainted = false WHERE org_id = $1 AND id = $2`,
                [orgId, dailyResultId],
              ),
            ),
          );
          expect(sysResultMutate, "member_vy_result_bind blocks system UPDATE mutating status + tainted").toMatchObject({
            ok: false,
            code: "42501",
          });
          const sysTaintedOnly = await outcome(
            inContext(workerUrl, systemEnter, (c) =>
              c.query(
                `UPDATE ludy_kernel.member_vy_result SET tainted = false WHERE org_id = $1 AND id = $2`,
                [orgId, dailyResultId],
              ),
            ),
          );
          expect(sysTaintedOnly, "member_vy_result_bind fires on tainted-only UPDATE (no OF column filter)").toMatchObject({
            ok: false,
            code: "42501",
          });
        } finally {
          await admin((c) => c.query("ALTER TABLE ludy_kernel.member_vy_result ENABLE ROW LEVEL SECURITY"));
        }

        await inContext(workerUrl, memberEnter(vyRun.agentId, dailyRunId), async (c) => {
          for (const badBody of [
            "Tom tat hop luc 9h voi khach A",
            JSON.stringify({ meetings: 2, note: "khong duoc luu chu" }),
            JSON.stringify({ acme_secret_meeting: 1 }),
            '{"v":1,"v":2}',
            JSON.stringify([1, 2]),
          ]) {
            await c.query("SAVEPOINT sp_counts_bad");
            const badRes = await outcome(
              c.query(
                `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = $3 WHERE org_id = $1 AND id = $2`,
                [orgId, dailyResultId, badBody],
              ),
            );
            await c.query("ROLLBACK TO SAVEPOINT sp_counts_bad");
            expect(badRes, `member_vy_result_bind rejects non-counts body: ${badBody}`).toMatchObject({ ok: false, code: "23514" });
          }

          const okRes = await c.query(
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = $3 WHERE org_id = $1 AND id = $2`,
            [orgId, dailyResultId, JSON.stringify({ meetings: 2, lines: 4 })],
          );
          expect(okRes.rowCount, "member_vy_result_bind accepts allowlisted integer counter JSON").toBe(1);
        });

        const clickCleanup = await outcome(
          inContext(workerUrl, systemEnter, (c) =>
            c.query(`SELECT ludy_kernel.member_vy_close_expired_system_run($1::uuid, 'notes.summary')`, [vyRun.agentId]),
          ),
        );
        expect(clickCleanup, "member_vy_close_expired_system_run refuses click-only feature").toMatchObject({ ok: false, code: "22023" });

        const appCleanup = await outcome(
          inContext(appUrl, userEnter(users.vyUser), (c) =>
            c.query(`SELECT ludy_kernel.member_vy_close_expired_system_run($1::uuid, 'meetings.brief_daily')`, [vyRun.agentId]),
          ),
        );
        expect(appCleanup, "ludy_app cannot execute member_vy_close_expired_system_run").toMatchObject({ ok: false, code: "42501" });
      } finally {
        await admin((c) =>
          c.query(`UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now() WHERE org_id = $1 AND id = $2 AND status = 'running'`, [
            orgId,
            dailyRunId,
          ]),
        );
      }
    });

    it("enforces dual-mode triggers, private non-counts storage, subject_type=meeting, and redaction/delete cancellation (#13450)", async () => {
      const appPool = createDbPool({ connectionString: appUrl, max: 2 }, dbIds);
      const workerPool = createDbPool({ connectionString: workerUrl, max: 2 }, dbIds);
      pools.push(appPool, workerPool);
      const register = {
        commands: [...kernelCommands, ...financeCommands, ...meetingsCommands],
        queries: [...kernelQueries({ inboundDomain: "in.test" }), ...financeQueries, ...meetingsQueries],
      };
      const appRt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(register);
      const workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(register);

      const agentId = await ensureAgent("vyUser");
      const clearFeatureRuns = (features: readonly string[]) =>
        admin((c) =>
          c.query(
            `UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now()
             WHERE org_id = $1 AND agent_id = $2 AND status = 'running' AND feature = ANY($3::text[])`,
            [orgId, agentId, [...features]],
          ),
        );

      await clearFeatureRuns(["meetings.transcribe", "meetings.summary", "meetings.brief_daily"]);

      // 1. User actor can start dual-mode meetings.transcribe / meetings.summary (allow_user_start = true)
      //    both via direct SQL and via kernel.member_vy.run.start, but stays blocked on system-only meetings.brief_daily.
      for (const feat of ["meetings.transcribe", "meetings.summary"] as const) {
        const userRunId = randomUUID();
        const inserted = await outcome(
          inContext(appUrl, userEnter(users.vyUser), (c) =>
            c.query(
              `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
               VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', $4)`,
              [orgId, userRunId, agentId, feat],
            ),
          ),
        );
        expect(inserted.ok, `user can insert dual-mode ${feat}`).toBe(true);
        const cmdStarted = await appRt.execute<{ runId: string; resultId: string }>(
          "kernel.member_vy.run.start",
          { feature: feat, subjectType: "meeting", subjectId: randomUUID() },
          { actor: asUser(users.vyUser), orgId },
        );
        expect(cmdStarted.runId, `user can start dual-mode ${feat} via kernel.member_vy.run.start`).toBeTruthy();
      }
      const userBriefBlocked = await outcome(
        inContext(appUrl, userEnter(users.vyUser), (c) =>
          c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.brief_daily')`,
            [orgId, randomUUID(), agentId],
          ),
        ),
      );
      expect(userBriefBlocked, "user stays blocked on system-only meetings.brief_daily").toMatchObject({ ok: false, code: "42501" });
      await expect(
        appRt.execute(
          "kernel.member_vy.run.start",
          { feature: "meetings.brief_daily", subjectType: "member", subjectId: users.vyUser },
          { actor: asUser(users.vyUser), orgId },
        ),
        "user cannot start system-only meetings.brief_daily via kernel.member_vy.run.start",
      ).rejects.toMatchObject({ code: "VALIDATION", status: 422 });
      await clearFeatureRuns(["meetings.transcribe", "meetings.summary"]);

      // 2. System start_daily requires subjectId for meetings.transcribe and meetings.summary, and sets subject_type = 'meeting'.
      for (const feat of ["meetings.transcribe", "meetings.summary"] as const) {
        await expect(
          workerRt.execute("kernel.member_vy.run.start_daily", { userId: users.vyUser, feature: feat }, { actor: SYSTEM, orgId }),
          `${feat} without subjectId is rejected`,
        ).rejects.toMatchObject({ code: "VALIDATION", status: 422 });
      }

      const meetingForRedact = randomUUID();
      const startedTranscribe = await workerRt.execute<{ runId: string; resultId: string; agentId: string }>(
        "kernel.member_vy.run.start_daily",
        { userId: users.vyUser, feature: "meetings.transcribe", subjectId: meetingForRedact },
        { actor: SYSTEM, orgId },
      );
      const startedSummary = await workerRt.execute<{ runId: string; resultId: string; agentId: string }>(
        "kernel.member_vy.run.start_daily",
        { userId: users.vyUser, feature: "meetings.summary", subjectId: meetingForRedact },
        { actor: SYSTEM, orgId },
      );

      const seededResults = (
        await admin((c) =>
          c.query<{ run_id: string; feature: string; subject_type: string; subject_id: string; status: string; body: string | null }>(
            `SELECT run_id, feature, subject_type, subject_id, status, body
             FROM ludy_kernel.member_vy_result
             WHERE org_id = $1 AND run_id = ANY($2::uuid[])
             ORDER BY feature`,
            [orgId, [startedTranscribe.runId, startedSummary.runId]],
          ),
        )
      ).rows;
      expect(seededResults).toEqual([
        { run_id: startedSummary.runId, feature: "meetings.summary", subject_type: "meeting", subject_id: meetingForRedact, status: "running", body: null },
        { run_id: startedTranscribe.runId, feature: "meetings.transcribe", subject_type: "meeting", subject_id: meetingForRedact, status: "running", body: null },
      ]);

      // 3. System actor still cannot insert ready/body/failed rows or SELECT/UPDATE/DELETE member_vy_result
      //    for dual-mode features even with counts_only = false.
      await inContext(workerUrl, systemEnter, async (c) => {
        for (const [label, status, body] of [
          ["ready with json body", "ready", JSON.stringify({ summary: "Bi mat" })],
          ["running with body", "running", "leak"],
          ["failed", "failed", null],
        ] as const) {
          await c.query("SAVEPOINT sp_dual_sys");
          const res = await outcome(
            c.query(
              `INSERT INTO ludy_kernel.member_vy_result
               (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
               VALUES ($1, $2, $3, $4, 'meetings.summary', 'meeting', $5, $6, $7, true, true, now() + interval '30 minutes')`,
              [orgId, randomUUID(), users.vyUser, startedSummary.runId, meetingForRedact, status, body],
            ),
          );
          await c.query("ROLLBACK TO SAVEPOINT sp_dual_sys");
          expect(res, `system cannot insert dual-mode result (${label})`).toMatchObject({ ok: false, code: "42501" });
        }
        const sysSelect = await c.query(
          "SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND run_id = $2",
          [orgId, startedSummary.runId],
        );
        expect(sysSelect.rowCount, "system cannot SELECT dual-mode member_vy_result").toBe(0);
      });

      // 4. Member's own member_vy context CAN store full private JSON body for dual-mode features (counts_only = false).
      await inContext(
        workerUrl,
        memberEnter(startedSummary.agentId, startedSummary.runId),
        async (c) => {
          const stored = await c.query(
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = $3 WHERE org_id = $1 AND id = $2`,
            [orgId, startedSummary.resultId, JSON.stringify({ summary: "Tom tat rieng tu", decisions: [], actionItems: [] })],
          );
          expect(stored.rowCount, "member_vy context stores full private JSON body for meetings.summary").toBe(1);
        },
        true,
      );
      await workerRt.execute(
        "kernel.member_vy.run.finish",
        { runId: startedSummary.runId, errorCode: null },
        { actor: SYSTEM, orgId },
      );

      // 5. Redaction path: kernel.member_vy.subject_results.drop cancels in-flight system-started transcribe
      //    and drops both ready and running private results for that meeting.
      const dropped = await appRt.execute<{ cancelled: number; removed: number }>(
        "kernel.member_vy.subject_results.drop",
        { subjectType: "meeting", subjectId: meetingForRedact },
        { actor: asUser(users.vyUser), orgId },
      );
      expect(dropped.cancelled, "in-flight system-started transcribe run cancelled on redaction").toBe(1);
      expect(dropped.removed, "both meeting private results dropped on redaction").toBe(2);
      const afterDropRuns = (
        await admin((c) =>
          c.query<{ id: string; status: string; error: string | null }>(
            "SELECT id, status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = ANY($2::uuid[])",
            [orgId, [startedTranscribe.runId, startedSummary.runId]],
          ),
        )
      ).rows;
      expect(afterDropRuns.find((r) => r.id === startedTranscribe.runId)).toMatchObject({ status: "cancelled", error: "SUBJECT_REDACTED" });

      // 6. Meeting delete path: DELETE FROM ludy_meetings.meeting fires meeting_discard_transcribe() and cancels
      //    in-flight system-started meetings.transcribe and meetings.summary runs.
      const hasMeetingTable = Boolean(
        (await admin((c) => c.query<{ ok: string | null }>("SELECT to_regclass('ludy_meetings.meeting')::text AS ok"))).rows[0]?.ok,
      );
      if (hasMeetingTable) {
        const meetingForDelete = randomUUID();
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_meetings.meeting
             (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
             VALUES ($1, $2, 'Hop xoa thu', 'vi', now(), $3, 'attendees', 'ready', 'told_at_start', $3, now(), '2026-11-v1', current_date + 30, current_date + 365)`,
            [orgId, meetingForDelete, users.vyUser],
          ),
        );
        const delTranscribe = await workerRt.execute<{ runId: string }>(
          "kernel.member_vy.run.start_daily",
          { userId: users.vyUser, feature: "meetings.transcribe", subjectId: meetingForDelete },
          { actor: SYSTEM, orgId },
        );
        const delSummary = await workerRt.execute<{ runId: string }>(
          "kernel.member_vy.run.start_daily",
          { userId: users.vyUser, feature: "meetings.summary", subjectId: meetingForDelete },
          { actor: SYSTEM, orgId },
        );
        await admin((c) => c.query("DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2", [orgId, meetingForDelete]));
        const afterDeleteRuns = (
          await admin((c) =>
            c.query<{ id: string; status: string; error: string | null }>(
              "SELECT id, status, error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = ANY($2::uuid[])",
              [orgId, [delTranscribe.runId, delSummary.runId]],
            ),
          )
        ).rows;
        expect(afterDeleteRuns.find((r) => r.id === delTranscribe.runId)).toMatchObject({ status: "cancelled", error: "MEETING_REMOVED" });
        expect(afterDeleteRuns.find((r) => r.id === delSummary.runId)).toMatchObject({ status: "cancelled", error: "MEETING_REMOVED" });
        const remainingResults = (
          await admin((c) =>
            c.query<{ id: string }>(
              "SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_type = 'meeting' AND subject_id = $2",
              [orgId, meetingForDelete],
            ),
          )
        ).rows;
        expect(remainingResults).toEqual([]);
      }
    });

    it("pins meeting_post_call_lock worker-only/cross-org access and source_result_id immutability & liveness (#13488)", async () => {
      const hasLockFn = Boolean(
        (await admin((c) => c.query<{ ok: string | null }>("SELECT to_regprocedure('ludy_meetings.meeting_post_call_lock(uuid,uuid,uuid)')::text AS ok"))).rows[0]?.ok,
      );
      expect(hasLockFn, "ludy_meetings.meeting_post_call_lock exists").toBe(true);

      // 1. ludy_app is refused EXECUTE on ludy_meetings.meeting_post_call_lock (42501).
      const appLock = await inContext(appUrl, userEnter(users.vyUser), (c) =>
        outcome(c.query("SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid)", [orgId, randomUUID(), users.vyUser])),
      );
      expect(appLock, "ludy_app cannot execute meeting_post_call_lock").toMatchObject({ ok: false, code: "42501" });

      // 2. Worker system context cannot probe another org's meeting (42501).
      const crossOrgLock = await inContext(workerUrl, systemEnter, (c) =>
        outcome(c.query("SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid)", [randomUUID(), randomUUID(), users.vyUser])),
      );
      expect(crossOrgLock, "cross-org meeting_post_call_lock is refused").toMatchObject({ ok: false, code: "42501" });

      // 3. Member-vy agent context cannot execute meeting_post_call_lock (worker system context only).
      const live = await liveRun("vyUser");
      const agentLock = await inContext(workerUrl, memberEnter(live.agentId, live.runId), (c) =>
        outcome(c.query("SELECT ludy_meetings.meeting_post_call_lock($1::uuid, $2::uuid, $3::uuid)", [orgId, randomUUID(), users.vyUser])),
      );
      expect(agentLock, "member_vy agent context cannot execute meeting_post_call_lock").toMatchObject({ ok: false, code: "42501" });

      // 4. source_result_id liveness and immutability enforced by member_vy_result_bind() trigger.
      const vyAgentId = await ensureAgent("vyUser");
      const otherAgentId = await ensureAgent("other");
      const subjectId = randomUUID();
      const srcRunId = randomUUID();
      const srcResultId = randomUUID();
      const otherSrcRunId = randomUUID();
      const otherSrcResultId = randomUUID();
      const sumRunId = randomUUID();
      const sumResultId = randomUUID();

      await admin(async (c) => {
        await c.query(
          `UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now()
           WHERE org_id = $1 AND agent_id = ANY($2::uuid[]) AND status = 'running' AND feature = ANY(ARRAY['meetings.transcribe', 'meetings.summary'])`,
          [orgId, [vyAgentId, otherAgentId]],
        );
      });
      await inContext(
        workerUrl,
        systemEnter,
        async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
             VALUES
               ($1, $2, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.transcribe'),
               ($1, $4, $5, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.transcribe'),
               ($1, $6, $3, 'meetings', 'running', true, now(), now() + interval '30 minutes', 'meetings.summary')`,
            [orgId, srcRunId, vyAgentId, otherSrcRunId, otherAgentId, sumRunId],
          );
          await c.query(
            `INSERT INTO ludy_kernel.member_vy_result
             (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at)
             VALUES
               ($1, $2, $3, $4, 'meetings.transcribe', 'meeting', $5, 'running', NULL, true, true, now() + interval '30 minutes'),
               ($1, $6, $7, $8, 'meetings.transcribe', 'meeting', $5, 'running', NULL, true, true, now() + interval '30 minutes')`,
            [orgId, srcResultId, users.vyUser, srcRunId, subjectId, otherSrcResultId, users.other, otherSrcRunId],
          );
        },
        true,
      );
      await inContext(
        workerUrl,
        memberEnter(otherAgentId, otherSrcRunId),
        async (c) => {
          await c.query(
            `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = '[]' WHERE org_id = $1 AND id = $2`,
            [orgId, otherSrcResultId],
          );
        },
        true,
      );
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.ai_run SET status = 'succeeded', finished_at = now() WHERE org_id = $1 AND id = $2`, [orgId, otherSrcRunId]),
      );

      try {
        // Missing, non-ready (running), and other-member source_result_id inserts are all refused with 23514.
        for (const [label, badSource] of [
          ["missing source", randomUUID()],
          ["non-ready running source", srcResultId],
          ["other member ready source", otherSrcResultId],
        ] as const) {
          const refused = await inContext(workerUrl, systemEnter, (c) =>
            outcome(
              c.query(
                `INSERT INTO ludy_kernel.member_vy_result
                 (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at, source_result_id)
                 VALUES ($1, $2, $3, $4, 'meetings.summary', 'meeting', $5, 'running', NULL, true, true, now() + interval '30 minutes', $6)`,
                [orgId, randomUUID(), users.vyUser, sumRunId, subjectId, badSource],
              ),
            ),
          );
          expect(refused, `bound meetings.summary rejects ${label}`).toMatchObject({ ok: false, code: "23514" });
        }

        // Once the recorder's own transcribe result is ready, inserting the bound meetings.summary row succeeds.
        await inContext(
          workerUrl,
          memberEnter(vyAgentId, srcRunId),
          async (c) => {
            await c.query(
              `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = '[]' WHERE org_id = $1 AND id = $2`,
              [orgId, srcResultId],
            );
          },
          true,
        );
        await admin((c) =>
          c.query(`UPDATE ludy_kernel.ai_run SET status = 'succeeded', finished_at = now() WHERE org_id = $1 AND id = $2`, [orgId, srcRunId]),
        );
        await inContext(
          workerUrl,
          systemEnter,
          async (c) => {
            const ins = await c.query(
              `INSERT INTO ludy_kernel.member_vy_result
               (org_id, id, member_user_id, run_id, feature, subject_type, subject_id, status, body, tainted, private_read, expires_at, source_result_id)
               VALUES ($1, $2, $3, $4, 'meetings.summary', 'meeting', $5, 'running', NULL, true, true, now() + interval '30 minutes', $6)`,
              [orgId, sumResultId, users.vyUser, sumRunId, subjectId, srcResultId],
            );
            expect(ins.rowCount, "bound meetings.summary insert succeeds when source is ready").toBe(1);
          },
          true,
        );

        // Mutating source_result_id via UPDATE is refused with 42501.
        const mutateSource = await admin((c) =>
          outcome(
            c.query(
              `UPDATE ludy_kernel.member_vy_result SET source_result_id = $3 WHERE org_id = $1 AND id = $2`,
              [orgId, sumResultId, randomUUID()],
            ),
          ),
        );
        expect(mutateSource, "UPDATE mutating source_result_id is refused").toMatchObject({ ok: false, code: "42501" });

        // Deleting the bound source result blocks marking the summary result ready (23514), while failing remains allowed.
        await admin((c) => c.query(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2`, [orgId, srcResultId]));
        const readyAfterDelete = await inContext(workerUrl, memberEnter(vyAgentId, sumRunId), (c) =>
          outcome(
            c.query(
              `UPDATE ludy_kernel.member_vy_result SET status = 'ready', body = '{"summary":"x"}' WHERE org_id = $1 AND id = $2`,
              [orgId, sumResultId],
            ),
          ),
        );
        expect(readyAfterDelete, "marking bound summary ready after source deletion is refused").toMatchObject({ ok: false, code: "23514" });
        const failAfterDelete = await inContext(
          workerUrl,
          memberEnter(vyAgentId, sumRunId),
          (c) =>
            outcome(
              c.query(
                `UPDATE ludy_kernel.member_vy_result SET status = 'failed', body = NULL, error_code = 'RUN_CANCELLED' WHERE org_id = $1 AND id = $2`,
                [orgId, sumResultId],
              ),
            ),
          true,
        );
        expect(failAfterDelete, "failing bound summary after source deletion remains allowed").toMatchObject({ ok: true });
      } finally {
        await admin(async (c) => {
          await c.query(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, [srcResultId, otherSrcResultId, sumResultId]]);
          await c.query(
            `UPDATE ludy_kernel.ai_run SET status = 'cancelled', finished_at = now()
             WHERE org_id = $1 AND id = ANY($2::uuid[]) AND status = 'running'`,
            [orgId, [srcRunId, sumRunId]],
          );
        });
      }
    });
  });
});
