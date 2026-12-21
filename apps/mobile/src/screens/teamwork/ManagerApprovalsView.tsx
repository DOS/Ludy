// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Manager Approvals Hub view (issue #10833):
// Timesheets (single & member/project batch approve/reject with 1..500-char reason),
// Project Expenses & Finance Voucher handoffs (propose, reset rejected, approve/reject pending voucher),
// and Project Automation / AI Proposals (explicit tainted-AI warning, safe plain-text summary, approve/reject).

import { useMemo, useState } from 'react';
import { Alert, RefreshControl, ScrollView, Text, TextInput, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  formatDateShort,
  formatDateTimeShort,
  formatMoney,
  type Locale,
} from '../approvals/format.ts';
import type {
  CachedAutomationProposal,
  CachedManagerApprovalExpense,
  CachedManagerApprovalsSnapshot,
  CachedSubmittedTimeEntry,
} from './manager-approvals-cache.ts';
import {
  APPROVAL_EXPENSES_LIST_LIMIT,
  APPROVAL_TIME_SUMMARY_LIMIT,
  MAX_APPROVAL_PROJECTS,
  MAX_AUTOMATION_DECISION_NOTE_LEN,
  MAX_EXPENSE_PAGES_PER_PROJECT,
  MAX_TIMESHEET_PAGES_PER_PROJECT,
  MAX_TIMESHEET_REJECTION_NOTE_LEN,
  automationActionLabelKey,
  automationProposalRequiresConfirmation,
  automationProposalRequiresFullReview,
  countManagerApprovalItems,
  expenseCategoryLabelKey,
  expenseLiveStatusLabelKey,
  formatMinutesAsHoursText,
  groupSubmittedTimesheets,
  sumDecimalMoneyStrings,
  sumMoneyByCurrency,
  validateAutomationDecisionNote,
  validateExchangeRateInput,
  validateTimesheetRejectionNote,
  type ManagerApprovalsFilter,
  type TimesheetApprovalGroup,
} from './manager-approvals-model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';

export interface ManagerApprovalsViewProps {
  locale: Locale;
  snapshot: CachedManagerApprovalsSnapshot | null;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  busyKeys: ReadonlySet<string>;
  feedback: TeamworkFeedbackBanner | null;
  needsMfa: boolean;
  verifyingMfa: boolean;
  mfaFeedback: string | null;
  onVerifyMfa: () => void;
  onRefresh: () => void;
  onOpenApprovals?: () => void;
  onApproveTimesheets: (entryIds: readonly string[], actionKey: string) => void;
  onRejectTimesheets: (entryIds: readonly string[], note: string, actionKey: string) => Promise<boolean>;
  onProposeExpenseVoucher: (
    expense: CachedManagerApprovalExpense,
    options?: { exchangeRate?: string },
  ) => void;
  onResetExpenseProposal: (expense: CachedManagerApprovalExpense) => void;
  onApproveExpenseVoucher: (expense: CachedManagerApprovalExpense) => void;
  onRejectExpenseVoucher: (expense: CachedManagerApprovalExpense, reason?: string) => Promise<boolean>;
  onApproveAutomation: (proposal: CachedAutomationProposal, decisionNote?: string) => void;
  onRejectAutomation: (proposal: CachedAutomationProposal, decisionNote?: string) => Promise<boolean>;
}

function statusBadgeTone(
  status: CachedManagerApprovalExpense['effectiveVoucherStatus'],
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'rejected' || status === 'failed') return 'danger';
  if (status === 'pending' || status === 'expired') return 'warn';
  if (status === 'approved' || status === 'posted') return 'success';
  return 'info';
}

export function ManagerApprovalsView(props: ManagerApprovalsViewProps) {
  const palette = usePalette();
  const [filter, setFilter] = useState<ManagerApprovalsFilter>('all');
  const [openRejectKey, setOpenRejectKey] = useState<string | null>(null);
  const [rejectDraftByKey, setRejectDraftByKey] = useState<Record<string, string>>({});
  const [rejectErrorByKey, setRejectErrorByKey] = useState<Record<string, string | null>>({});
  const [fxRateByExpenseId, setFxRateByExpenseId] = useState<Record<string, string>>({});
  const [fxErrorByExpenseId, setFxErrorByExpenseId] = useState<Record<string, string | null>>({});
  const [voucherRejectOpenId, setVoucherRejectOpenId] = useState<string | null>(null);
  const [voucherRejectDraftById, setVoucherRejectDraftById] = useState<Record<string, string>>({});
  const [voucherRejectErrorById, setVoucherRejectErrorById] = useState<Record<string, string | null>>({});
  const [autoNoteOpenId, setAutoNoteOpenId] = useState<string | null>(null);
  const [autoNoteById, setAutoNoteById] = useState<Record<string, string>>({});
  const [autoNoteErrorById, setAutoNoteErrorById] = useState<Record<string, string | null>>({});
  const [expandedPayloadIds, setExpandedPayloadIds] = useState<ReadonlySet<string>>(() => new Set());

  const counts = useMemo(() => countManagerApprovalItems(props.snapshot), [props.snapshot]);
  const timesheetGroups = useMemo(
    () => groupSubmittedTimesheets(props.snapshot?.timesheets ?? []),
    [props.snapshot?.timesheets],
  );
  const totalTimesheetMinutes = useMemo(
    () => (props.snapshot?.timesheets ?? []).reduce((acc, item) => acc + item.durationMinutes, 0),
    [props.snapshot?.timesheets],
  );
  const timesheetTotalsByCurrency = useMemo(
    () =>
      sumMoneyByCurrency(
        (props.snapshot?.timesheets ?? [])
          .filter((item) => item.billable && item.billableAmount !== null)
          .map((item) => ({ amount: item.billableAmount, currency: item.currency })),
      ),
    [props.snapshot?.timesheets],
  );
  const expenseTotalsByCurrency = useMemo(
    () =>
      sumMoneyByCurrency(
        (props.snapshot?.expenses ?? []).map((item) => ({
          amount: item.amount,
          currency: item.currency,
        })),
      ),
    [props.snapshot?.expenses],
  );

  const showTimesheets = filter === 'all' || filter === 'timesheets';
  const showExpenses = filter === 'all' || filter === 'expenses';
  const showAutomations = filter === 'all' || filter === 'automations';

  function toggleRejectComposer(key: string) {
    setOpenRejectKey((prev) => (prev === key ? null : key));
    setRejectErrorByKey((prev) => ({ ...prev, [key]: null }));
  }

  async function submitTimesheetReject(entryIds: readonly string[], actionKey: string) {
    const raw = rejectDraftByKey[actionKey] ?? '';
    const check = validateTimesheetRejectionNote(raw);
    if (!check.ok) {
      const errText =
        check.reason === 'empty'
          ? t('teamwork.managerApprovals.timesheet.rejectReasonRequired')
          : check.reason === 'too_long'
            ? t('teamwork.managerApprovals.timesheet.rejectReasonTooLong', {
                max: String(MAX_TIMESHEET_REJECTION_NOTE_LEN),
              })
            : t('teamwork.managerApprovals.validation.controlChars');
      setRejectErrorByKey((prev) => ({ ...prev, [actionKey]: errText }));
      return;
    }
    setRejectErrorByKey((prev) => ({ ...prev, [actionKey]: null }));
    const ok = await props.onRejectTimesheets(entryIds, check.value, actionKey);
    if (ok) {
      setOpenRejectKey((prev) => (prev === actionKey ? null : prev));
      setRejectDraftByKey((prev) => ({ ...prev, [actionKey]: '' }));
    }
  }

  function confirmApproveTimesheetGroup(group: TimesheetApprovalGroup, groupActionKey: string) {
    if (props.isOfflineOrReadOnly || group.approvableEntryIds.length === 0) return;
    const approvableEntries = group.entries.filter((entry) => entry.canApprove);
    const approvableMinutes = approvableEntries.reduce((sum, entry) => sum + entry.durationMinutes, 0);
    const approvableBillableTotal = sumDecimalMoneyStrings(
      approvableEntries
        .filter((e) => e.billable && e.billableAmount !== null)
        .map((e) => e.billableAmount as string),
    );
    const memberName =
      group.userDisplayName ?? t('teamwork.managerApprovals.timesheet.unknownMember');
    const hoursLabel = formatMinutesAsHoursText(approvableMinutes);
    const billableSummary =
      approvableBillableTotal !== '0'
        ? formatMoney(approvableBillableTotal, group.currency, props.locale)
        : null;
    const body = billableSummary
      ? t('teamwork.managerApprovals.timesheet.approveGroupConfirmBodyBillable', {
          count: String(group.approvableEntryIds.length),
          hours: hoursLabel,
          amount: billableSummary,
          member: memberName,
        })
      : t('teamwork.managerApprovals.timesheet.approveGroupConfirmBody', {
          count: String(group.approvableEntryIds.length),
          hours: hoursLabel,
          member: memberName,
        });
    Alert.alert(t('teamwork.managerApprovals.timesheet.approveGroupConfirmTitle'), body, [
      { text: t('teamwork.managerApprovals.cancel'), style: 'cancel' },
      {
        text: t('teamwork.managerApprovals.timesheet.approveGroupConfirmAction'),
        onPress: () => props.onApproveTimesheets(group.approvableEntryIds, groupActionKey),
      },
    ]);
  }

  function confirmProposeExpenseVoucher(expense: CachedManagerApprovalExpense) {
    if (props.isOfflineOrReadOnly) return;
    let exchangeRate: string | undefined;
    if (expense.currency !== 'VND') {
      const rawRate = fxRateByExpenseId[expense.id] ?? '';
      const rateCheck = validateExchangeRateInput(rawRate);
      if (!rateCheck.ok) {
        setFxErrorByExpenseId((prev) => ({
          ...prev,
          [expense.id]: t('teamwork.managerApprovals.expense.fxRateInvalid'),
        }));
        return;
      }
      setFxErrorByExpenseId((prev) => ({ ...prev, [expense.id]: null }));
      exchangeRate = rateCheck.value;
    }
    const formattedAmount = formatMoney(expense.amount, expense.currency, props.locale);
    const body = exchangeRate
      ? t('teamwork.managerApprovals.expense.proposeConfirmBodyFx', {
          title: expense.title,
          amount: formattedAmount,
          rate: exchangeRate,
        })
      : t('teamwork.managerApprovals.expense.proposeConfirmBody', {
          title: expense.title,
          amount: formattedAmount,
        });
    Alert.alert(t('teamwork.managerApprovals.expense.proposeConfirmTitle'), body, [
      { text: t('teamwork.managerApprovals.cancel'), style: 'cancel' },
      {
        text: t('teamwork.managerApprovals.expense.proposeConfirmAction'),
        onPress: () => {
          props.onProposeExpenseVoucher(
            expense,
            exchangeRate ? { exchangeRate } : undefined,
          );
        },
      },
    ]);
  }

  function confirmResetExpenseProposal(expense: CachedManagerApprovalExpense) {
    if (props.isOfflineOrReadOnly) return;
    Alert.alert(
      t('teamwork.managerApprovals.expense.resetConfirmTitle'),
      t('teamwork.managerApprovals.expense.resetConfirmBody', { title: expense.title }),
      [
        { text: t('teamwork.managerApprovals.cancel'), style: 'cancel' },
        {
          text: t('teamwork.managerApprovals.expense.resetConfirmAction'),
          onPress: () => props.onResetExpenseProposal(expense),
        },
      ],
    );
  }

  async function submitExpenseVoucherReject(expense: CachedManagerApprovalExpense) {
    const raw = voucherRejectDraftById[expense.id] ?? '';
    const check = validateAutomationDecisionNote(raw);
    if (!check.ok) {
      setVoucherRejectErrorById((prev) => ({
        ...prev,
        [expense.id]:
          check.reason === 'too_long'
            ? t('teamwork.managerApprovals.automation.noteTooLong', {
                max: String(MAX_AUTOMATION_DECISION_NOTE_LEN),
              })
            : t('teamwork.managerApprovals.validation.controlChars'),
      }));
      return;
    }
    setVoucherRejectErrorById((prev) => ({ ...prev, [expense.id]: null }));
    const ok = await props.onRejectExpenseVoucher(expense, check.value);
    if (ok) {
      setVoucherRejectOpenId((prev) => (prev === expense.id ? null : prev));
      setVoucherRejectDraftById((prev) => ({ ...prev, [expense.id]: '' }));
    }
  }

  function handleApproveAutomationPress(proposal: CachedAutomationProposal) {
    if (props.isOfflineOrReadOnly) return;
    const rawNote = autoNoteById[proposal.id] ?? '';
    const check = validateAutomationDecisionNote(rawNote);
    if (!check.ok) {
      setAutoNoteErrorById((prev) => ({
        ...prev,
        [proposal.id]:
          check.reason === 'too_long'
            ? t('teamwork.managerApprovals.automation.noteTooLong', {
                max: String(MAX_AUTOMATION_DECISION_NOTE_LEN),
              })
            : t('teamwork.managerApprovals.validation.controlChars'),
      }));
      return;
    }
    setAutoNoteErrorById((prev) => ({ ...prev, [proposal.id]: null }));

    if (automationProposalRequiresConfirmation(proposal.actionType)) {
      const actionLabel = t(automationActionLabelKey(proposal.actionType));
      Alert.alert(
        t('teamwork.managerApprovals.automation.approveConfirmTitle'),
        t('teamwork.managerApprovals.automation.approveConfirmBody', {
          action: actionLabel,
          project: proposal.projectName,
        }),
        [
          { text: t('teamwork.managerApprovals.cancel'), style: 'cancel' },
          {
            text: t('teamwork.managerApprovals.automation.approveConfirmAction'),
            onPress: () => props.onApproveAutomation(proposal, check.value),
          },
        ],
      );
      return;
    }
    props.onApproveAutomation(proposal, check.value);
  }

  async function handleRejectAutomationPress(proposal: CachedAutomationProposal) {
    if (props.isOfflineOrReadOnly) return;
    const rawNote = autoNoteById[proposal.id] ?? '';
    const check = validateAutomationDecisionNote(rawNote);
    if (!check.ok) {
      setAutoNoteErrorById((prev) => ({
        ...prev,
        [proposal.id]:
          check.reason === 'too_long'
            ? t('teamwork.managerApprovals.automation.noteTooLong', {
                max: String(MAX_AUTOMATION_DECISION_NOTE_LEN),
              })
            : t('teamwork.managerApprovals.validation.controlChars'),
      }));
      return;
    }
    setAutoNoteErrorById((prev) => ({ ...prev, [proposal.id]: null }));
    const ok = await props.onRejectAutomation(proposal, check.value);
    if (ok) {
      setAutoNoteOpenId((prev) => (prev === proposal.id ? null : prev));
      setAutoNoteById((prev) => ({ ...prev, [proposal.id]: '' }));
    }
  }

  function renderTimesheetEntry(entry: CachedSubmittedTimeEntry, groupBusy: boolean) {
    const entryActionKey = `ts:${entry.id}`;
    const busy = groupBusy || props.busyKeys.has(entryActionKey);
    const rejectOpen = openRejectKey === entryActionKey;
    const rejectError = rejectErrorByKey[entryActionKey] ?? null;
    const dateLabel = formatDateShort(entry.startedAt, props.locale);
    const durationLabel = formatMinutesAsHoursText(entry.durationMinutes);
    const amountLabel =
      entry.billable && entry.billableAmount
        ? formatMoney(entry.billableAmount, entry.currency, props.locale)
        : null;

    return (
      <View
        key={entry.id}
        style={{
          borderTopWidth: 1,
          borderTopColor: palette.border,
          paddingTop: 10,
          marginTop: 8,
          gap: 6,
        }}
      >
        <View style={styles.row}>
          <Text style={[styles.body, { color: palette.text, flex: 1, fontWeight: '600' }]}>
            {entry.taskTitle ?? t('teamwork.managerApprovals.timesheet.noTask')}
          </Text>
          <Badge label={durationLabel} tone="info" />
        </View>
        <View style={styles.actionsRow}>
          <Text style={[styles.meta, { color: palette.muted }]}>{dateLabel}</Text>
          {entry.billable ? (
            <Badge
              label={
                amountLabel
                  ? t('teamwork.managerApprovals.timesheet.billableAmount', { amount: amountLabel })
                  : t('teamwork.managerApprovals.timesheet.billableBadge')
              }
              tone="success"
            />
          ) : (
            <Badge label={t('teamwork.managerApprovals.timesheet.nonBillableBadge')} tone="info" />
          )}
        </View>
        {entry.note ? (
          <Text style={[styles.meta, { color: palette.text }]}>{entry.note}</Text>
        ) : null}
        {!entry.canApprove ? (
          <Body tone="warning">{t('teamwork.managerApprovals.timesheet.selfApprovalBlockedHint')}</Body>
        ) : null}
        <View style={styles.actionsRow}>
          <PrimaryButton
            label={
              busy
                ? t('teamwork.managerApprovals.working')
                : t('teamwork.managerApprovals.timesheet.approveEntry')
            }
            accessibilityLabel={t('teamwork.managerApprovals.timesheet.approveEntryA11y', {
              task: entry.taskTitle ?? entry.projectName,
            })}
            busy={busy}
            disabled={props.isOfflineOrReadOnly || busy || !entry.canApprove}
            onPress={() => props.onApproveTimesheets([entry.id], entryActionKey)}
          />
          <SecondaryButton
            label={
              rejectOpen
                ? t('teamwork.managerApprovals.cancel')
                : t('teamwork.managerApprovals.timesheet.rejectEntry')
            }
            accessibilityLabel={t('teamwork.managerApprovals.timesheet.rejectEntryA11y', {
              task: entry.taskTitle ?? entry.projectName,
            })}
            expanded={rejectOpen}
            disabled={props.isOfflineOrReadOnly || busy}
            onPress={() => toggleRejectComposer(entryActionKey)}
          />
        </View>
        {rejectOpen ? (
          <View style={{ gap: 8, marginTop: 4 }}>
            <TextInput
              value={rejectDraftByKey[entryActionKey] ?? ''}
              onChangeText={(val) => {
                setRejectDraftByKey((prev) => ({ ...prev, [entryActionKey]: val }));
                if (rejectError) {
                  setRejectErrorByKey((prev) => ({ ...prev, [entryActionKey]: null }));
                }
              }}
              placeholder={t('teamwork.managerApprovals.timesheet.rejectReasonPlaceholder')}
              placeholderTextColor={palette.muted}
              accessibilityLabel={t('teamwork.managerApprovals.timesheet.rejectReasonA11y')}
              maxLength={MAX_TIMESHEET_REJECTION_NOTE_LEN}
              multiline
              editable={!props.isOfflineOrReadOnly && !busy}
              style={{
                minHeight: 56,
                borderWidth: 1,
                borderColor: rejectError ? palette.danger : palette.border,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: palette.text,
                backgroundColor: palette.background,
                fontSize: 14,
              }}
            />
            {rejectError ? <Body tone="danger">{rejectError}</Body> : null}
            <View style={styles.actionsRow}>
              <DangerButton
                label={t('teamwork.managerApprovals.timesheet.confirmReject')}
                busy={busy}
                disabled={props.isOfflineOrReadOnly || busy}
                onPress={() => void submitTimesheetReject([entry.id], entryActionKey)}
              />
            </View>
          </View>
        ) : null}
      </View>
    );
  }

  function renderTimesheetGroup(group: TimesheetApprovalGroup) {
    const groupActionKey = `ts-group:${group.groupKey}`;
    const groupBusy = props.busyKeys.has(groupActionKey);
    const anyEntryBusy =
      groupBusy || group.entries.some((entry) => props.busyKeys.has(`ts:${entry.id}`));
    const rejectOpen = openRejectKey === groupActionKey;
    const rejectError = rejectErrorByKey[groupActionKey] ?? null;
    const memberName =
      group.userDisplayName ?? t('teamwork.managerApprovals.timesheet.unknownMember');
    const billableSummary =
      group.billableTotal !== '0'
        ? formatMoney(group.billableTotal, group.currency, props.locale)
        : null;

    return (
      <View
        key={group.groupKey}
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>{memberName}</Text>
            <Text style={[styles.meta, { color: palette.muted }]}>{group.projectName}</Text>
          </View>
          <Badge
            label={t('teamwork.managerApprovals.timesheet.groupCountBadge', {
              count: String(group.entries.length),
              hours: formatMinutesAsHoursText(group.totalMinutes),
            })}
            tone="info"
          />
        </View>

        {billableSummary ? (
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.managerApprovals.timesheet.groupBillableTotal', {
              amount: billableSummary,
            })}
          </Text>
        ) : null}

        {group.entries.length > 1 ? (
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                groupBusy
                  ? t('teamwork.managerApprovals.working')
                  : t('teamwork.managerApprovals.timesheet.approveGroup', {
                      count: String(group.approvableEntryIds.length),
                    })
              }
              accessibilityLabel={t('teamwork.managerApprovals.timesheet.approveGroupA11y', {
                member: memberName,
                count: String(group.approvableEntryIds.length),
              })}
              busy={groupBusy}
              disabled={
                props.isOfflineOrReadOnly || anyEntryBusy || group.approvableEntryIds.length === 0
              }
              onPress={() => confirmApproveTimesheetGroup(group, groupActionKey)}
            />
            <SecondaryButton
              label={
                rejectOpen
                  ? t('teamwork.managerApprovals.cancel')
                  : t('teamwork.managerApprovals.timesheet.rejectGroup')
              }
              accessibilityLabel={t('teamwork.managerApprovals.timesheet.rejectGroupA11y', {
                member: memberName,
              })}
              expanded={rejectOpen}
              disabled={props.isOfflineOrReadOnly || anyEntryBusy}
              onPress={() => toggleRejectComposer(groupActionKey)}
            />
          </View>
        ) : null}

        {rejectOpen ? (
          <View style={{ gap: 8 }}>
            <TextInput
              value={rejectDraftByKey[groupActionKey] ?? ''}
              onChangeText={(val) => {
                setRejectDraftByKey((prev) => ({ ...prev, [groupActionKey]: val }));
                if (rejectError) {
                  setRejectErrorByKey((prev) => ({ ...prev, [groupActionKey]: null }));
                }
              }}
              placeholder={t('teamwork.managerApprovals.timesheet.rejectReasonPlaceholder')}
              placeholderTextColor={palette.muted}
              accessibilityLabel={t('teamwork.managerApprovals.timesheet.rejectReasonA11y')}
              maxLength={MAX_TIMESHEET_REJECTION_NOTE_LEN}
              multiline
              editable={!props.isOfflineOrReadOnly && !anyEntryBusy}
              style={{
                minHeight: 56,
                borderWidth: 1,
                borderColor: rejectError ? palette.danger : palette.border,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: palette.text,
                backgroundColor: palette.background,
                fontSize: 14,
              }}
            />
            {rejectError ? <Body tone="danger">{rejectError}</Body> : null}
            <View style={styles.actionsRow}>
              <DangerButton
                label={t('teamwork.managerApprovals.timesheet.confirmRejectGroup', {
                  count: String(group.entries.length),
                })}
                busy={groupBusy}
                disabled={props.isOfflineOrReadOnly || anyEntryBusy}
                onPress={() => void submitTimesheetReject(group.entryIds, groupActionKey)}
              />
            </View>
          </View>
        ) : null}

        {group.entries.map((entry) => renderTimesheetEntry(entry, anyEntryBusy))}
      </View>
    );
  }

  function renderExpenseCard(expense: CachedManagerApprovalExpense) {
    const busy = props.busyKeys.has(`exp:${expense.id}`);
    const formattedAmount = formatMoney(expense.amount, expense.currency, props.locale);
    const incurredLabel = formatDateShort(expense.incurredOn, props.locale);
    const fxError = fxErrorByExpenseId[expense.id] ?? null;
    const voucherRejectOpen = voucherRejectOpenId === expense.id;
    const voucherRejectError = voucherRejectErrorById[expense.id] ?? null;
    const pendingVoucher = expense.pendingInboxProposal;
    const voucherVndFormatted =
      pendingVoucher && pendingVoucher.total
        ? formatMoney(pendingVoucher.total, 'VND', props.locale)
        : null;
    const fxVoucherMissingVndTotal =
      Boolean(pendingVoucher) && expense.currency !== 'VND' && !voucherVndFormatted;
    const voucherApprovalBlocked = pendingVoucher?.canApprove === false;
    const voucherRejectBlocked = pendingVoucher?.canReject === false;

    return (
      <View
        key={expense.id}
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>{expense.title}</Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {expense.projectName}
              {expense.vendorName ? ` | ${expense.vendorName}` : ''}
            </Text>
          </View>
          <Text style={[styles.cardTitle, { color: palette.text }]}>{formattedAmount}</Text>
        </View>

        <View style={styles.actionsRow}>
          <Badge label={t(expenseCategoryLabelKey(expense.category))} tone="info" />
          <Badge
            label={t(expenseLiveStatusLabelKey(expense.effectiveVoucherStatus))}
            tone={statusBadgeTone(expense.effectiveVoucherStatus)}
          />
          <Text style={[styles.meta, { color: palette.muted }]}>{incurredLabel}</Text>
        </View>

        {expense.proposalDecisionNote ? (
          <Body tone="warning">
            {t('teamwork.managerApprovals.expense.decisionNote', {
              note: expense.proposalDecisionNote,
            })}
          </Body>
        ) : null}

        {expense.note ? (
          <Text style={[styles.meta, { color: palette.muted }]}>{expense.note}</Text>
        ) : null}

        {expense.voucherHandoffStatus === 'none' ? (
          expense.financeEnabled ? (
            <View style={{ gap: 8 }}>
              {expense.currency !== 'VND' ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.managerApprovals.expense.fxRateLabel', {
                      currency: expense.currency,
                    })}
                  </Text>
                  <TextInput
                    value={fxRateByExpenseId[expense.id] ?? ''}
                    onChangeText={(val) => {
                      setFxRateByExpenseId((prev) => ({ ...prev, [expense.id]: val }));
                      if (fxError) {
                        setFxErrorByExpenseId((prev) => ({ ...prev, [expense.id]: null }));
                      }
                    }}
                    placeholder={t('teamwork.managerApprovals.expense.fxRatePlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('teamwork.managerApprovals.expense.fxRateA11y', {
                      currency: expense.currency,
                    })}
                    keyboardType="decimal-pad"
                    editable={!props.isOfflineOrReadOnly && !busy}
                    style={{
                      minHeight: 48,
                      borderWidth: 1,
                      borderColor: fxError ? palette.danger : palette.border,
                      borderRadius: 10,
                      paddingHorizontal: 12,
                      color: palette.text,
                      backgroundColor: palette.background,
                      fontSize: 15,
                    }}
                  />
                  {fxError ? <Body tone="danger">{fxError}</Body> : null}
                </View>
              ) : null}
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    busy
                      ? t('teamwork.managerApprovals.working')
                      : t('teamwork.managerApprovals.expense.proposeVoucher')
                  }
                  accessibilityLabel={t('teamwork.managerApprovals.expense.proposeVoucherA11y', {
                    title: expense.title,
                  })}
                  busy={busy}
                  disabled={props.isOfflineOrReadOnly || busy}
                  onPress={() => confirmProposeExpenseVoucher(expense)}
                />
              </View>
            </View>
          ) : (
            <Body tone="muted">{t('teamwork.managerApprovals.expense.financeOffHint')}</Body>
          )
        ) : (
          <View style={{ gap: 8 }}>
            {pendingVoucher ? (
              voucherVndFormatted ? (
                <Body tone="normal">
                  {t('teamwork.managerApprovals.expense.voucherSummaryVnd', {
                    revision: String(pendingVoucher.revision),
                    vndAmount: voucherVndFormatted,
                  })}
                </Body>
              ) : fxVoucherMissingVndTotal ? (
                <Body tone="warning">
                  {t('teamwork.managerApprovals.expense.voucherSummaryMissingTotal', {
                    revision: String(pendingVoucher.revision),
                  })}
                </Body>
              ) : null
            ) : null}

            {pendingVoucher && voucherApprovalBlocked ? (
              <Body tone="warning">
                {pendingVoucher.approveReason === 'four_eyes'
                  ? t('teamwork.managerApprovals.expense.voucherFourEyesHint')
                  : pendingVoucher.approveReason === 'not_eligible'
                    ? t('teamwork.managerApprovals.expense.voucherNotEligibleHint')
                    : t('teamwork.managerApprovals.expense.voucherCannotApproveHint')}
              </Body>
            ) : null}

            <View style={styles.actionsRow}>
              {expense.canResetProposal ? (
                <SecondaryButton
                  label={
                    busy
                      ? t('teamwork.managerApprovals.working')
                      : t('teamwork.managerApprovals.expense.resetProposal')
                  }
                  accessibilityLabel={t('teamwork.managerApprovals.expense.resetProposalA11y', {
                    title: expense.title,
                  })}
                  busy={busy}
                  disabled={props.isOfflineOrReadOnly || busy}
                  onPress={() => confirmResetExpenseProposal(expense)}
                />
              ) : null}

              {pendingVoucher ? (
                <>
                  <PrimaryButton
                    label={
                      busy
                        ? t('teamwork.managerApprovals.working')
                        : t('teamwork.managerApprovals.expense.approveVoucher')
                    }
                    accessibilityLabel={t('teamwork.managerApprovals.expense.approveVoucherA11y', {
                      title: expense.title,
                    })}
                    busy={busy}
                    disabled={
                      props.isOfflineOrReadOnly ||
                      busy ||
                      fxVoucherMissingVndTotal ||
                      voucherApprovalBlocked
                    }
                    onPress={() => props.onApproveExpenseVoucher(expense)}
                  />
                  <SecondaryButton
                    label={
                      voucherRejectOpen
                        ? t('teamwork.managerApprovals.cancel')
                        : t('teamwork.managerApprovals.expense.rejectVoucher')
                    }
                    accessibilityLabel={t('teamwork.managerApprovals.expense.rejectVoucherA11y', {
                      title: expense.title,
                    })}
                    expanded={voucherRejectOpen}
                    disabled={props.isOfflineOrReadOnly || busy || voucherRejectBlocked}
                    onPress={() => {
                      setVoucherRejectOpenId((prev) => (prev === expense.id ? null : expense.id));
                      setVoucherRejectErrorById((prev) => ({ ...prev, [expense.id]: null }));
                    }}
                  />
                </>
              ) : null}

              {props.onOpenApprovals ? (
                <LinkButton
                  label={t('teamwork.managerApprovals.openFullApprovals')}
                  accessibilityLabel={t('teamwork.managerApprovals.openFullApprovalsA11y')}
                  onPress={props.onOpenApprovals}
                />
              ) : null}
            </View>

            {voucherRejectOpen && expense.pendingInboxProposal && !voucherRejectBlocked ? (
              <View style={{ gap: 8 }}>
                <TextInput
                  value={voucherRejectDraftById[expense.id] ?? ''}
                  onChangeText={(val) => {
                    setVoucherRejectDraftById((prev) => ({ ...prev, [expense.id]: val }));
                    if (voucherRejectError) {
                      setVoucherRejectErrorById((prev) => ({ ...prev, [expense.id]: null }));
                    }
                  }}
                  placeholder={t('teamwork.managerApprovals.expense.rejectVoucherPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('teamwork.managerApprovals.expense.rejectVoucherReasonA11y')}
                  maxLength={MAX_AUTOMATION_DECISION_NOTE_LEN}
                  multiline
                  editable={!props.isOfflineOrReadOnly && !busy}
                  style={{
                    minHeight: 52,
                    borderWidth: 1,
                    borderColor: voucherRejectError ? palette.danger : palette.border,
                    borderRadius: 10,
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    color: palette.text,
                    backgroundColor: palette.background,
                    fontSize: 14,
                  }}
                />
                {voucherRejectError ? <Body tone="danger">{voucherRejectError}</Body> : null}
                <View style={styles.actionsRow}>
                  <DangerButton
                    label={t('teamwork.managerApprovals.expense.confirmRejectVoucher')}
                    busy={busy}
                    disabled={props.isOfflineOrReadOnly || busy}
                    onPress={() => void submitExpenseVoucherReject(expense)}
                  />
                </View>
              </View>
            ) : null}
          </View>
        )}
      </View>
    );
  }

  function renderAutomationCard(proposal: CachedAutomationProposal) {
    const busy = props.busyKeys.has(`auto:${proposal.id}`);
    const highImpact = automationProposalRequiresConfirmation(proposal.actionType);
    const noteOpen = autoNoteOpenId === proposal.id;
    const noteError = autoNoteErrorById[proposal.id] ?? null;
    const actionLabel = t(automationActionLabelKey(proposal.actionType));
    const hasExpandableFullText = Boolean(
      proposal.payloadFullText && proposal.payloadFullText !== proposal.payloadSummary,
    );
    const payloadVersionKey = `${proposal.id}:${proposal.updatedAt ?? proposal.createdAt}`;
    const isPayloadExpanded = expandedPayloadIds.has(payloadVersionKey);
    const requiresFullContentInspection = automationProposalRequiresFullReview(proposal.actionType);
    const blockedByTruncatedPayload =
      requiresFullContentInspection && (proposal.payloadTruncated || !proposal.payloadFullText);
    const blockedByUnexpandedReply =
      requiresFullContentInspection && hasExpandableFullText && !isPayloadExpanded;
    const displayedPayloadText =
      isPayloadExpanded && proposal.payloadFullText
        ? proposal.payloadFullText
        : proposal.payloadSummary;

    return (
      <View
        key={proposal.id}
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        {proposal.tainted ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.managerApprovals.automation.taintedBanner')}</Body>
          </Banner>
        ) : null}

        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {proposal.title ?? actionLabel}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {proposal.projectName}
              {proposal.taskKey ? ` | ${proposal.taskKey}` : ''}
              {proposal.taskTitle ? ` ${proposal.taskTitle}` : ''}
            </Text>
          </View>
        </View>

        <View style={styles.actionsRow}>
          <Badge label={actionLabel} tone={highImpact ? 'warn' : 'info'} />
          {highImpact ? (
            <Badge
              label={t('teamwork.managerApprovals.automation.highImpactBadge')}
              tone="danger"
            />
          ) : null}
          {proposal.ruleName ? <Badge label={proposal.ruleName} tone="info" /> : null}
        </View>

        {proposal.reason ? (
          <Text style={[styles.body, { color: palette.text }]}>{proposal.reason}</Text>
        ) : null}

        {displayedPayloadText ? (
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: palette.background,
              borderWidth: 1,
              borderColor: palette.border,
              gap: 8,
            }}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.managerApprovals.automation.payloadHeading')}
            </Text>
            <Text style={[styles.body, { color: palette.text }]}>{displayedPayloadText}</Text>
            {hasExpandableFullText ? (
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={
                    isPayloadExpanded
                      ? t('teamwork.managerApprovals.automation.hideFullPayload')
                      : t('teamwork.managerApprovals.automation.showFullPayload')
                  }
                  expanded={isPayloadExpanded}
                  onPress={() =>
                    setExpandedPayloadIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(payloadVersionKey)) {
                        next.delete(payloadVersionKey);
                      } else {
                        next.add(payloadVersionKey);
                      }
                      return next;
                    })
                  }
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {blockedByTruncatedPayload ? (
          <Body tone="warning">
            {t('teamwork.managerApprovals.automation.truncatedCannotApproveHint')}
          </Body>
        ) : blockedByUnexpandedReply ? (
          <Body tone="warning">
            {t('teamwork.managerApprovals.automation.expandBeforeApproveHint')}
          </Body>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.managerApprovals.automation.createdAt', {
            time: formatDateTimeShort(proposal.createdAt, props.locale),
          })}
        </Text>

        {noteOpen ? (
          <View style={{ gap: 6 }}>
            <TextInput
              value={autoNoteById[proposal.id] ?? ''}
              onChangeText={(val) => {
                setAutoNoteById((prev) => ({ ...prev, [proposal.id]: val }));
                if (noteError) {
                  setAutoNoteErrorById((prev) => ({ ...prev, [proposal.id]: null }));
                }
              }}
              placeholder={t('teamwork.managerApprovals.automation.notePlaceholder')}
              placeholderTextColor={palette.muted}
              accessibilityLabel={t('teamwork.managerApprovals.automation.noteA11y')}
              maxLength={MAX_AUTOMATION_DECISION_NOTE_LEN}
              multiline
              editable={!props.isOfflineOrReadOnly && !busy}
              style={{
                minHeight: 52,
                borderWidth: 1,
                borderColor: noteError ? palette.danger : palette.border,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                color: palette.text,
                backgroundColor: palette.background,
                fontSize: 14,
              }}
            />
            {noteError ? <Body tone="danger">{noteError}</Body> : null}
          </View>
        ) : null}

        <View style={styles.actionsRow}>
          <PrimaryButton
            label={
              busy
                ? t('teamwork.managerApprovals.working')
                : t('teamwork.managerApprovals.automation.approve')
            }
            accessibilityLabel={t('teamwork.managerApprovals.automation.approveA11y', {
              title: proposal.title ?? actionLabel,
            })}
            busy={busy}
            disabled={
              props.isOfflineOrReadOnly ||
              busy ||
              blockedByTruncatedPayload ||
              blockedByUnexpandedReply
            }
            onPress={() => handleApproveAutomationPress(proposal)}
          />
          <DangerButton
            label={t('teamwork.managerApprovals.automation.reject')}
            accessibilityLabel={t('teamwork.managerApprovals.automation.rejectA11y', {
              title: proposal.title ?? actionLabel,
            })}
            busy={busy}
            disabled={props.isOfflineOrReadOnly || busy}
            onPress={() => void handleRejectAutomationPress(proposal)}
          />
          <SecondaryButton
            label={
              noteOpen
                ? t('teamwork.managerApprovals.automation.hideNote')
                : t('teamwork.managerApprovals.automation.addNote')
            }
            expanded={noteOpen}
            disabled={props.isOfflineOrReadOnly || busy}
            onPress={() => setAutoNoteOpenId((prev) => (prev === proposal.id ? null : proposal.id))}
          />
        </View>
      </View>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl refreshing={props.refreshing} onRefresh={props.onRefresh} />
      }
    >
      {props.isOfflineOrReadOnly && props.snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.managerApprovals.offlineBanner', {
              time: formatDateTimeShort(new Date(props.snapshot.savedAt).toISOString(), props.locale),
            })}
          </Body>
        </Banner>
      ) : null}

      {props.snapshot?.truncated ? (
        <Banner tone="info">
          <Body>
            {t('teamwork.managerApprovals.truncatedBanner', {
              shown: String(MAX_APPROVAL_PROJECTS),
              total: String(props.snapshot.totalManageableProjects),
            })}
          </Body>
        </Banner>
      ) : null}

      {props.snapshot?.timesheetsTruncated ? (
        <Banner tone="info">
          <Body>
            {t('teamwork.managerApprovals.timesheetsTruncatedBanner', {
              limit: String(APPROVAL_TIME_SUMMARY_LIMIT * MAX_TIMESHEET_PAGES_PER_PROJECT),
            })}
          </Body>
        </Banner>
      ) : null}

      {props.snapshot?.expensesTruncated ? (
        <Banner tone="info">
          <Body>
            {t('teamwork.managerApprovals.expensesTruncatedBanner', {
              limit: String(APPROVAL_EXPENSES_LIST_LIMIT * MAX_EXPENSE_PAGES_PER_PROJECT),
            })}
          </Body>
        </Banner>
      ) : null}

      {props.snapshot && props.snapshot.partialFailureCount > 0 ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.managerApprovals.partialFailureBanner', {
              count: String(props.snapshot.partialFailureCount),
            })}
          </Body>
        </Banner>
      ) : null}

      {props.feedback ? (
        <Banner tone={props.feedback.tone}>
          <Body tone={props.feedback.tone === 'danger' ? 'danger' : props.feedback.tone === 'warn' ? 'warning' : 'normal'}>
            {props.feedback.text}
          </Body>
        </Banner>
      ) : null}

      {props.needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{t('teamwork.error.mfa')}</Body>
          {props.mfaFeedback ? <Body tone="warning">{props.mfaFeedback}</Body> : null}
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={props.verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
              busy={props.verifyingMfa}
              onPress={props.onVerifyMfa}
            />
          </View>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <ChoiceChip
          label={t('teamwork.managerApprovals.filter.all', { count: String(counts.total) })}
          selected={filter === 'all'}
          onPress={() => setFilter('all')}
        />
        <ChoiceChip
          label={t('teamwork.managerApprovals.filter.timesheets', {
            count: String(counts.timesheets),
          })}
          selected={filter === 'timesheets'}
          onPress={() => setFilter('timesheets')}
        />
        <ChoiceChip
          label={t('teamwork.managerApprovals.filter.expenses', {
            count: String(counts.expenses),
          })}
          selected={filter === 'expenses'}
          onPress={() => setFilter('expenses')}
        />
        <ChoiceChip
          label={t('teamwork.managerApprovals.filter.automations', {
            count: String(counts.automations),
          })}
          selected={filter === 'automations'}
          onPress={() => setFilter('automations')}
        />
      </View>

      {props.onOpenApprovals ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <View style={styles.row}>
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.managerApprovals.summaryCardTitle')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.managerApprovals.summaryCardBody')}
              </Text>
            </View>
          </View>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('teamwork.managerApprovals.openFullApprovals')}
              accessibilityLabel={t('teamwork.managerApprovals.openFullApprovalsA11y')}
              onPress={props.onOpenApprovals}
            />
          </View>
        </View>
      ) : null}

      {counts.total === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.managerApprovals.emptyTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.managerApprovals.emptyBody')}</Body>
        </View>
      ) : null}

      {showTimesheets ? (
        <View style={{ gap: 10 }}>
          <SectionHeading>
            {t('teamwork.managerApprovals.section.timesheets', {
              count: String(counts.timesheets),
            })}
          </SectionHeading>
          {counts.timesheets > 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.managerApprovals.timesheet.summaryLine', {
                hours: formatMinutesAsHoursText(totalTimesheetMinutes),
                totals:
                  timesheetTotalsByCurrency.length > 0
                    ? timesheetTotalsByCurrency
                        .map((bucket) => formatMoney(bucket.total, bucket.currency, props.locale))
                        .join(' | ')
                    : t('teamwork.managerApprovals.timesheet.noBillableAmount'),
              })}
            </Text>
          ) : null}
          {timesheetGroups.length === 0 ? (
            <Body tone="muted">{t('teamwork.managerApprovals.timesheet.empty')}</Body>
          ) : (
            timesheetGroups.map((group) => renderTimesheetGroup(group))
          )}
        </View>
      ) : null}

      {showExpenses ? (
        <View style={{ gap: 10 }}>
          <SectionHeading>
            {t('teamwork.managerApprovals.section.expenses', {
              count: String(counts.expenses),
            })}
          </SectionHeading>
          {expenseTotalsByCurrency.length > 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.managerApprovals.expense.summaryLine', {
                totals: expenseTotalsByCurrency
                  .map((bucket) => formatMoney(bucket.total, bucket.currency, props.locale))
                  .join(' | '),
              })}
            </Text>
          ) : null}
          {(props.snapshot?.expenses ?? []).length === 0 ? (
            <Body tone="muted">{t('teamwork.managerApprovals.expense.empty')}</Body>
          ) : (
            (props.snapshot?.expenses ?? []).map((expense) => renderExpenseCard(expense))
          )}
        </View>
      ) : null}

      {showAutomations ? (
        <View style={{ gap: 10 }}>
          <SectionHeading>
            {t('teamwork.managerApprovals.section.automations', {
              count: String(counts.automations),
            })}
          </SectionHeading>
          {(props.snapshot?.automations ?? []).length === 0 ? (
            <Body tone="muted">{t('teamwork.managerApprovals.automation.empty')}</Body>
          ) : (
            (props.snapshot?.automations ?? []).map((proposal) => renderAutomationCard(proposal))
          )}
        </View>
      ) : null}

      <Body tone="muted">{t('teamwork.managerApprovals.aiOffHint')}</Body>

      {props.snapshot && !props.isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.managerApprovals.cachedHint', {
            time: formatDateTimeShort(new Date(props.snapshot.savedAt).toISOString(), props.locale),
          })}
        </Text>
      ) : null}
    </ScrollView>
  );
}
