// The kernel's and finance's in-app notifications in the app (#671): the kinds the settings list, what an item opens
// and how a VAT period reads.
import { PROJECT_AUTOMATION_TRIGGER_EVENTS } from '@ludy/kernel-contract';
import { describe, expect, it } from 'vitest';
import {
  CONNECTION_ATTENTION_REASONS,
  EINVOICE_CONNECTION_REASONS,
  EMAIL_DOMAIN_FAILING_REASONS,
  GROUPABLE_KINDS,
  bankNumberChange,
  connectionAttentionReason,
  einvoiceConnectionReason,
  emailDomainFailingReason,
  signScheduledSendFailedReason,
  filterNotifications,
  formatRelativeNotificationTime,
  groupNotifications,
  groupSubjectCount,
  isEInvoiceConnectionNotice,
  MISA_CONNECTION_PRODUCTS,
  MISA_CONNECTION_REASONS,
  misaConnectionProduct,
  misaConnectionReason,
  isKnownKind,
  kindKey,
  memberNameOf,
  notificationApp,
  notificationAppsIn,
  notificationFeedStepFromKey,
  notificationKinds,
  notificationRowId,
  notificationTarget,
  parseNotificationsSearch,
  periodParts,
  projectAutomationTriggerKey,
  resolveNotificationSelection,
  restoreNotificationFallbackFocus,
  restoreNotificationRowFocus,
  stepNotificationRowIndex,
  unreadIdChunks,
} from '../src/lib/notifications.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';

describe('notificationKinds', () => {
  it("lists the kernel's kinds, and finance's where finance runs", () => {
    expect(notificationKinds(['finance'])).toEqual(['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted', 'kernel.original_flagged', 'kernel.ai_budget', 'kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.flow_notice', 'finance.bank_attention', 'finance.portal_attention', 'finance.period_closing', 'finance.tax_deadline', 'finance.household_tax', 'finance.connection_attention']);
    expect(notificationKinds(['social'])).toEqual(['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted', 'kernel.original_flagged', 'kernel.ai_budget', 'kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.flow_notice']);
    expect(notificationKinds(['notes'])).toEqual(['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted', 'kernel.original_flagged', 'kernel.ai_budget', 'kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.flow_notice', 'notes.todo_due']);
    expect(notificationKinds(['projects'])).toEqual([
      'kernel.approval_waiting',
      'kernel.file_unreadable',
      'kernel.task_assigned',
      'kernel.task_comment_mention',
      'kernel.task_rerouted',
      'kernel.original_flagged',
      'kernel.ai_budget',
      'kernel.conversation_new',
      'kernel.conversation_note_mention',
      'kernel.flow_notice',
      'projects.weekly_status',
      'projects.automation_alert',
      'projects.comms_mention',
      'projects.comms_reply',
      'projects.work_order_submitted',
      'projects.portal_reminder_pending',
    ]);
    // The series nudge is a kind of the Meetings module (#3542).
    expect(notificationKinds(['meetings']).slice(-4)).toEqual(['meetings.summary_ready', 'meetings.morning', 'meetings.weekly', 'meetings.tracker_alert']);
    expect(notificationKinds(['finance'])).not.toContain('meetings.series_open_items');
    // An ad account's paused connection is a kind of the Ads module (#2219).
    expect(notificationKinds(['ads'])).toEqual(['kernel.approval_waiting', 'kernel.file_unreadable', 'kernel.task_assigned', 'kernel.task_comment_mention', 'kernel.task_rerouted', 'kernel.original_flagged', 'kernel.ai_budget', 'kernel.conversation_new', 'kernel.conversation_note_mention', 'kernel.flow_notice', 'kernel.channel_expired']);
    // Pre-send internal approval notices belong to the Sign module (#6347).
    expect(notificationKinds(['sign']).slice(-4)).toEqual([
      'sign.approval_requested',
      'sign.approval_approved',
      'sign.approval_changes_requested',
      'sign.scheduled_send_failed',
    ]);
    // Stage 37 S37-1 (#9727) + Stage 47 S47-1 (#13210): 6 content-free HR notification kinds belong to the HR module.
    expect(notificationKinds(['hr']).slice(-6)).toEqual([
      'hr.approval_waiting',
      'hr.attendance_reminder',
      'hr.timesheet_published',
      'hr.shift_published',
      'hr.payslip_published',
      'hr.certificate_renewal_due',
    ]);
    // Unified @mention backend for Ludy Messenger (#13387): content-free teammate @mention notice.
    expect(notificationKinds(['messenger']).slice(-1)).toEqual(['messenger.mention']);
    expect(isKnownKind('messenger.mention')).toBe(true);
    expect(notificationApp('messenger.mention')).toBe('teamwork');
    expect(kindKey('messenger.mention')).toBe('messenger_mention');
    expect(vi.notifications.kinds.messenger_mention).toBeTruthy();
    expect(en.notifications.kinds.messenger_mention).toBeTruthy();
    expect(vi.notifications.detail.titles.messenger_mention).toBeTruthy();
    expect(en.notifications.detail.titles.messenger_mention).toBeTruthy();
    expect(vi.notifications.detail.actions.messenger).toBeTruthy();
    expect(en.notifications.detail.actions.messenger).toBeTruthy();
    expect(vi.notifications.text.messenger_mention).toBeTruthy();
    expect(en.notifications.text.messenger_mention).toBeTruthy();
  });

  it('has a label for every kind in both languages', () => {
    for (const kind of notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings', 'sign', 'hr', 'messenger'])) {
      expect(vi.notifications.kinds[kindKey(kind)], kind).toBeTruthy();
      expect(en.notifications.kinds[kindKey(kind)], kind).toBeTruthy();
    }
    for (const [hrKind, key] of [
      ['hr.approval_waiting', 'hr_approval_waiting'],
      ['hr.attendance_reminder', 'hr_attendance_reminder'],
      ['hr.timesheet_published', 'hr_timesheet_published'],
      ['hr.shift_published', 'hr_shift_published'],
      ['hr.payslip_published', 'hr_payslip_published'],
      ['hr.certificate_renewal_due', 'hr_certificate_renewal_due'],
    ] as const) {
      expect(isKnownKind(hrKind)).toBe(true);
      expect(notificationApp(hrKind)).toBe('hr');
      expect(kindKey(hrKind)).toBe(key);
      expect(vi.notifications.detail.titles[key]).toBeTruthy();
      expect(en.notifications.detail.titles[key]).toBeTruthy();
      expect(vi.notifications.text[key]).toBeTruthy();
      expect(en.notifications.text[key]).toBeTruthy();
    }
    for (const action of ['hrApprovals', 'hrCheckin', 'hrTimesheet', 'hrShifts', 'hrPayslips', 'hrCertificates'] as const) {
      expect(vi.notifications.detail.actions[action]).toBeTruthy();
      expect(en.notifications.detail.actions[action]).toBeTruthy();
    }
    expect(isKnownKind('sign.approval_requested')).toBe(true);
    expect(isKnownKind('sign.approval_approved')).toBe(true);
    expect(isKnownKind('sign.approval_changes_requested')).toBe(true);
    expect(isKnownKind('sign.scheduled_send_failed')).toBe(true);
    expect(isKnownKind('finance.period_closing')).toBe(true);
    // A tax obligation coming due (#6768) is a kind of Finance too, and can be turned off like the other finance notices.
    expect(isKnownKind('finance.tax_deadline')).toBe(true);
    expect(isKnownKind('finance.household_tax')).toBe(true);
    // A bank feed connection that expired (#6549) is a kind of Finance: it can be turned off like the other finance notices.
    expect(isKnownKind('finance.connection_attention')).toBe(true);
    expect(isKnownKind('social.comment')).toBe(false);
    // The Engage reads notice (#4069) and displaced Telegram bot notice (#3150) are shown and cannot be muted.
    expect(isKnownKind('kernel.mcp_engage_reads')).toBe(true);
    expect(isKnownKind('kernel.telegram_chat_displaced')).toBe(true);
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('kernel.mcp_engage_reads');
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('kernel.telegram_chat_displaced');
    // A Vy that could not be made or ended by the AI gateway (#7660) is shown and cannot be muted, in both languages, and opens the page of the org's coworkers.
    expect(isKnownKind('kernel.coworker_provision_stuck')).toBe(true);
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('kernel.coworker_provision_stuck');
    expect(notificationApp('kernel.coworker_provision_stuck')).toBe('ai');
    expect(notificationTarget({ kind: 'kernel.coworker_provision_stuck', subjectId: null, detail: { action: 'remove' } })).toEqual({ to: 'agents' });
    for (const messages of [en, vi]) {
      expect(messages.notifications.detail.titles.kernel_coworker_provision_stuck).toContain('{name}');
      expect(messages.notifications.text.coworker_provision_stuck_provision).toContain('{name}');
      expect(messages.notifications.text.coworker_provision_stuck_remove).toContain('{name}');
    }
    // A receiving account number recorded or changed (#6816) is a security notice to the owners: shown, named in both languages, and never muted.
    expect(isKnownKind('finance.bank_number_changed')).toBe(true);
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('finance.bank_number_changed');
    expect(vi.notifications.kinds.finance_bank_number_changed).toBeTruthy();
    expect(en.notifications.kinds.finance_bank_number_changed).toBeTruthy();
    expect(vi.notifications.detail.titles.finance_bank_number_changed).toBeTruthy();
    // The button of the detail pane is named after the target the notice opens.
    expect(vi.notifications.detail.actions.bankNumbers).toBeTruthy();
    expect(en.notifications.detail.actions.bankNumbers).toBeTruthy();
    expect(en.notifications.detail.titles.finance_bank_number_changed).toBeTruthy();

    // Uy Autopilot pause and escalation notices (#13256): required (cannot be muted), routed to marketing / ads, named in both languages.
    for (const kind of ['ads.autopilot_paused', 'ads.autopilot_escalated'] as const) {
      expect(isKnownKind(kind)).toBe(true);
      expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain(kind);
      expect(notificationApp(kind)).toBe('marketing');
      expect(notificationTarget({ kind, subjectId: '00000000-0000-4000-8000-000000000001', detail: {} })).toEqual({ to: 'ads' });
    }
    for (const messages of [en, vi]) {
      expect(messages.notifications.detail.titles.ads_autopilot_paused).toBeTruthy();
      expect(messages.notifications.detail.titles.ads_autopilot_escalated).toBeTruthy();
      expect(messages.notifications.detail.actions.ads).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_paused_cap).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_paused_zero_result).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_paused_cpa).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_paused_other).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_escalated_cap).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_escalated_fatigue).toBeTruthy();
      expect(messages.notifications.text.ads_autopilot_escalated_other).toBeTruthy();
    }

    // Ludy Flows notifications (#13408, #13542, #13610): kernel.flow_notice is toggleable; kernel.flow_paused and kernel.flow_rate_limited are required (never muted); all open /$slug/ai-flows under the AI app filter.
    expect(isKnownKind('kernel.flow_notice')).toBe(true);
    expect(isKnownKind('kernel.flow_paused')).toBe(true);
    expect(isKnownKind('kernel.flow_rate_limited')).toBe(true);
    expect(notificationKinds(['finance'])).toContain('kernel.flow_notice');
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('kernel.flow_paused');
    expect(notificationKinds(['finance', 'notes', 'ads', 'projects', 'meetings'])).not.toContain('kernel.flow_rate_limited');
    expect(notificationApp('kernel.flow_notice')).toBe('ai');
    expect(notificationApp('kernel.flow_paused')).toBe('ai');
    expect(notificationApp('kernel.flow_rate_limited')).toBe('ai');
    expect(notificationTarget({ kind: 'kernel.flow_notice', subjectId: '00000000-0000-4000-8000-000000000001', detail: {} })).toEqual({ to: 'aiFlows' });
    expect(notificationTarget({ kind: 'kernel.flow_notice', subjectType: 'kernel.proposal', subjectId: '00000000-0000-4000-8000-000000000001', detail: { trigger: 'kernel.proposal.original_flagged', differs: 'true', signature: 'unverified' } })).toEqual({ to: 'proposal', id: '00000000-0000-4000-8000-000000000001' });
    expect(notificationTarget({ kind: 'kernel.flow_paused', subjectId: '00000000-0000-4000-8000-000000000001', detail: { reason: 'consecutive_failures' } })).toEqual({ to: 'aiFlows' });
    expect(notificationTarget({ kind: 'kernel.flow_rate_limited', subjectId: '00000000-0000-4000-8000-000000000001', detail: { cap: 'org_active' } })).toEqual({ to: 'aiFlows' });
    for (const messages of [en, vi]) {
      expect(messages.notifications.kinds.kernel_flow_notice).toBeTruthy();
      expect(messages.notifications.detail.titles.kernel_flow_notice).toBeTruthy();
      expect(messages.notifications.detail.titles.kernel_flow_paused).toBeTruthy();
      expect(messages.notifications.detail.titles.kernel_flow_rate_limited).toBeTruthy();
      expect(messages.notifications.detail.actions.aiFlows).toBeTruthy();
      expect(messages.notifications.text.flow_notice).toBeTruthy();
      expect(messages.notifications.text.flow_paused_permission_lost).toBeTruthy();
      expect(messages.notifications.text.flow_paused_consecutive_failures).toBeTruthy();
      expect(messages.notifications.text.flow_paused_other).toBeTruthy();
      expect(messages.notifications.text.flow_rate_limited_concurrency).toBeTruthy();
      expect(messages.notifications.text.flow_rate_limited_flow_quota).toBeTruthy();
      expect(messages.notifications.text.flow_rate_limited_org_quota).toBeTruthy();
      expect(messages.notifications.text.flow_rate_limited_other).toBeTruthy();
    }
  });
});

describe('notificationTarget', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  it('opens the AI connections screen from the Engage reads notice (#4069)', () => {
    expect(notificationTarget({ kind: 'kernel.mcp_engage_reads', subjectId: null, detail: { grants: 'company' } })).toEqual({ to: 'aiConnections' });
  });
  it('opens what the notification is about', () => {
    expect(notificationTarget({ kind: 'kernel.approval_waiting', subjectId: id, detail: {} })).toEqual({ to: 'proposal', id });
    expect(notificationTarget({ kind: 'kernel.file_unreadable', subjectId: id, detail: {} })).toEqual({ to: 'inbox' });
    expect(notificationTarget({ kind: 'kernel.task_assigned', subjectId: id, detail: { title: 'Việc' } })).toEqual({ to: 'task', id });
    expect(notificationTarget({ kind: 'kernel.task_assigned', subjectId: null, detail: {} })).toEqual({ to: 'tasks' });
    expect(notificationTarget({ kind: 'kernel.task_rerouted', subjectId: id, detail: { title: 'Việc' } })).toEqual({ to: 'task', id });
    expect(notificationTarget({ kind: 'kernel.task_rerouted', subjectId: null, detail: {} })).toEqual({ to: 'tasks' });
    // An original e-invoice that differs from its posting or is not verified opens the posted proposal (#2335).
    // The series nudge opens the previous meeting, and nothing without one (#3542).
    expect(notificationTarget({ kind: 'meetings.series_open_items', subjectId: id, detail: { count: '2' } })).toEqual({ to: 'meeting', id });
    expect(notificationTarget({ kind: 'meetings.series_open_items', subjectId: null, detail: {} })).toBeNull();
    // A reply that asked to stop a follow-up email opens the Inbox thread of the reply (#12178), else the Inbox.
    expect(notificationTarget({ kind: 'meetings.followup_stop', subjectId: id, detail: { outcome: 'applied' } })).toEqual({ to: 'conversation', id });
    expect(notificationTarget({ kind: 'meetings.followup_stop', subjectId: null, detail: { outcome: 'unverified' } })).toEqual({ to: 'conversations' });
    // The "minutes draft ready" notice opens its meeting, and nothing without one (#3730).
    expect(notificationTarget({ kind: 'meetings.summary_ready', subjectId: id, detail: {} })).toEqual({ to: 'meeting', id });
    expect(notificationTarget({ kind: 'meetings.summary_ready', subjectId: null, detail: {} })).toBeNull();
    expect(notificationTarget({ kind: 'kernel.original_flagged', subjectId: id, detail: { differs: 'true', signature: 'none' } })).toEqual({ to: 'proposal', id });
    expect(notificationTarget({ kind: 'finance.bank_attention', subjectId: id, detail: { bankAccount: '1121' } })).toEqual({ to: 'bank', account: '1121' });
    expect(notificationTarget({ kind: 'finance.portal_attention', subjectId: id, detail: {} })).toEqual({ to: 'portal' });
    expect(notificationTarget({ kind: 'finance.portal_attention', subjectId: id, detail: { direction: 'sale' } })).toEqual({ to: 'portal', sale: true });
    const entityB = '00000000-0000-4000-8000-0000000000e2';
    expect(notificationTarget({ kind: 'finance.portal_attention', subjectId: id, detail: { period: '2026-09' }, legalEntityId: entityB })).toEqual({ to: 'portal', legalEntityId: entityB });
    expect(notificationTarget({ kind: 'finance.portal_attention', subjectId: id, detail: { direction: 'sale', period: '2026-09' }, legalEntityId: entityB })).toEqual({ to: 'portal', sale: true, legalEntityId: entityB });
    expect(notificationTarget({ kind: 'finance.portal_attention', subjectId: id, detail: { legalEntityId: entityB } })).toEqual({ to: 'portal', legalEntityId: entityB });
    expect(notificationTarget({ kind: 'finance.period_closing', subjectId: null, detail: {} })).toEqual({ to: 'ledger' });
    // A receiving number recorded or changed (#6816) opens the card of the numbers (Settings > Connections), where the owner reads it and removes it if it is not theirs.
    expect(notificationTarget({ kind: 'finance.bank_number_changed', subjectId: null, detail: { bankAccount: '1121', last4: '1234', change: 'new' } })).toEqual({ to: 'bankNumbers' });
    // A tax deadline opens the overview, where the tax calendar lists it with its Done mark (#6768).
    expect(notificationTarget({ kind: 'finance.tax_deadline', subjectId: null, detail: { obligation: 'cit_finalization', period: '2026' } })).toEqual({ to: 'overview' });
    // A household tax calendar notice (#6784) opens the Household screen on the household it is about, else on the first.
    expect(notificationTarget({ kind: 'finance.household_tax', subjectId: null, detail: { topic: 'due' }, legalEntityId: id })).toEqual({ to: 'household', legalEntityId: id });
    expect(notificationTarget({ kind: 'finance.household_tax', subjectId: null, detail: { topic: 'alert' } })).toEqual({ to: 'household' });
    // The notice of a bank feed connection that needs a person opens Settings > Connections, where it is connected again (#6549; slice 1a wrongly opened the bank screen).
    expect(notificationTarget({ kind: 'finance.connection_attention', subjectId: id, detail: { provider: 'bank_sepay', reason: 'expired' } })).toEqual({ to: 'connections' });
    // An e-invoice provider connection that expired opens the same page (#6557), for each of its closed reasons.
    expect(notificationTarget({ kind: 'finance.connection_attention', subjectId: id, detail: { provider: 'einvoice_misa', reason: 'credentials_refused' } })).toEqual({ to: 'connections' });
    expect(notificationTarget({ kind: 'finance.connection_attention', subjectId: id, detail: { provider: 'einvoice_misa', reason: 'owner_left' } })).toEqual({ to: 'connections' });
    expect(notificationTarget({ kind: 'notes.todo_due', subjectId: id, detail: {} })).toEqual({ to: 'myWork' });
    expect(notificationTarget({ kind: 'projects.weekly_status', subjectId: id, detail: {} })).toEqual({ to: 'project', id });
    expect(notificationTarget({ kind: 'projects.weekly_status', subjectId: null, detail: {} })).toEqual({ to: 'projects' });
    const projectId = '00000000-0000-4000-8000-000000000099';
    expect(notificationTarget({ kind: 'projects.automation_alert', subjectType: 'kernel.task', subjectId: id, detail: { projectId, ruleId: 'r1', triggerEvent: 'task.overdue' } })).toEqual({ to: 'task', id });
    expect(notificationTarget({ kind: 'projects.automation_alert', subjectType: 'projects.project', subjectId: projectId, detail: { projectId, ruleId: 'r1', triggerEvent: 'meeting.action_item_overdue' } })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.automation_alert', subjectId: id, detail: { projectId } })).toEqual({ to: 'task', id });
    expect(notificationTarget({ kind: 'projects.automation_alert', subjectId: null, detail: { projectId } })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.automation_alert', subjectId: null, detail: {} })).toEqual({ to: 'projects' });
    const channelId = '00000000-0000-4000-8000-000000000088';
    const threadId = '00000000-0000-4000-8000-000000000077';
    expect(notificationTarget({ kind: 'projects.comms_mention', subjectId: threadId, detail: { projectId, channelId, threadId } })).toEqual({ to: 'projectComms', projectId, channelId, threadId });
    expect(notificationTarget({ kind: 'projects.comms_reply', subjectId: threadId, detail: { projectId } })).toEqual({ to: 'projectComms', projectId, threadId });
    expect(notificationTarget({ kind: 'projects.comms_mention', subjectId: null, detail: {} })).toEqual({ to: 'projects' });
    expect(isKnownKind('projects.work_order_submitted')).toBe(true);
    expect(notificationApp('projects.work_order_submitted')).toBe('teamwork');
    expect(vi.notifications.detail.titles.projects_work_order_submitted).toBeTruthy();
    expect(en.notifications.detail.titles.projects_work_order_submitted).toBeTruthy();
    expect(vi.notifications.text.projects_work_order_submitted).toBeTruthy();
    expect(en.notifications.text.projects_work_order_submitted).toBeTruthy();
    expect(notificationTarget({ kind: 'projects.work_order_submitted', subjectId: projectId, detail: { projectId, workOrderId: id, roundNumber: '1' } })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.work_order_submitted', subjectId: projectId, detail: {} })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.work_order_submitted', subjectId: null, detail: {} })).toEqual({ to: 'projects' });
    expect(isKnownKind('projects.portal_reminder_pending')).toBe(true);
    expect(notificationApp('projects.portal_reminder_pending')).toBe('teamwork');
    expect(vi.notifications.detail.titles.projects_portal_reminder_pending).toBeTruthy();
    expect(en.notifications.detail.titles.projects_portal_reminder_pending).toBeTruthy();
    expect(vi.notifications.text.projects_portal_reminder_pending).toBeTruthy();
    expect(en.notifications.text.projects_portal_reminder_pending).toBeTruthy();
    expect(notificationTarget({ kind: 'projects.portal_reminder_pending', subjectId: projectId, detail: { projectId, pendingCount: '2' } })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.portal_reminder_pending', subjectId: projectId, detail: {} })).toEqual({ to: 'project', id: projectId });
    expect(notificationTarget({ kind: 'projects.portal_reminder_pending', subjectId: null, detail: {} })).toEqual({ to: 'projects' });
    expect(notificationTarget({ kind: 'kernel.channel_expired', subjectId: id, detail: { provider: 'meta_ads' } })).toEqual({ to: 'ads' });
    expect(notificationTarget({ kind: 'kernel.telegram_chat_displaced', subjectId: id, detail: {} })).toEqual({ to: 'channels' });
    expect(notificationTarget({ kind: 'sign.approval_requested', subjectId: id, detail: { round: '1' } })).toEqual({ to: 'signEnvelope', id });
    expect(notificationTarget({ kind: 'messenger.mention', subjectId: id, detail: { channelId, parentMessageId: threadId } })).toEqual({
      to: 'messenger',
      channelId,
      threadId,
    });
    expect(notificationTarget({ kind: 'messenger.mention', subjectId: id, detail: { channelId } })).toEqual({
      to: 'messenger',
      channelId,
    });
    expect(notificationTarget({ kind: 'messenger.mention', subjectId: null, detail: {} })).toEqual({ to: 'messenger' });
    expect(notificationTarget({ kind: 'sign.approval_approved', subjectId: id, detail: { round: '2' } })).toEqual({ to: 'signEnvelope', id });
    expect(notificationTarget({ kind: 'sign.approval_changes_requested', subjectId: null, detail: { round: '1' } })).toEqual({ to: 'signEnvelopes' });
    expect(notificationTarget({ kind: 'sign.scheduled_send_failed', subjectId: 'env-1', detail: { code: 'SIGN_SCHEDULE_MISSED' } })).toEqual({
      to: 'signEnvelope',
      id: 'env-1',
    });
    expect(notificationTarget({ kind: 'hr.approval_waiting', subjectId: id, detail: {} })).toEqual({ to: 'hrApprovals' });
    expect(notificationTarget({ kind: 'hr.attendance_reminder', subjectId: null, detail: {} })).toEqual({ to: 'hrCheckin' });
    expect(notificationTarget({ kind: 'hr.timesheet_published', subjectId: id, detail: {} })).toEqual({
      to: 'hrTimesheet',
      timesheetPeriodId: id,
    });
    expect(notificationTarget({ kind: 'hr.timesheet_published', subjectId: null, detail: {} })).toEqual({ to: 'hrTimesheet' });
    expect(notificationTarget({ kind: 'hr.shift_published', subjectId: null, detail: {} })).toEqual({ to: 'hrShifts' });
    expect(notificationTarget({ kind: 'hr.payslip_published', subjectId: id, detail: {} })).toEqual({
      to: 'hrPayslips',
      runId: id,
    });
    expect(notificationTarget({ kind: 'hr.payslip_published', subjectId: null, detail: {} })).toEqual({ to: 'hrPayslips' });
    expect(notificationTarget({ kind: 'later.kind', subjectId: null, detail: {} })).toBeNull();
  });
});

describe('the receiving account number notice (#6816)', () => {
  it('reads the last four digits, the chart account, the change and who did it, and nothing else', () => {
    expect(bankNumberChange({ bankAccount: '1121', last4: '1234', change: 'new', by: 'u1' })).toEqual({ last4: '1234', account: '1121', change: 'new', by: 'u1' });
    expect(bankNumberChange({ bankAccount: '1121.VCB', last4: '0042', change: 'bank' })).toEqual({ last4: '0042', account: '1121.VCB', change: 'bank', by: null });
    // Anything but four digits reads as no digits, an unknown change as a new number, an empty id as nobody.
    for (const last4 of ['', '123', '12345', 'abcd', '0123456789', '12 4']) expect(bankNumberChange({ bankAccount: '1121', last4 }).last4, last4).toBe('');
    expect(bankNumberChange({ bankAccount: '1121', change: 'whatever', by: '' })).toMatchObject({ change: 'new', by: null });
    expect(bankNumberChange({})).toEqual({ last4: '', account: '', change: 'new', by: null });
  });

  it('names a member by display name, else by email, and says nothing for an unknown or missing id', () => {
    const members = [
      { userId: 'u1', displayName: ' Nguyễn Văn An ', email: 'an@example.test' },
      { userId: 'u2', displayName: null, email: 'binh@example.test' },
      { userId: 'u3', displayName: '  ', email: '' },
    ];
    expect(memberNameOf(members, 'u1')).toBe('Nguyễn Văn An');
    expect(memberNameOf(members, 'u2')).toBe('binh@example.test');
    expect(memberNameOf(members, 'u3')).toBeNull();
    expect(memberNameOf(members, 'gone')).toBeNull();
    expect(memberNameOf(members, null)).toBeNull();
  });
});

describe('periodParts', () => {
  it('reads months and quarters', () => {
    expect(periodParts('2026-09')).toEqual({ kind: 'month', label: '09/2026' });
    expect(periodParts('2026-Q3')).toEqual({ kind: 'quarter', label: '3/2026' });
    expect(periodParts('2026-13')).toBeNull();
  });
});

// A run of the same kind is one row (NT-2, #3592); the rest keep a row per event.
describe('groupNotifications', () => {
  const n = (id: string, kind: string, read = false) => ({ id, kind, read });
  it('groups a run of two or more unread of a groupable kind, in the order of the list', () => {
    const rows = groupNotifications([n('1', 'kernel.approval_waiting'), n('2', 'kernel.approval_waiting'), n('3', 'kernel.approval_waiting'), n('4', 'finance.bank_attention'), n('5', 'kernel.file_unreadable')]);
    expect(rows.map((r) => r.type)).toEqual(['group', 'one', 'one']);
    const [first] = rows;
    expect(first?.type === 'group' && { kind: first.kind, ids: first.items.map((i) => i.id) }).toEqual({ kind: 'kernel.approval_waiting', ids: ['1', '2', '3'] });
  });

  it('never counts a read one: the server marks a decided proposal read, so it no longer waits', () => {
    // 3 pending then 4 decided: the group says 3, and the 4 stay rows of their own.
    const rows = groupNotifications([n('1', 'kernel.approval_waiting'), n('2', 'kernel.approval_waiting'), n('3', 'kernel.approval_waiting'), ...['4', '5', '6', '7'].map((id) => n(id, 'kernel.approval_waiting', true))]);
    expect(rows.map((r) => r.type)).toEqual(['group', 'one', 'one', 'one', 'one']);
    expect(rows[0]?.type === 'group' && rows[0].items.length).toBe(3);
    expect(groupNotifications([n('1', 'kernel.approval_waiting', true), n('2', 'kernel.approval_waiting', true)]).map((r) => r.type)).toEqual(['one', 'one']);
    // One unread between read ones is a row of its own, not a group of one.
    expect(groupNotifications([n('1', 'kernel.task_assigned', true), n('2', 'kernel.task_assigned'), n('3', 'kernel.task_assigned', true)]).map((r) => r.type)).toEqual(['one', 'one', 'one']);
  });

  it('keeps a row per event for a single notice and for kinds that name different things', () => {
    expect(groupNotifications([n('1', 'kernel.approval_waiting')]).map((r) => r.type)).toEqual(['one']);
    expect(groupNotifications([n('1', 'finance.bank_attention'), n('2', 'finance.bank_attention'), n('3', 'finance.period_closing')]).map((r) => r.type)).toEqual(['one', 'one', 'one']);
    expect(groupNotifications([])).toEqual([]);
  });

  it('does not join runs a different event separates', () => {
    const rows = groupNotifications([n('1', 'kernel.task_assigned'), n('2', 'kernel.task_assigned'), n('3', 'finance.bank_attention'), n('4', 'kernel.task_assigned'), n('5', 'kernel.task_assigned')]);
    expect(rows.map((r) => r.type)).toEqual(['group', 'one', 'group']);
  });

  it('opens the screen that lists every one of the kind, which exists for each groupable kind', () => {
    const targets = GROUPABLE_KINDS.map((kind) => notificationTarget({ kind, subjectId: null, detail: {} })?.to);
    expect(targets).toEqual(['inbox', 'inbox', 'tasks', 'conversations']);
    for (const kind of GROUPABLE_KINDS) {
      const key = kind.replace('kernel.', '') as 'approval_waiting';
      expect(vi.notifications.group[key], kind).toBeTruthy();
      expect(en.notifications.group[key], kind).toBeTruthy();
    }
  });

  it('counts the things a group stands for, not the notices: one file read twice is one file', () => {
    expect(groupSubjectCount([{ id: 'a', subjectId: 'f1' }, { id: 'b', subjectId: 'f1' }, { id: 'c', subjectId: 'f2' }, { id: 'd', subjectId: null }, { id: 'e', subjectId: null }])).toBe(4);
  });

  it('chunks the unread ids for the read command, which takes 100 at a time', () => {
    const items = Array.from({ length: 250 }, (_v, i) => ({ id: String(i), read: i % 5 === 0 }));
    // 250 items, 50 of them read: 200 unread, two chunks of 100.
    expect(unreadIdChunks(items).map((c) => c.length)).toEqual([100, 100]);
    expect(unreadIdChunks([{ id: 'a', read: true }])).toEqual([]);
  });
});

describe('parseNotificationsSearch', () => {
  it('validates selected, filter, app, and todayMail=off while stripping invalid params', () => {
    expect(
      parseNotificationsSearch({
        selected: '00000000-0000-4000-8000-000000000001',
        filter: 'unread',
        app: 'finance',
        todayMail: 'off',
      }),
    ).toEqual({
      selected: '00000000-0000-4000-8000-000000000001',
      filter: 'unread',
      app: 'finance',
      todayMail: 'off',
    });
    expect(parseNotificationsSearch({ selected: 'group:00000000-0000-4000-8000-000000000001', filter: 'all', app: 'teamwork' })).toEqual({
      selected: 'group:00000000-0000-4000-8000-000000000001',
      filter: 'all',
      app: 'teamwork',
    });
    expect(parseNotificationsSearch({ selected: 42, filter: 'invalid', app: 'bogus', todayMail: 'on', extra: 'x' })).toEqual({
      selected: '42',
    });
    expect(parseNotificationsSearch({ selected: '<script>alert(1)</script>' })).toEqual({});
  });
});

describe('app mapping, filtering, and master-detail selection', () => {
  const item = (id: string, kind: string, read = false) => ({ id, kind, read });

  it('maps notification kinds to canonical Ludy apps and discovers active apps in order', () => {
    expect(notificationApp('kernel.approval_waiting')).toBe('finance');
    expect(notificationApp('finance.bank_attention')).toBe('finance');
    expect(notificationApp('finance.connection_attention')).toBe('finance');
    expect(notificationApp('kernel.task_assigned')).toBe('teamwork');
    expect(notificationApp('meetings.summary_ready')).toBe('teamwork');
    expect(notificationApp('kernel.conversation_new')).toBe('crm');
    expect(notificationApp('kernel.channel_expired')).toBe('crm');
    expect(notificationApp('kernel.telegram_chat_displaced')).toBe('crm');
    expect(notificationApp('kernel.ai_budget')).toBe('ai');
    expect(notificationApp('kernel.personal_data_notice')).toBe('kernel');
    expect(notificationApp('hr.leave_requested')).toBe('hr');
    expect(notificationApp('sign.envelope_signed')).toBe('sign');

    const mixed = [
      item('1', 'kernel.ai_budget'),
      item('2', 'kernel.conversation_new'),
      item('3', 'kernel.task_assigned'),
      item('4', 'finance.bank_attention'),
    ];
    expect(notificationAppsIn(mixed)).toEqual(['finance', 'teamwork', 'crm', 'ai']);
    expect(notificationAppsIn([item('1', 'finance.bank_attention')], 'hr')).toEqual(['finance', 'hr']);
  });

  it('filters by unread status and app without breaking newest-first order', () => {
    const items = [
      item('1', 'kernel.approval_waiting', false),
      item('2', 'kernel.approval_waiting', true),
      item('3', 'kernel.task_assigned', false),
      item('4', 'kernel.conversation_new', true),
    ];
    expect(filterNotifications(items, { filter: 'unread' }).map((n) => n.id)).toEqual(['1', '3']);
    expect(filterNotifications(items, { app: 'finance' }).map((n) => n.id)).toEqual(['1', '2']);
    expect(filterNotifications(items, { filter: 'unread', app: 'teamwork' }).map((n) => n.id)).toEqual(['3']);
  });

  it('resolves selection for desktop auto-select, mobile closed default, grouped runs, and single items marked read', () => {
    const items = [
      item('a1', 'kernel.approval_waiting', false),
      item('a2', 'kernel.approval_waiting', false),
      item('b1', 'finance.bank_attention', false),
      item('c1', 'kernel.task_assigned', true),
    ];
    const rows = groupNotifications(items);
    expect(notificationRowId(rows[0]!)).toBe('group:a1');

    // Desktop auto-selects first visible row when selected is omitted; mobile leaves closed.
    expect(notificationRowId(resolveNotificationSelection(rows, items, undefined, true)!)).toBe('group:a1');
    expect(resolveNotificationSelection(rows, items, undefined, false)).toBeNull();

    // Selecting an item inside an unread group shows that specific item.
    const deepLinked = resolveNotificationSelection(rows, items, 'a2', true);
    expect(deepLinked?.type).toBe('one');
    expect(deepLinked?.type === 'one' && deepLinked.item.id).toBe('a2');

    // Under filter=unread, an item that just got marked read stays visible in the detail pane if selected.
    const unreadItems = filterNotifications(items, { filter: 'unread' });
    const unreadRows = groupNotifications(unreadItems);
    const readWhileViewing = resolveNotificationSelection(unreadRows, items, 'c1', true);
    expect(readWhileViewing?.type).toBe('one');
    expect(readWhileViewing?.type === 'one' && readWhileViewing.item.id).toBe('c1');

    // A stale group selection in unread mode falls back cleanly to the first visible row on desktop.
    const afterGroupMarkedRead = resolveNotificationSelection(groupNotifications([items[2]!]), items, 'group:a1', true);
    expect(notificationRowId(afterGroupMarkedRead!)).toBe('b1');
  });
});

describe('keyboard row navigation, focus restoration, and relative time', () => {
  it('supports J/K anywhere unblocked and ArrowUp/ArrowDown only inside feed or plain page focus', () => {
    const base = { metaKey: false, ctrlKey: false, altKey: false, repeat: false, defaultPrevented: false, isComposing: false };
    expect(notificationFeedStepFromKey({ ...base, key: 'j' }, { blocked: false, insideFeed: false, plainPageFocus: false })).toBe(1);
    expect(notificationFeedStepFromKey({ ...base, key: 'K' }, { blocked: false, insideFeed: false, plainPageFocus: false })).toBe(-1);
    expect(notificationFeedStepFromKey({ ...base, key: 'ArrowDown' }, { blocked: false, insideFeed: true, plainPageFocus: false })).toBe(1);
    expect(notificationFeedStepFromKey({ ...base, key: 'ArrowUp' }, { blocked: false, insideFeed: false, plainPageFocus: true })).toBe(-1);
    // Arrow keys inside SegmentedControl or detail pane buttons must not be hijacked.
    expect(notificationFeedStepFromKey({ ...base, key: 'ArrowDown' }, { blocked: false, insideFeed: false, plainPageFocus: false })).toBeNull();
    // Inputs, dialogs, sheets, modifiers, repeats, and defaultPrevented block shortcuts.
    expect(notificationFeedStepFromKey({ ...base, key: 'j' }, { blocked: true, insideFeed: true, plainPageFocus: false })).toBeNull();
    expect(notificationFeedStepFromKey({ ...base, key: 'j', metaKey: true }, { blocked: false, insideFeed: true, plainPageFocus: false })).toBeNull();
    expect(notificationFeedStepFromKey({ ...base, key: 'j', defaultPrevented: true }, { blocked: false, insideFeed: true, plainPageFocus: false })).toBeNull();
    expect(stepNotificationRowIndex(-1, 3, 1)).toBe(0);
    expect(stepNotificationRowIndex(0, 3, 1)).toBe(1);
    expect(stepNotificationRowIndex(1, 3, -1)).toBe(0);
  });

  it('restores focus to the triggering feed row (or first remaining row) unless blocked or empty', () => {
    let focusedId: string | null = null;
    const row1 = { focus: () => { focusedId = 'n1'; }, isConnected: true, tabIndex: 0 };
    const row2 = { focus: () => { focusedId = 'n2'; }, isConnected: true, tabIndex: 0 };
    const root = {
      querySelector: (sel: string) =>
        sel === '[data-notification-row="n1"]' ? row1 : sel === '[data-notification-row]' ? row2 : null,
    };
    expect(restoreNotificationRowFocus(root, 'n1', true)).toBe(false);
    expect(focusedId).toBeNull();
    expect(restoreNotificationRowFocus(root, 'n1', false)).toBe(true);
    expect(focusedId).toBe('n1');
    expect(restoreNotificationRowFocus(root, 'missing', false)).toBe(true);
    expect(focusedId).toBe('n2');
    expect(restoreNotificationRowFocus({ querySelector: () => null }, 'missing', false)).toBe(false);
  });

  it('prefers [role="radio"][aria-checked="true"] over an unchecked tabIndex=-1 radio on empty mobile fallback (#4936)', () => {
    let focused: string | null = null;
    const allRadio = { focus: () => { focused = 'all'; }, isConnected: true, tabIndex: -1 };
    const unreadRadio = { focus: () => { focused = 'unread'; }, isConnected: true, tabIndex: 0 };
    const showAllBtn = { focus: () => { focused = 'showAll'; }, isConnected: true, tabIndex: 0 };
    const filterRoot = {
      querySelector: (sel: string) => {
        if (sel === '[role="radio"][aria-checked="true"]') return unreadRadio;
        if (sel === 'button, [role="radio"]') return allRadio;
        return null;
      },
    };
    expect(restoreNotificationFallbackFocus(filterRoot, showAllBtn, true)).toBe(false);
    expect(focused).toBeNull();
    expect(restoreNotificationFallbackFocus(filterRoot, showAllBtn, false)).toBe(true);
    expect(focused).toBe('unread');

    // Falls back to empty-state Show all button if no checked radio is present.
    focused = null;
    expect(restoreNotificationFallbackFocus({ querySelector: () => null }, showAllBtn, false)).toBe(true);
    expect(focused).toBe('showAll');
  });

  it('prunes unused notifications.detail.receivedAt and appLabel i18n keys (#4936)', () => {
    expect('receivedAt' in en.notifications.detail).toBe(false);
    expect('appLabel' in en.notifications.detail).toBe(false);
    expect('receivedAt' in vi.notifications.detail).toBe(false);
    expect('appLabel' in vi.notifications.detail).toBe(false);
  });

  it('formats relative timestamps cleanly in both vi and en without em dashes', () => {
    const now = Date.parse('2026-11-25T10:00:00.000Z');
    const twoMinsAgo = '2026-11-25T09:58:00.000Z';
    const viText = formatRelativeNotificationTime(twoMinsAgo, 'vi', now);
    const enText = formatRelativeNotificationTime(twoMinsAgo, 'en', now);
    expect(viText).toBeTruthy();
    expect(enText).toBeTruthy();
    expect(viText).not.toMatch(/[\u2013\u2014]/);
    expect(enText).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('the notice of a connection that needs a person (#6549)', () => {
  it('has its own message in both languages for every reason, and a general one for a reason it does not know', () => {
    for (const reason of CONNECTION_ATTENTION_REASONS) {
      const key = `connection_attention_${reason}` as keyof typeof vi.notifications.text;
      expect(vi.notifications.text[key], reason).toBeTruthy();
      expect(en.notifications.text[key as keyof typeof en.notifications.text], reason).toBeTruthy();
      expect(connectionAttentionReason(reason)).toBe(reason);
      // An accountant's copy (they cannot connect a feed again) has its own message too, and it names who can.
      const accountantKey = `connection_attention_accountant_${reason}` as keyof typeof vi.notifications.text;
      expect(vi.notifications.text[accountantKey], reason).toMatch(/chủ hoặc quản trị viên/);
      expect(en.notifications.text[accountantKey as keyof typeof en.notifications.text], reason).toMatch(/owner or an admin/);
    }
    expect(vi.notifications.text.connection_attention_accountant_other).toMatch(/chủ hoặc quản trị viên/);
    expect(en.notifications.text.connection_attention_accountant_other).toMatch(/owner or an admin/);
    expect(vi.notifications.text.connection_attention_other).toBeTruthy();
    expect(en.notifications.text.connection_attention_other).toBeTruthy();
    // The button of the new target (#6549) has its label in both locales.
    expect(vi.notifications.detail.actions.connections).toBeTruthy();
    expect(en.notifications.detail.actions.connections).toBeTruthy();
    expect(connectionAttentionReason('something_new')).toBe('other');
    expect(connectionAttentionReason(undefined)).toBe('other');
    expect(connectionAttentionReason('')).toBe('other');
  });

  it('has its own message in both languages for every reason of an e-invoice provider connection, none of them worded as a bank feed (#6557)', () => {
    for (const reason of EINVOICE_CONNECTION_REASONS) {
      const key = `connection_attention_einvoice_${reason}` as keyof typeof vi.notifications.text;
      for (const text of [vi.notifications.text[key], en.notifications.text[key as keyof typeof en.notifications.text]]) {
        expect(text, reason).toBeTruthy();
        // Never the bank feed's words, and no dash the owner's rules forbid.
        expect(text).not.toMatch(/ngân hàng|bank feed|bank/i);
        expect(text).not.toMatch(/[\u2013\u2014]/);
      }
      expect(einvoiceConnectionReason(reason)).toBe(reason);
    }
    expect(vi.notifications.text.connection_attention_einvoice_other).toBeTruthy();
    expect(en.notifications.text.connection_attention_einvoice_other).toBeTruthy();
    expect(vi.notifications.text.connection_attention_einvoice_other).not.toMatch(/ngân hàng/i);
    expect(en.notifications.text.connection_attention_einvoice_other).not.toMatch(/bank/i);
    // An accountant's copy of each (they cannot connect a provider again) is its own message too: it names who can, and it is never worded as a bank feed.
    for (const reason of [...EINVOICE_CONNECTION_REASONS, 'other'] as const) {
      const key = `connection_attention_accountant_einvoice_${reason}` as keyof typeof vi.notifications.text;
      expect(vi.notifications.text[key], reason).toMatch(/chủ hoặc quản trị viên/);
      expect(en.notifications.text[key as keyof typeof en.notifications.text], reason).toMatch(/owner or an admin/);
      expect(vi.notifications.text[key]).not.toMatch(/ngân hàng/i);
      expect(en.notifications.text[key as keyof typeof en.notifications.text]).not.toMatch(/bank/i);
    }
    expect(einvoiceConnectionReason('something_new')).toBe('other');
    expect(einvoiceConnectionReason(undefined)).toBe('other');
    // The provider id picks the branch: an e-invoice adapter, never a bank feed or a missing id.
    expect(isEInvoiceConnectionNotice({ provider: 'einvoice_misa', reason: 'credentials_refused' })).toBe(true);
    expect(isEInvoiceConnectionNotice({ provider: 'einvoice_sandbox', reason: 'expired' })).toBe(true);
    expect(isEInvoiceConnectionNotice({ provider: 'bank_sepay', reason: 'expired' })).toBe(false);
    expect(isEInvoiceConnectionNotice({ reason: 'expired' })).toBe(false);
    // The kind's label is general: it covers every connection of the books.
    expect(vi.notifications.kinds.finance_connection_attention).not.toMatch(/ngân hàng/i);
    expect(vi.notifications.detail.titles.finance_connection_attention).not.toMatch(/ngân hàng/i);
    expect(en.notifications.kinds.finance_connection_attention).not.toMatch(/bank/i);
    expect(en.notifications.detail.titles.finance_connection_attention).not.toMatch(/bank/i);
  });

  it('has one message in both languages for a MISA accounting connection, for the owner and for the accountant, naming the product and never a bank feed or an e-invoice provider (#6694)', () => {
    for (const lang of [vi, en]) {
      for (const key of ['connection_attention_misa_expired', 'connection_attention_accountant_misa_expired'] as const) {
        const text = lang.notifications.text[key];
        expect(text, key).toContain('{product}');
        expect(text).not.toMatch(/ngân hàng|bank|hóa đơn điện tử|e-invoice/i);
        expect(text).not.toMatch(/[\u2013\u2014]/);
      }
    }
    // The accountant's copy says who can connect it again.
    expect(vi.notifications.text.connection_attention_accountant_misa_expired).toMatch(/chủ hoặc quản trị viên/);
    expect(en.notifications.text.connection_attention_accountant_misa_expired).toMatch(/owner or an admin/);
    // Only the two MISA provider ids pick the branch, and they pick their own product name.
    expect(misaConnectionProduct({ provider: 'accounting_misa_amis' })).toBe('MISA AMIS');
    expect(misaConnectionProduct({ provider: 'accounting_misa_asp' })).toBe('MISA ASP');
    expect(Object.keys(MISA_CONNECTION_PRODUCTS).sort()).toEqual(['accounting_misa_amis', 'accounting_misa_asp']);
    for (const provider of ['accounting_other', 'accounting_', 'bank_sepay', 'einvoice_misa', 'constructor', 'toString', '']) expect(misaConnectionProduct({ provider }), provider).toBeNull();
    expect(misaConnectionProduct({})).toBeNull();
    // The notice opens Settings > Connections like the other connection notices.
    expect(notificationTarget({ kind: 'finance.connection_attention', subjectId: 'c1', detail: { provider: 'accounting_misa_amis', reason: 'expired' } })).toEqual({ to: 'connections' });
  });

  it('has a message per reason in both languages for a MISA connection (owner_left and the plain expiry), for the owner and for the accountant, and reads an unknown reason as the plain one (#6700)', () => {
    expect([...MISA_CONNECTION_REASONS].sort()).toEqual(['expired', 'owner_left']);
    for (const reason of MISA_CONNECTION_REASONS) {
      for (const lang of [vi, en]) {
        for (const key of [`connection_attention_misa_${reason}`, `connection_attention_accountant_misa_${reason}`] as const) {
          const text = lang.notifications.text[key as keyof typeof lang.notifications.text];
          expect(text, key).toContain('{product}');
          expect(text).not.toMatch(/ngân hàng|bank|hóa đơn điện tử|e-invoice/i);
          expect(text).not.toMatch(/[\u2013\u2014]/);
        }
      }
      expect(misaConnectionReason(reason)).toBe(reason);
    }
    // owner_left says the member who connected it is no longer an owner or admin; the accountant's copy says who can connect it again.
    expect(vi.notifications.text.connection_attention_misa_owner_left).toMatch(/không còn là chủ hoặc quản trị viên/);
    expect(en.notifications.text.connection_attention_misa_owner_left).toMatch(/no longer an owner or admin/);
    expect(vi.notifications.text.connection_attention_accountant_misa_owner_left).toMatch(/chủ hoặc quản trị viên kết nối lại/);
    expect(en.notifications.text.connection_attention_accountant_misa_owner_left).toMatch(/ask the owner or an admin/);
    // Anything else, or no reason, is the plain expiry.
    for (const reason of ['credentials_refused', 'token_revoked', 'something_new', '', 'constructor', undefined]) expect(misaConnectionReason(reason), String(reason)).toBe('expired');
  });

  it('names the reasons a bank feed can end a pull in, no more and no fewer than the bank feed outcomes and the expiry', () => {
    expect([...CONNECTION_ATTENTION_REASONS].sort()).toEqual(['bad_page', 'clock', 'config', 'credentials', 'expired', 'rate_limited', 'too_many_lines', 'upstream']);
  });
});

describe('sender domain failing notification (#6612)', () => {
  const id = '00000000-0000-4000-8000-000000000099';

  it('registers email.domain_failing as required, under marketing, opening the email screen', () => {
    expect(isKnownKind('email.domain_failing')).toBe(true);
    expect(notificationKinds(['email', 'finance', 'notes', 'ads', 'projects', 'meetings', 'sign'])).not.toContain('email.domain_failing');
    expect(notificationApp('email.domain_failing')).toBe('marketing');
    expect(notificationTarget({ kind: 'email.domain_failing', subjectId: id, detail: { domain: 'congty.vn', reason: 'dns_mismatch' } })).toEqual({ to: 'email' });
  });

  it('has localized titles, messages, and metadata labels for every closed reason and safe fallback', () => {
    expect(vi.notifications.detail.titles.email_domain_failing).toBeTruthy();
    expect(en.notifications.detail.titles.email_domain_failing).toBeTruthy();
    for (const reason of [...EMAIL_DOMAIN_FAILING_REASONS, 'other'] as const) {
      const textKey = `email_domain_failing_${reason}` as keyof typeof vi.notifications.text;
      const fieldKey = `domainFailingReason_${reason}` as keyof typeof vi.notifications.detail.fields;
      for (const value of [
        vi.notifications.text[textKey],
        en.notifications.text[textKey as keyof typeof en.notifications.text],
        vi.notifications.detail.fields[fieldKey],
        en.notifications.detail.fields[fieldKey as keyof typeof en.notifications.detail.fields],
      ]) {
        expect(value, reason).toBeTruthy();
        expect(value).not.toMatch(/[\u2013\u2014]/);
      }
    }
    expect(emailDomainFailingReason('dns_unavailable')).toBe('dns_unavailable');
    expect(emailDomainFailingReason('held_elsewhere')).toBe('held_elsewhere');
    expect(emailDomainFailingReason('dns_mismatch')).toBe('dns_mismatch');
    expect(emailDomainFailingReason('raw_servfail_text')).toBe('other');
    expect(emailDomainFailingReason(undefined)).toBe('other');
    // A scheduled signing send that did not go out (#8503) is worded by what the sender can do.
    expect(signScheduledSendFailedReason('SIGN_SCHEDULE_CONTENT_CHANGED')).toBe('content_changed');
    expect(signScheduledSendFailedReason('SIGN_SCHEDULE_SENDER_INVALID')).toBe('sender_invalid');
    expect(signScheduledSendFailedReason('SIGN_SCHEDULE_MISSED')).toBe('missed');
    expect(signScheduledSendFailedReason('SIGN_APPROVAL_STALE')).toBe('approval');
    expect(signScheduledSendFailedReason('raw text')).toBe('other');
    expect(signScheduledSendFailedReason(undefined)).toBe('other');
  });
});

// A tax obligation coming due (#6768): the notice names the obligation, the period, the date and the days left, from the tax calendar's own words.
describe('the tax deadline notice', () => {
  it('has its title, its preference label and its line in both languages, with every part the line fills in', () => {
    for (const messages of [vi, en]) {
      expect(messages.notifications.detail.titles.finance_tax_deadline).toBeTruthy();
      expect(messages.notifications.kinds.finance_tax_deadline).toBeTruthy();
      for (const part of ['{obligation}', '{period}', '{due}', '{left}']) {
        expect(messages.notifications.text.tax_deadline, part).toContain(part);
        expect(messages.notifications.text.tax_deadline_unconfirmed, part).toContain(part);
      }
      // The line says the calendar is not confirmed while its rules are not (the overview says so too); the confirmed line does not.
      expect(messages.notifications.text.tax_deadline_unconfirmed).not.toBe(messages.notifications.text.tax_deadline);
      // The main button of the notice's page: its target is the overview.
      expect(messages.notifications.detail.actions.overview).toBeTruthy();
    }
    // The words the line borrows exist for every obligation of the calendar and for the days left.
    for (const messages of [vi, en]) {
      for (const obligation of ['vat_return', 'pit_withholding', 'cit_provisional', 'cit_finalization', 'pit_finalization', 'financial_statements', 'license_fee'] as const) {
        expect(messages.taxCalendar.obligations[obligation], obligation).toBeTruthy();
      }
      expect(messages.taxCalendar.daysLeft).toContain('=0');
    }
  });

  it('belongs to Finance, so it can be turned off with the other finance notices', () => {
    expect(notificationApp('finance.tax_deadline')).toBe('finance');
  });
});

// A household business's tax calendar (#6784 slice 2b): a reminder of a declaration coming due and a notice that the year's revenue passed a threshold.
describe('the household tax notice', () => {
  it('has its title, its preference label, its lines and its button in both languages, with every part a line fills in', () => {
    for (const messages of [vi, en]) {
      expect(messages.notifications.detail.titles.finance_household_tax).toBeTruthy();
      expect(messages.notifications.kinds.finance_household_tax).toBeTruthy();
      expect(messages.notifications.detail.actions.household).toBeTruthy();
      for (const part of ['{declaration}', '{period}', '{due}', '{left}']) {
        expect(messages.notifications.text.household_due, part).toContain(part);
        expect(messages.notifications.text.household_due_unconfirmed, part).toContain(part);
      }
      expect(messages.notifications.text.household_due_unconfirmed).not.toBe(messages.notifications.text.household_due);
      expect(messages.notifications.text.household_alert_passed_no_tax).toContain('{quarter}');
      expect(messages.notifications.text.household_alert_passed_income_method).toBeTruthy();
      for (const kind of ['periodic_month', 'periodic_quarter', 'notice_year', 'notice_half_year', 'finalization'] as const) {
        expect(messages.notifications.text.householdKinds[kind], kind).toBeTruthy();
      }
    }
  });

  it('belongs to Finance, so it can be turned off with the other finance notices', () => {
    expect(notificationApp('finance.household_tax')).toBe('finance');
  });
});

// Project automation notify_member alerts (#7592): known kind, closed trigger messages with no raw meeting text.
describe('projects.automation_alert notice (#7592)', () => {
  it('is a known kind belonging to projects and teamwork', () => {
    expect(isKnownKind('projects.automation_alert')).toBe(true);
    expect(notificationKinds(['projects'])).toContain('projects.automation_alert');
    expect(notificationApp('projects.automation_alert')).toBe('teamwork');
  });

  it('maps every project automation trigger to closed vi and en labels and falls back to other', () => {
    for (const trigger of PROJECT_AUTOMATION_TRIGGER_EVENTS) {
      const key = projectAutomationTriggerKey(trigger);
      expect(key).not.toBe('other');
      for (const messages of [vi, en]) {
        expect(messages.notifications.text[`projects_automation_alert_${key}`], trigger).toBeTruthy();
        expect(messages.notifications.detail.fields[`automationTrigger_${key}`], trigger).toBeTruthy();
      }
    }
    expect(projectAutomationTriggerKey('unknown.raw_meeting_text')).toBe('other');
    expect(projectAutomationTriggerKey(undefined)).toBe('other');
    for (const messages of [vi, en]) {
      expect(messages.notifications.detail.titles.projects_automation_alert).toBeTruthy();
      expect(messages.notifications.kinds.projects_automation_alert).toBeTruthy();
      expect(messages.notifications.text.projects_automation_alert_other).toBeTruthy();
      expect(messages.notifications.detail.fields.automationTrigger).toBeTruthy();
      expect(messages.notifications.detail.fields.automationTrigger_other).toBeTruthy();
    }
  });
});
