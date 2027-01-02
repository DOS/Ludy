// In-app notifications of the kernel, finance, notes, projects and meetings (#671): the kinds the settings list, what an item opens, and how
// a VAT period reads. Social's are apart (lib/social-notifications.ts, #637). No React imports, so it is unit tested.
import { PROJECT_AUTOMATION_TRIGGER_EVENTS } from '@ludy/kernel-contract';
import { z } from 'zod';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { steppedIndex } from './review.ts';
import { readSearch, type Defined } from './search.ts';

// The kinds a member can turn off, by module, in the order the settings list them.
export const NOTIFICATION_KINDS = {
  // A task given or moved to my seat (#2588); a task that came to me because its holder can no longer read its legal entity (#1799); an original e-invoice attached
  // to a posted invoice that differs from it or is not verified (#2335).
  // A conversation that is New and needs an answer (CV3, #2306): told to the assignee, else the available members who read it, else owners and admins.
  kernel: ['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted', 'kernel.original_flagged', 'kernel.ai_budget', 'kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.flow_notice'],
  // A connection of the books that needs a person (#6549): a bank feed connection that expired.
  finance: ['finance.bank_attention', 'finance.portal_attention', 'finance.period_closing', 'finance.tax_deadline', 'finance.household_tax', 'finance.connection_attention'],
  // A to-do's reminder (#1675): it holds no text, the to-do shows in My work.
  notes: ['notes.todo_due'],
  // An ad account whose connection stopped, so its updates are paused until an owner or admin connects it again (#2219).
  ads: ['kernel.channel_expired'],
  // A project weekly status mailed to members (#2609), a member notice fired by a project automation rule (#7592),
  // async project comms mentions/replies (Wave 15G, #7718), subcontractor work-order submissions (#11125),
  // and overdue client-portal approval reminders queued for human review (#11180).
  projects: [
    'projects.weekly_status',
    'projects.automation_alert',
    'projects.comms_mention',
    'projects.comms_reply',
    'projects.work_order_submitted',
    'projects.portal_reminder_pending',
  ],
  // A reply to the recorder's follow-up email that asked to stop it (#12178): applied, or read and not applied so the address is added by hand; it holds the outcome only and opens the Inbox thread of the reply.
  // About 30 minutes before the next meeting of a series: how many of my items from the previous meeting are still open (#3542). It holds a count and the previous meeting, no title.
  // And the recorder's "minutes draft ready" notice (#3730): it holds no text of the draft, and the same switch turns off its email. And the opt-in "meetings today" notice (#3955): a count and a link, no title; the same switch turns off its email.
  meetings: ['meetings.series_open_items', 'meetings.followup_stop', 'meetings.summary_ready', 'meetings.morning', 'meetings.weekly', 'meetings.tracker_alert'],
  // Pre-send internal approval workflow notices for eSign (#6346, #6347): zero free-text detail ({ round }).
  sign: ['sign.approval_requested', 'sign.approval_approved', 'sign.approval_changes_requested', 'sign.scheduled_send_failed'],
  // Stage 37 S37-1 (#9727): strictly content-free PDPL-safe native HR notifications (zero VND amounts, zero PII).
  hr: [
    'hr.approval_waiting',
    'hr.attendance_reminder',
    'hr.timesheet_published',
    'hr.shift_published',
    'hr.payslip_published',
    'hr.certificate_renewal_due',
  ],
  // Unified @mention backend for Ludy Messenger (#13387): content-free teammate @mention notice (zero message body/PII).
  messenger: ['messenger.mention'],
} as const;
export type KnownNotificationKind = (typeof NOTIFICATION_KINDS)[keyof typeof NOTIFICATION_KINDS][number];

// The kinds of the modules this deployment runs.
export function notificationKinds(modules: readonly string[]): KnownNotificationKind[] {
  return Object.entries(NOTIFICATION_KINDS).flatMap(([module, kinds]) => (module === 'kernel' || modules.includes(module) ? [...kinds] : []));
}

// The message key of a kind ('kernel.approval_waiting' is kinds.kernel_approval_waiting).
type Underscored<K extends string> = K extends `${infer M}.${infer N}` ? `${M}_${N}` : never;
export const kindKey = (kind: KnownNotificationKind) => kind.replace('.', '_') as Underscored<KnownNotificationKind>;

// Kinds shown but never turned off, so not in the settings: a notice an action waits on (#1678: a personal-data erasure
// deletes the private items it names once their authors were told; #4069: an AI app connected before its Engage reads existed can now read the Hộp thư, bookings and ads, and its owner is
// told once whatever they muted, because it is about their own consent).
export const REQUIRED_NOTIFICATION_KINDS = [
  'kernel.personal_data_notice',
  'kernel.mcp_engage_reads',
  // The org's default Vy could not be made at, or ended by, the AI gateway after several tries (#7660): told to the owners and admins, once, never muted; it goes when the sweep succeeds.
  'kernel.coworker_provision_stuck',
  // Commercial monthly/storage soft quota warning (#12738 Slice 1E, Section 4.4): told once per month to owners and admins, never muted.
  'kernel.quota_warning',
  // An automation flow was auto-paused after consecutive failures or lost actor permissions (#13408, #13542): told to owners and admins, never muted.
  'kernel.flow_paused',
  // An automation flow dropped events because a rate or concurrency cap was reached (#13610): told once per flow per Vietnam day to owners and admins, never muted.
  'kernel.flow_rate_limited',
  'kernel.telegram_chat_displaced',
  'email.guard_paused',
  'email.api_guard_paused',
  'email.domain_failing',
  // A hosted shared mailbox password was rotated after a member departed (#13566): told to mailbox managers/admins so they can issue a new password, never muted.
  'mail.hosted_mailbox_password_rotated',
  // A hosted custom domain lost both MX and DKIM ownership verification (#13566): warns owners/admins before 7-day revocation, never muted.
  'mail.hosted_domain_ownership_failing',
  // A receiving bank account number was recorded or its bank replaced (#6816): a security notice to the owners, never muted.
  'finance.bank_number_changed',
  // The shared monthly Zalo ZNS VND spend cap was reached (#8178): told to owners once per month, never muted.
  'crm.zns_cap_reached',
  // Uy Autopilot applied a stop-loss/cap auto-pause or raised an escalation (#13256): told once per account, reason, and day to owners and admins, never muted.
  'ads.autopilot_paused',
  'ads.autopilot_escalated',
] as const;
type ShownNotificationKind = KnownNotificationKind | (typeof REQUIRED_NOTIFICATION_KINDS)[number];

export const isKnownKind = (kind: string): kind is ShownNotificationKind =>
  (REQUIRED_NOTIFICATION_KINDS as readonly string[]).includes(kind) || Object.values(NOTIFICATION_KINDS).some((kinds) => (kinds as readonly string[]).includes(kind));

// What a finance.bank_number_changed notice says (#6816): the last four digits (never more), the chart account, whether a number was added or only its bank replaced, and who did it. `by` is a user id the notice
// keeps; the name is read from the org's members when the notice is shown, so a member who left or was renamed is never copied here. Anything that is not four digits reads as no digits.
export function bankNumberChange(detail: Readonly<Record<string, string | undefined>>): { last4: string; account: string; change: 'new' | 'bank'; by: string | null } {
  return {
    last4: /^\d{4}$/.test(detail.last4 ?? '') ? (detail.last4 as string) : '',
    account: detail.bankAccount ?? '',
    change: detail.change === 'bank' ? 'bank' : 'new',
    by: detail.by ? detail.by : null,
  };
}

// The name of a member by id, from the org's members: the display name, else the email, else nothing (the caller says "a member").
export function memberNameOf(members: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>, userId: string | null): string | null {
  if (!userId) return null;
  const m = members.find((x) => x.userId === userId);
  return m ? m.displayName?.trim() || m.email || null : null;
}

// The reasons a finance.connection_attention notice carries (#6549): an expired connection and the closed kinds a bank feed's last pull ended in. The text of each is its own message
// (text.connection_attention_<reason>); anything else (a reason a later version adds) reads as the general one.
export const CONNECTION_ATTENTION_REASONS = ['expired', 'credentials', 'clock', 'config', 'bad_page', 'too_many_lines', 'rate_limited', 'upstream'] as const;
export type ConnectionAttentionReason = (typeof CONNECTION_ATTENTION_REASONS)[number];
export function connectionAttentionReason(reason: string | undefined): ConnectionAttentionReason | 'other' {
  return (CONNECTION_ATTENTION_REASONS as readonly string[]).includes(reason ?? '') ? (reason as ConnectionAttentionReason) : 'other';
}

// The reasons of the same notice for an e-invoice provider connection (#6557): its credential was refused, the member who connected it left, or it expired some other way. The provider id in the
// detail tells the notice apart from a bank feed's, so an e-invoice notice is never worded as a bank feed. Anything else reads as the general e-invoice one.
export const EINVOICE_CONNECTION_REASONS = ['credentials_refused', 'owner_left', 'expired'] as const;
export type EInvoiceConnectionReason = (typeof EINVOICE_CONNECTION_REASONS)[number];
export function einvoiceConnectionReason(reason: string | undefined): EInvoiceConnectionReason | 'other' {
  return (EINVOICE_CONNECTION_REASONS as readonly string[]).includes(reason ?? '') ? (reason as EInvoiceConnectionReason) : 'other';
}
// Whether a finance.connection_attention notice is about an e-invoice provider connection (its channel provider id is `einvoice_<adapter>`).
export const isEInvoiceConnectionNotice = (detail: Record<string, string>): boolean => (detail.provider ?? '').startsWith('einvoice_');

// The MISA accounting connections (#6694): their channel provider ids and the product name the notice shows. Only these two ids, no other `accounting_` one; the id picks the product, never a bank feed's or an e-invoice provider's words.
export const MISA_CONNECTION_PRODUCTS = { accounting_misa_amis: 'MISA AMIS', accounting_misa_asp: 'MISA ASP' } as const;
// The reasons of a MISA connection's expiry notice (#6700): the member who connected it is no longer an owner or admin, or the plain expiry; anything else reads as the plain one.
export const MISA_CONNECTION_REASONS = ['owner_left', 'expired'] as const;
export type MisaConnectionReason = (typeof MISA_CONNECTION_REASONS)[number];
export const misaConnectionReason = (reason: string | undefined): MisaConnectionReason => ((MISA_CONNECTION_REASONS as readonly string[]).includes(reason ?? '') ? (reason as MisaConnectionReason) : 'expired');
export const misaConnectionProduct = (detail: Record<string, string>): (typeof MISA_CONNECTION_PRODUCTS)[keyof typeof MISA_CONNECTION_PRODUCTS] | null =>
  Object.hasOwn(MISA_CONNECTION_PRODUCTS, detail.provider ?? '') ? MISA_CONNECTION_PRODUCTS[detail.provider as keyof typeof MISA_CONNECTION_PRODUCTS] : null;

// Read-only POS connections (#13957): provider ids and closed expiry reasons for finance.connection_attention.
export const POS_CONNECTION_PRODUCTS = { pos_kiotviet: 'KiotViet', pos_sapo: 'Sapo', pos_haravan: 'Haravan' } as const;
export const POS_CONNECTION_REASONS = ['owner_left', 'expired'] as const;
export type PosConnectionReason = (typeof POS_CONNECTION_REASONS)[number];
export const posConnectionReason = (reason: string | undefined): PosConnectionReason =>
  (POS_CONNECTION_REASONS as readonly string[]).includes(reason ?? '') ? (reason as PosConnectionReason) : 'expired';
export const posConnectionProduct = (detail: Record<string, string>): (typeof POS_CONNECTION_PRODUCTS)[keyof typeof POS_CONNECTION_PRODUCTS] | null =>
  Object.hasOwn(POS_CONNECTION_PRODUCTS, detail.provider ?? '') ? POS_CONNECTION_PRODUCTS[detail.provider as keyof typeof POS_CONNECTION_PRODUCTS] : null;

// Closed reason codes carried by email.domain_failing (#6612); anything unknown falls back to 'other'.
export const EMAIL_DOMAIN_FAILING_REASONS = ['dns_unavailable', 'held_elsewhere', 'dns_mismatch'] as const;
export type EmailDomainFailingReason = (typeof EMAIL_DOMAIN_FAILING_REASONS)[number];
export function emailDomainFailingReason(reason: string | undefined): EmailDomainFailingReason | 'other' {
  return (EMAIL_DOMAIN_FAILING_REASONS as readonly string[]).includes(reason ?? '') ? (reason as EmailDomainFailingReason) : 'other';
}

// Why a scheduled signing send did not go out (#8503): the closed code the kernel stores, grouped into what the sender can do about it.
export type SignScheduledSendFailedReason = 'content_changed' | 'sender_invalid' | 'missed' | 'approval' | 'other';

export function signScheduledSendFailedReason(code: string | undefined): SignScheduledSendFailedReason {
  switch (code) {
    case 'SIGN_SCHEDULE_CONTENT_CHANGED':
      return 'content_changed';
    case 'SIGN_SCHEDULE_SENDER_INVALID':
      return 'sender_invalid';
    case 'SIGN_SCHEDULE_MISSED':
      return 'missed';
    case 'SIGN_APPROVAL_NOT_APPROVED':
    case 'SIGN_APPROVAL_STALE':
    case 'SIGN_APPROVAL_THRESHOLD_REQUIRED':
      return 'approval';
    default:
      return 'other';
  }
}

// Closed trigger events carried by projects.automation_alert (#7592); any unknown/future trigger falls back to 'other'.
export type ProjectAutomationAlertTriggerKey =
  | 'task_created'
  | 'task_status_changed'
  | 'task_priority_changed'
  | 'task_subtasks_all_done'
  | 'github_pr_merged'
  | 'triage_received'
  | 'cycle_completed'
  | 'task_overdue'
  | 'task_due_soon'
  | 'custom_field_changed'
  | 'meeting_minutes_published'
  | 'meeting_action_item_overdue'
  | 'goal_health_changed'
  | 'cycle_started'
  | 'milestone_completed'
  | 'budget_threshold_crossed';

export function projectAutomationTriggerKey(triggerEvent: string | undefined): ProjectAutomationAlertTriggerKey | 'other' {
  if (!triggerEvent || !(PROJECT_AUTOMATION_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent)) return 'other';
  return triggerEvent.replace(/\./g, '_') as ProjectAutomationAlertTriggerKey;
}

export type NotificationTarget =
  | { to: 'proposal'; id: string }
  | { to: 'inbox' }
  | { to: 'bank'; account?: string }
  | { to: 'connections' }
  | { to: 'bankNumbers' }
  | { to: 'portal'; sale?: true; legalEntityId?: string }
  | { to: 'ledger' }
  | { to: 'overview' }
  | { to: 'household'; legalEntityId?: string }
  | { to: 'myWork' }
  | { to: 'task'; id: string }
  | { to: 'conversation'; id: string }
  | { to: 'conversations' }
  | { to: 'tasks' }
  | { to: 'project'; id: string }
  | { to: 'projectComms'; projectId: string; channelId?: string | undefined; threadId?: string | undefined }
  | { to: 'projects' }
  | { to: 'meeting'; id: string }
  | { to: 'meetings' }
  | { to: 'ads' }
  | { to: 'channels' }
  | { to: 'email' }
  | { to: 'agents' }
  | { to: 'aiConnections' }
  | { to: 'aiFlows' }
  | { to: 'signEnvelope'; id: string }
  | { to: 'signEnvelopes' }
  | { to: 'hrApprovals' }
  | { to: 'hrCheckin' }
  | { to: 'hrTimesheet'; timesheetPeriodId?: string }
  | { to: 'hrShifts' }
  | { to: 'hrPayslips'; runId?: string }
  | { to: 'hrCertificates' }
  | { to: 'messenger'; channelId?: string | undefined; threadId?: string | undefined };

// What an item opens: the proposal waiting for approval, the Inbox (where a file that failed to read is listed), the
// bank account with lines to look at, Settings > Connections (a connection that needs a person), the tax-portal check, the ledger, where the period is locked, or My work, where
// the reminded to-do is, or the task that came to me (else the task list).
export function notificationTarget(item: {
  kind: string;
  subjectType?: string | null | undefined;
  subjectId: string | null;
  detail: Record<string, string>;
  legalEntityId?: string | undefined;
}): NotificationTarget | null {
  switch (item.kind) {
    case 'kernel.approval_waiting':
    case 'kernel.original_flagged':
      return item.subjectId ? { to: 'proposal', id: item.subjectId } : { to: 'inbox' };
    case 'kernel.file_unreadable':
      return { to: 'inbox' };
    case 'kernel.task_assigned':
    case 'kernel.task_comment_mention':
    case 'kernel.task_rerouted':
      return item.subjectId ? { to: 'task', id: item.subjectId } : { to: 'tasks' };
    // The thread that needs an answer (or an internal note @mention) opens in the Inbox, else the Inbox's New tab; so does the reply that asked to stop a follow-up email (#12178).
    case 'meetings.followup_stop':
    case 'kernel.conversation_new':
    case 'kernel.conversation_note_mention':
      return item.subjectId ? { to: 'conversation', id: item.subjectId } : { to: 'conversations' };
    case 'finance.bank_attention':
      return item.detail.bankAccount ? { to: 'bank', account: item.detail.bankAccount } : { to: 'bank' };
    case 'finance.portal_attention': {
      // A sales list's notification (#2141) opens the sales tab; carry the list's legal entity (#2157) so the link opens its books.
      const legalEntityId = item.legalEntityId || item.detail.legalEntityId || undefined;
      return {
        to: 'portal',
        ...(item.detail.direction === 'sale' ? { sale: true as const } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
      };
    }
    case 'finance.period_closing':
      return { to: 'ledger' };
    // A tax obligation coming due (#6768) opens the overview, where the tax calendar lists it with its "Done" mark.
    case 'finance.tax_deadline':
      return { to: 'overview' };
    // A reminder or an alert of a household business's tax calendar (#6784) opens the Household screen, where the calendar and the alerts are shown.
    case 'finance.household_tax':
      return { to: 'household', ...(item.legalEntityId ? { legalEntityId: item.legalEntityId } : {}) };
    // A bank feed or e-invoice provider connection that expired or keeps failing opens Settings > Connections, where its status is shown and it is connected again (#6549, #6557).
    // (Slice 1a sent it to the bank screen, which is the statement import and has no connection status: fixed with slice 1b.)
    case 'finance.connection_attention':
      return { to: 'connections' };
    // A receiving number that was recorded or whose bank was replaced (#6816) opens the card of the numbers (Settings > Connections), where the owner reads it and removes it if it is not theirs.
    case 'finance.bank_number_changed':
      return { to: 'bankNumbers' };
    case 'notes.todo_due':
      return { to: 'myWork' };
    case 'projects.weekly_status':
      return item.subjectId ? { to: 'project', id: item.subjectId } : { to: 'projects' };
    // A project automation notify_member alert (#7592) opens its task when fired on a task, else its project, else the projects list.
    case 'projects.automation_alert': {
      if (item.subjectType === 'kernel.task' && item.subjectId) return { to: 'task', id: item.subjectId };
      if (item.subjectType === 'projects.project' && item.subjectId) return { to: 'project', id: item.subjectId };
      const projectId = item.detail.projectId || null;
      if (item.subjectId && projectId && item.subjectId !== projectId) return { to: 'task', id: item.subjectId };
      if (projectId) return { to: 'project', id: projectId };
      return item.subjectId ? { to: 'project', id: item.subjectId } : { to: 'projects' };
    }
    // Async project comms mention or reply (Wave 15G, #7718) opens the project Comms tab directly on its channel/thread.
    case 'projects.comms_mention':
    case 'projects.comms_reply': {
      const projectId = item.detail.projectId || null;
      const channelId = item.detail.channelId || undefined;
      const threadId = item.detail.threadId || item.subjectId || undefined;
      if (projectId) {
        return {
          to: 'projectComms',
          projectId,
          ...(channelId ? { channelId } : {}),
          ...(threadId ? { threadId } : {}),
        };
      }
      return { to: 'projects' };
    }
    // Public subcontractor work-order submission (#11125) and overdue portal reminder queue (#11180) open the project.
    case 'projects.work_order_submitted':
    case 'projects.portal_reminder_pending': {
      const projectId = item.detail.projectId || item.subjectId || null;
      return projectId ? { to: 'project', id: projectId } : { to: 'projects' };
    }
    // The previous meeting, where its items are listed (a person who read it can open it; the notice was only sent to one who can).
    case 'meetings.series_open_items':
    // The meeting whose draft is ready: the recorder's own, opened where the draft is reviewed.
    case 'meetings.summary_ready':
    // The meeting whose minutes hold a tracked word (#4873): any member who reads it and turned the alert on.
    case 'meetings.tracker_alert':
      return item.subjectId ? { to: 'meeting', id: item.subjectId } : null;
    // The morning notice opens the meetings page, where the day's meetings and their briefs are (#3955).
    case 'meetings.morning':
      return { to: 'meetings' };
    // The weekly notice opens the meetings page too, where the "this week" card is (#4967).
    case 'meetings.weekly':
      return { to: 'meetings' };
    case 'kernel.channel_expired':
    case 'ads.autopilot_paused':
    case 'ads.autopilot_escalated':
      return { to: 'ads' };
    // The AI budget's notice (#2382) opens the page with this month's use and the budgets, where an owner raises one.
    case 'kernel.ai_budget':
      return { to: 'agents' };
    // A stuck Vy (#7660) opens the same page, where the org's coworkers and their state are.
    case 'kernel.coworker_provision_stuck':
      return { to: 'agents' };
    case 'kernel.quota_warning':
      if (item.detail.resource === 'esign_envelopes') return { to: 'signEnvelopes' };
      if (item.detail.resource === 'outbound_emails') return { to: 'email' };
      return { to: 'overview' };
    // Another org enabled the same Telegram bot, so receiving messages turned off here (#3150 item 2).
    case 'kernel.telegram_chat_displaced':
      return { to: 'channels' };
    // The Engage reads notice (#4069) opens the AI connections screen, where each connected app is listed and can be disconnected.
    case 'kernel.mcp_engage_reads':
      return { to: 'aiConnections' };
    // Automation flow notices, auto-pause alerts, and rate-limit alerts (#13408, #13542, #13610) open Ludy Flows so members or admins can review the rule and trace.
    case 'kernel.flow_notice':
      if (item.subjectType === 'kernel.proposal' && item.subjectId) {
        return { to: 'proposal', id: item.subjectId };
      }
      return { to: 'aiFlows' };
    case 'kernel.flow_paused':
    case 'kernel.flow_rate_limited':
      return { to: 'aiFlows' };
    case 'email.guard_paused':
    case 'email.api_guard_paused':
    case 'email.domain_failing':
    case 'mail.hosted_mailbox_password_rotated':
    case 'mail.hosted_domain_ownership_failing':
      return { to: 'email' };
    case 'crm.zns_cap_reached':
      return { to: 'channels' };
    case 'sign.approval_requested':
    case 'sign.approval_approved':
    case 'sign.approval_changes_requested':
    case 'sign.scheduled_send_failed':
      return item.subjectId ? { to: 'signEnvelope', id: item.subjectId } : { to: 'signEnvelopes' };
    case 'hr.approval_waiting':
      return { to: 'hrApprovals' };
    case 'hr.attendance_reminder':
      return { to: 'hrCheckin' };
    case 'hr.timesheet_published':
      return item.subjectId ? { to: 'hrTimesheet', timesheetPeriodId: item.subjectId } : { to: 'hrTimesheet' };
    case 'hr.shift_published':
      return { to: 'hrShifts' };
    case 'hr.payslip_published':
      return item.subjectId ? { to: 'hrPayslips', runId: item.subjectId } : { to: 'hrPayslips' };
    case 'hr.certificate_renewal_due':
      return { to: 'hrCertificates' };
    case 'messenger.mention': {
      const channelId = item.detail.channelId || undefined;
      const threadId = item.detail.parentMessageId || undefined;
      return {
        to: 'messenger',
        ...(channelId ? { channelId } : {}),
        ...(threadId ? { threadId } : {}),
      };
    }
    default:
      return null;
  }
}

// The kinds a run of which shows as one row (NT-2, #3592): each has a list screen that holds all of them (the Inbox for proposals and unreadable files, the task list, the Inbox's New tab),
// so one row with a count and a link says what seven rows said. Every other kind keeps a row per event: they name different things (a bank account, a period, a meeting).
export const GROUPABLE_KINDS = ['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.conversation_new'] as const;
export type GroupableKind = (typeof GROUPABLE_KINDS)[number];
const isGroupable = (kind: string): kind is GroupableKind => (GROUPABLE_KINDS as readonly string[]).includes(kind);

// The list read returns the newest 30 (the kernel's NOTIFICATION_LIST_LIMIT): a group that runs to the end of a full list may stand for more than it holds, so its count reads "30+".
export const NOTIFICATION_LIST_LIMIT = 30;

export type NotificationRow<T> = { type: 'one'; item: T } | { type: 'group'; kind: GroupableKind; items: T[] };

// The list as rows, in the order it came (newest first): two or more UNREAD notifications of a groupable kind that follow each other become one group row, so a different event between them
// keeps the order the person read them in. A read one stays a plain row: the server marks a proposal's notice read once it is decided, so a group of read ones would claim a need that is gone,
// and the count of a group is then the count of what still waits. A run of one stays a plain row.
export function groupNotifications<T extends { kind: string; read: boolean }>(items: readonly T[]): NotificationRow<T>[] {
  const rows: NotificationRow<T>[] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i]!;
    let end = i + 1;
    const groupable = isGroupable(first.kind) && !first.read;
    if (groupable) while (end < items.length && items[end]!.kind === first.kind && !items[end]!.read) end++;
    if (groupable && end - i >= 2) {
      rows.push({ type: 'group', kind: first.kind as GroupableKind, items: items.slice(i, end) });
    } else rows.push({ type: 'one', item: first });
    i = end;
  }
  return rows;
}

// How many things a group stands for: a file that failed to read in two versions, or a task given to me twice, is two notices of one thing, so the count is of subjects (a notice without
// one counts for itself).
export function groupSubjectCount(items: readonly { id: string; subjectId: string | null }[]): number {
  return new Set(items.map((n) => n.subjectId ?? n.id)).size;
}

// The ids of a group's unread items, in chunks the read command takes (100 at most).
export function unreadIdChunks(items: readonly { id: string; read: boolean }[], size = 100): string[][] {
  const ids = items.filter((n) => !n.read).map((n) => n.id);
  const chunks: string[][] = [];
  for (let at = 0; at < ids.length; at += size) chunks.push(ids.slice(at, at + size));
  return chunks;
}

// A VAT period key as people write it: '2026-09' is 09/2026, '2026-Q3' is Q3/2026 (the caller puts the word for quarter).
export function periodParts(period: string): { kind: 'month' | 'quarter'; label: string } | null {
  const month = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (month) return { kind: 'month', label: `${month[2]}/${month[1]}` };
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return { kind: 'quarter', label: `${quarter[2]}/${quarter[1]}` };
  return null;
}

export const NOTIFICATION_FILTERS = ['all', 'unread'] as const;
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number];

export const NOTIFICATION_APP_FILTERS = ['teamwork', 'finance', 'crm', 'marketing', 'hr', 'sign', 'ai', 'kernel'] as const;
export type NotificationAppFilter = (typeof NOTIFICATION_APP_FILTERS)[number];

const zNotificationsSearch = z.object({
  selected: z.string().trim().min(1).max(128).regex(/^(group:)?[a-zA-Z0-9_-]+$/).optional().catch(undefined),
  filter: z.enum(NOTIFICATION_FILTERS).optional().catch(undefined),
  app: z.enum(NOTIFICATION_APP_FILTERS).optional().catch(undefined),
  todayMail: z.literal('off').optional().catch(undefined),
});
export type NotificationsSearch = Defined<z.output<typeof zNotificationsSearch>>;

/** Validate /$slug/notifications URL search params, preserving legacy ?todayMail=off redirects. */
export function parseNotificationsSearch(search: Record<string, unknown>): NotificationsSearch {
  const selected = typeof search.selected === 'number' && Number.isSafeInteger(search.selected) ? String(search.selected) : search.selected;
  return readSearch(zNotificationsSearch, { ...search, selected });
}

const FINANCE_KERNEL_KINDS = new Set(['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.original_flagged']);
const TEAMWORK_KERNEL_KINDS = new Set(['kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted']);
const CRM_KERNEL_KINDS = new Set(['kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.channel_expired', 'kernel.telegram_chat_displaced']);
const MARKETING_KERNEL_KINDS = new Set(['email.guard_paused', 'email.api_guard_paused', 'email.domain_failing']);
const AI_KERNEL_KINDS = new Set([
  'kernel.ai_budget',
  'kernel.mcp_engage_reads',
  'kernel.coworker_provision_stuck',
  'kernel.flow_notice',
  'kernel.flow_paused',
  'kernel.flow_rate_limited',
]);

/** Map a notification kind to its primary Ludy App (or 'kernel' for org-wide core notices). */
export function notificationApp(kind: string): NotificationAppFilter {
  if (kind.startsWith('finance.') || FINANCE_KERNEL_KINDS.has(kind)) return 'finance';
  if (
    kind.startsWith('notes.') ||
    kind.startsWith('projects.') ||
    kind.startsWith('meetings.') ||
    kind.startsWith('messenger.') ||
    TEAMWORK_KERNEL_KINDS.has(kind)
  ) {
    return 'teamwork';
  }
  if (kind.startsWith('crm.') || CRM_KERNEL_KINDS.has(kind)) return 'crm';
  if (kind.startsWith('social.') || kind.startsWith('ads.') || kind.startsWith('email.') || MARKETING_KERNEL_KINDS.has(kind)) return 'marketing';
  if (kind.startsWith('hr.')) return 'hr';
  if (kind.startsWith('sign.')) return 'sign';
  if (AI_KERNEL_KINDS.has(kind)) return 'ai';
  return 'kernel';
}

const APP_FILTER_ORDER: readonly NotificationAppFilter[] = ['finance', 'teamwork', 'crm', 'marketing', 'hr', 'sign', 'ai', 'kernel'];

/** Distinct notification apps present in the feed (plus any currently active URL filter), in canonical order. */
export function notificationAppsIn(items: readonly { kind: string }[], activeApp?: NotificationAppFilter): NotificationAppFilter[] {
  const present = new Set(items.map((item) => notificationApp(item.kind)));
  if (activeApp) present.add(activeApp);
  return APP_FILTER_ORDER.filter((app) => present.has(app));
}

export interface NotificationKindAppGroup {
  app: NotificationAppFilter;
  kinds: KnownNotificationKind[];
}

/** Group muteable notification kinds by their canonical app bucket for inline popover preferences. */
export function groupNotificationKindsByApp(kinds: readonly KnownNotificationKind[]): NotificationKindAppGroup[] {
  const buckets = new Map<NotificationAppFilter, KnownNotificationKind[]>();
  for (const kind of kinds) {
    const app = notificationApp(kind);
    const list = buckets.get(app);
    if (list) list.push(kind);
    else buckets.set(app, [kind]);
  }
  const groups: NotificationKindAppGroup[] = [];
  for (const app of APP_FILTER_ORDER) {
    const groupKinds = buckets.get(app);
    if (groupKinds && groupKinds.length > 0) groups.push({ app, kinds: groupKinds });
  }
  return groups;
}

/** Compute the updated muted list by applying per-kind desired mute booleans without clobbering unrelated kinds. */
export function applyMutedChanges(current: readonly string[], changes: ReadonlyMap<string, boolean>): string[] {
  const next = new Set(current);
  for (const [kind, isMuted] of changes) {
    if (isMuted) next.add(kind);
    else next.delete(kind);
  }
  return [...next].sort();
}

/** Filter notification items by read status and optional app filter while preserving newest-first order. */
export function filterNotifications<T extends { kind: string; read: boolean }>(
  items: readonly T[],
  options: { filter?: NotificationFilter | undefined; app?: NotificationAppFilter | undefined },
): T[] {
  return items.filter((item) => {
    if (options.filter === 'unread' && item.read) return false;
    if (options.app && notificationApp(item.kind) !== options.app) return false;
    return true;
  });
}

/** Stable selection identifier for a rendered notification feed row (single item id or `group:<firstId>`). */
export function notificationRowId<T extends { id: string }>(row: NotificationRow<T>): string {
  return row.type === 'group' ? `group:${row.items[0]!.id}` : row.item.id;
}

/**
 * Resolve which notification row or single item should show in the detail pane.
 * Falls back to `allItems` for single-item selections so marking an item read under `filter=unread` keeps
 * the open detail view intact; auto-selects the first row on desktop when nothing is explicitly selected.
 */
export function resolveNotificationSelection<T extends { id: string; kind: string; read: boolean }>(
  rows: readonly NotificationRow<T>[],
  allItems: readonly T[],
  selected: string | undefined,
  autoSelectFirst: boolean,
): NotificationRow<T> | null {
  if (selected) {
    const exact = rows.find((row) => notificationRowId(row) === selected);
    if (exact) return exact;
    const isGroupKey = selected.startsWith('group:');
    const itemId = isGroupKey ? selected.slice('group:'.length) : selected;
    const itemRow = rows.find((row) => row.type === 'one' && row.item.id === itemId);
    if (itemRow) return itemRow;
    if (!isGroupKey) {
      const fromAll = allItems.find((item) => item.id === itemId);
      if (fromAll) return { type: 'one', item: fromAll };
    }
  }
  return autoSelectFirst ? (rows[0] ?? null) : null;
}

export function stepNotificationRowIndex(currentIndex: number, total: number, delta: 1 | -1): number | null {
  return steppedIndex(currentIndex, total, delta);
}

export interface NotificationKeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
}

/** Decide feed step direction for J/K (anywhere unblocked) and ArrowDown/ArrowUp (inside feed or plain page focus). */
export function notificationFeedStepFromKey(
  event: NotificationKeyLike,
  context: { blocked: boolean; insideFeed: boolean; plainPageFocus: boolean },
): 1 | -1 | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.defaultPrevented || event.isComposing) {
    return null;
  }
  if (context.blocked) return null;
  const lower = event.key.toLowerCase();
  if (lower === 'j') return 1;
  if (lower === 'k') return -1;
  if (event.key === 'ArrowDown' && (context.insideFeed || context.plainPageFocus)) return 1;
  if (event.key === 'ArrowUp' && (context.insideFeed || context.plainPageFocus)) return -1;
  return null;
}

const relativeFormats = new Map<Locale, Intl.RelativeTimeFormat>();

function relativeFormat(locale: Locale): Intl.RelativeTimeFormat {
  let rtf = relativeFormats.get(locale);
  if (!rtf) {
    rtf = new Intl.RelativeTimeFormat(FORMAT_LOCALE[locale], { numeric: 'auto' });
    relativeFormats.set(locale, rtf);
  }
  return rtf;
}

/** Format a notification timestamp as locale-aware relative time (with absolute time placed in tooltip/detail). */
export function formatRelativeNotificationTime(iso: string, locale: Locale, nowMs: number = Date.now()): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const diffSec = Math.round((ms - nowMs) / 1000);
  const absSec = Math.abs(diffSec);
  const rtf = relativeFormat(locale);
  if (absSec < 60) return rtf.format(diffSec, 'second');
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute');
  const diffHours = Math.round(diffSec / 3600);
  if (Math.abs(diffHours) < 24) return rtf.format(diffHours, 'hour');
  const diffDays = Math.round(diffSec / 86_400);
  if (Math.abs(diffDays) < 30) return rtf.format(diffDays, 'day');
  const diffMonths = Math.round(diffSec / (86_400 * 30));
  if (Math.abs(diffMonths) < 12) return rtf.format(diffMonths, 'month');
  return rtf.format(Math.round(diffSec / (86_400 * 365)), 'year');
}

/** Return focus to the triggering feed row (or the first remaining feed row) after closing the mobile detail Sheet. */
export function restoreNotificationRowFocus(
  root: { querySelector: (selector: string) => { focus: () => void; isConnected?: boolean; tabIndex?: number } | null } | null | undefined,
  rowId: string | null,
  blocked: boolean,
): boolean {
  if (!root || blocked) return false;
  const safeId = rowId ? (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(rowId) : rowId.replace(/["\\]/g, '\\$&')) : null;
  const exact = safeId ? root.querySelector(`[data-notification-row="${safeId}"]`) : null;
  const target = exact && exact.isConnected !== false ? exact : root.querySelector('[data-notification-row]');
  if (!target || target.isConnected === false || (target.tabIndex !== undefined && target.tabIndex < 0)) return false;
  target.focus();
  return true;
}

/**
 * Return focus to the active filter radio (`[role="radio"][aria-checked="true"]`) or the empty-state Show All button
 * when no notification feed rows remain after closing the mobile detail Sheet.
 */
export function restoreNotificationFallbackFocus(
  filterRoot: { querySelector: (selector: string) => { focus: () => void; isConnected?: boolean; tabIndex?: number } | null } | null | undefined,
  emptyAction?: { focus: () => void; isConnected?: boolean; tabIndex?: number } | null | undefined,
  blocked = false,
): boolean {
  if (blocked) return false;
  const candidates = [
    filterRoot?.querySelector('[role="radio"][aria-checked="true"]') ?? null,
    emptyAction ?? null,
    filterRoot?.querySelector('button, [role="radio"]') ?? null,
  ];
  for (const target of candidates) {
    if (!target || target.isConnected === false || (target.tabIndex !== undefined && target.tabIndex < 0)) continue;
    target.focus();
    return true;
  }
  return false;
}
