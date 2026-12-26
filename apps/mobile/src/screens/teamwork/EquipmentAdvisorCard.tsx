// SPDX-License-Identifier: AGPL-3.0-only
// Click-Only Metered @{gm} Equipment Overdue, Utilization & Idle Rental Cost Advisor Card
// for Mobile Project Equipment, Machinery & Shared Tool Check-Out / Return Log
// (Wave 44A Slice 1, issue #13005).
// Strictly click-only: NEVER auto-runs on mount, filter change, tab switch, item selection,
// scope switch, or pull-to-refresh. Strictly {gm} coworker attribution only: zero
// "Hỏi <coworker>" buttons, zero separate coworker chat drawers, zero coworker chat switchers.
// Previews full persisted proposal details before explicit human manager approval; applying
// a proposal only creates a follow-up task or equipment audit note (never auto-returns,
// auto-cancels, auto-retires assets, or auto-posts project expenses).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Clipboard, Share, Text, View } from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale, RandomBytesPort } from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { ScopedFieldOpsIdempotencyStore } from './field-ops-model.ts';
import {
  applyEquipmentProposalOnServer,
  buildEquipmentProposalSignature,
  createEquipmentActionLock,
  createEquipmentRequestFence,
  equipmentAdvisorAiStateLabelKey,
  equipmentAdvisorCategoryLabelKey,
  equipmentAdvisorCategoryTone,
  equipmentAdvisorPriorityLabelKey,
  equipmentAdvisorPriorityTone,
  equipmentAdvisorProposalKindLabelKey,
  equipmentAdvisorSeverityLabelKey,
  equipmentAdvisorSeverityTone,
  equipmentAdvisorVerdictLabelKey,
  equipmentAdvisorVerdictTone,
  formatEquipmentMoneyDisplay,
  runEquipmentAdvisorOnServer,
  sharedEquipmentIdempotencyStore,
  shouldRetainEquipmentIdempotencyKeyAfterError,
  type EquipmentAdvisorApiResult,
  type EquipmentAdvisorProposal,
  type EquipmentClient,
} from './equipment-model.ts';

export type EquipmentAdvisorScope = 'all' | 'selectedCheckout' | 'selectedAsset';

export interface EquipmentAdvisorCardProps {
  client: EquipmentClient;
  projectId: string;
  scopeKey: string;
  selectedCheckoutId: string | null;
  selectedAssetId: string | null;
  canUse: boolean;
  canManage: boolean;
  isArchived: boolean;
  isTemplate?: boolean;
  isOfflineOrReadOnly: boolean;
  locale: Locale;
  gmName?: string;
  crypto?: RandomBytesPort;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  sharePort?: SharePort;
  isScopeStillActive?: () => boolean;
  onNeedsMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onReload?: () => void;
}

export function EquipmentAdvisorCard(props: EquipmentAdvisorCardProps) {
  const {
    client,
    projectId,
    scopeKey,
    selectedCheckoutId,
    selectedAssetId,
    canUse,
    canManage,
    isArchived,
    isTemplate = false,
    isOfflineOrReadOnly,
    locale,
    gmName = DEFAULT_COWORKERS.gm,
    crypto = deviceCrypto,
    idempotencyStore = sharedEquipmentIdempotencyStore,
    sharePort: providedSharePort,
    isScopeStillActive,
    onNeedsMfa,
    onKernelError,
    onReload,
  } = props;

  const palette = usePalette();
  const defaultSharePort = useMemo(
    () =>
      createSharePort({
        ...(typeof Clipboard?.setString === 'function'
          ? { setClipboardString: (text: string) => Clipboard.setString(text) }
          : {}),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = providedSharePort ?? defaultSharePort;

  const [advisorScope, setAdvisorScope] = useState<EquipmentAdvisorScope>('all');
  const [result, setResult] = useState<EquipmentAdvisorApiResult | null>(null);
  const [running, setRunning] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [appliedKeys, setAppliedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef({ scopeKey, projectId });
  activeScopeRef.current = { scopeKey, projectId };
  const fenceRef = useRef(createEquipmentRequestFence());
  const lockRef = useRef(createEquipmentActionLock());
  const prevCheckoutIdRef = useRef<string | null>(selectedCheckoutId);
  const prevAssetIdRef = useRef<string | null>(selectedAssetId);
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const onNeedsMfaRef = useRef(onNeedsMfa);
  onNeedsMfaRef.current = onNeedsMfa;
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;

  useEffect(() => {
    mountedRef.current = true;
    const fence = fenceRef.current;
    return () => {
      mountedRef.current = false;
      fence.invalidate();
    };
  }, []);

  // Reset advisor cleanly on project/tenant switch (NEVER auto-runs).
  useEffect(() => {
    fenceRef.current.invalidate();
    setAdvisorScope('all');
    setResult(null);
    setRunning(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
    setAppliedKeys(new Set());
    setBusyProposalId(null);
  }, [projectId, scopeKey]);

  // Clear stale scoped results if selected checkout or asset changes (NEVER auto-runs).
  useEffect(() => {
    const checkoutChanged = prevCheckoutIdRef.current !== selectedCheckoutId;
    const assetChanged = prevAssetIdRef.current !== selectedAssetId;
    prevCheckoutIdRef.current = selectedCheckoutId;
    prevAssetIdRef.current = selectedAssetId;

    if (advisorScope === 'selectedCheckout' && checkoutChanged) {
      if (!selectedCheckoutId) setAdvisorScope('all');
      fenceRef.current.invalidate();
      setResult(null);
      setRunning(false);
      setAdvisorError(null);
      setActionNotice(null);
      setActionError(null);
      setBusyProposalId(null);
    } else if (advisorScope === 'selectedAsset' && assetChanged) {
      if (!selectedAssetId) setAdvisorScope('all');
      fenceRef.current.invalidate();
      setResult(null);
      setRunning(false);
      setAdvisorError(null);
      setActionNotice(null);
      setActionError(null);
      setBusyProposalId(null);
    }
  }, [selectedCheckoutId, selectedAssetId, advisorScope]);

  const canStillApply = useCallback(
    () => mountedRef.current && (isScopeStillActiveRef.current?.() ?? true),
    [],
  );

  const formattedRentalBurn = useMemo(() => {
    if (!result || result.stats.rentalBurnRedacted) return null;
    const parts: string[] = [];
    for (const row of result.stats.accruedRentalBurnByCurrency) {
      const formatted = formatEquipmentMoneyDisplay(row.accruedAmount, row.currency, locale);
      if (formatted) parts.push(formatted);
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [result, locale]);

  // Strict RBAC guard: viewers never see or invoke the equipment advisor.
  if (!canUse) {
    return null;
  }

  const effectiveCheckoutId = advisorScope === 'selectedCheckout' ? selectedCheckoutId : null;
  const effectiveAssetId = advisorScope === 'selectedAsset' ? selectedAssetId : null;
  const isReadOnlyLifecycle = isArchived || isTemplate;
  const isApplyDisabled = isReadOnlyLifecycle || isOfflineOrReadOnly || !canManage;

  const handleScopeSwitch = (nextScope: EquipmentAdvisorScope) => {
    if (nextScope === advisorScope || running || busyProposalId !== null) return;
    fenceRef.current.invalidate();
    setAdvisorScope(nextScope);
    setResult(null);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  };

  // Click-only invocation: NEVER called from useEffect.
  const handleRunAdvisor = async () => {
    if (isOfflineOrReadOnly) {
      setAdvisorError(t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    const lockKey = `equipment-advisor:run:${advisorScope}:${effectiveCheckoutId ?? ''}:${effectiveAssetId ?? ''}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;
    const token = fenceRef.current.next(`${scopeKey}|${advisorScope}`, projectId);
    setRunning(true);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);

    try {
      const outcome = await runEquipmentAdvisorOnServer({
        client,
        projectId,
        ...(effectiveCheckoutId ? { checkoutId: effectiveCheckoutId } : {}),
        ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
        locale,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !fenceRef.current.isCurrent(token)) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          onNeedsMfaRef.current?.();
          setAdvisorError(t('stepUp.kernel'));
        } else if (outcome.kind === 'offline') {
          setAdvisorError(t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setAdvisorError(t('teamwork.equipment.error.restricted'));
        } else {
          setAdvisorError(outcome.message?.trim() || t('teamwork.equipment.error.generic'));
        }
        return;
      }
      setResult(outcome.value);
      setAdvisorError(null);
    } finally {
      lockRef.current.release(lockKey);
      if (canStillApply() && fenceRef.current.isCurrent(token)) {
        setRunning(false);
      }
    }
  };

  const executeApplyProposal = async (proposal: EquipmentAdvisorProposal) => {
    if (isApplyDisabled) return;
    const sig = buildEquipmentProposalSignature(proposal);
    if (appliedKeys.has(sig)) return;
    const lockKey = `equipment-advisor:apply:${sig}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;

    const targetScopeKey = scopeKey;
    const targetProjectId = projectId;
    const idemScope = `${targetScopeKey}|${targetProjectId}`;
    const slotKey = `equipment-proposal:${sig}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScope, slotKey, sig, crypto);
    setBusyProposalId(proposal.id);
    setActionError(null);
    setActionNotice(null);

    const isSameContext = () =>
      canStillApply() &&
      activeScopeRef.current.scopeKey === targetScopeKey &&
      activeScopeRef.current.projectId === targetProjectId;

    try {
      const outcome = await applyEquipmentProposalOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        proposal,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScope, slotKey);
      }
      if (!isSameContext()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          onNeedsMfaRef.current?.();
          setActionError(t('stepUp.kernel'));
        } else if (outcome.kind === 'offline') {
          setActionError(t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setActionError(t('teamwork.equipment.error.restricted'));
        } else {
          setActionError(outcome.message?.trim() || t('teamwork.equipment.error.generic'));
        }
        return;
      }
      setAppliedKeys((prev) => {
        const next = new Set(prev);
        next.add(sig);
        return next;
      });
      setActionNotice(
        outcome.value.kind === 'create_equipment_audit_note'
          ? t('teamwork.equipment.vy.proposalAppliedNoteFeedback', { gm: gmName })
          : t('teamwork.equipment.vy.proposalAppliedTaskFeedback', { gm: gmName }),
      );
      onReloadRef.current?.();
    } finally {
      lockRef.current.release(lockKey);
      if (isSameContext()) {
        setBusyProposalId(null);
      }
    }
  };

  const confirmApplyProposal = (proposal: EquipmentAdvisorProposal) => {
    if (isApplyDisabled) {
      setActionError(
        isReadOnlyLifecycle
          ? t('teamwork.equipment.vy.archivedApplyDisabled')
          : !canManage
            ? t('teamwork.equipment.vy.memberReadOnlyHint', { gm: gmName })
            : t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }),
      );
      return;
    }
    const kindLabel = t(equipmentAdvisorProposalKindLabelKey(proposal.kind));
    const priorityLabel = t(equipmentAdvisorPriorityLabelKey(proposal.priority));

    Alert.alert(
      t('teamwork.equipment.vy.applyConfirmTitle', { gm: gmName }),
      t('teamwork.equipment.vy.applyConfirmBody', {
        kind: kindLabel,
        title: proposal.title,
        priority: priorityLabel,
        description: proposal.description,
      }),
      [
        { text: t('teamwork.equipment.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.equipment.vy.applyConfirmProceed'),
          onPress: () => void executeApplyProposal(proposal),
        },
      ],
    );
  };

  const handleCopyChecklist = async () => {
    const text = result?.auditChecklistDraft?.trim();
    if (!text) return;
    setActionError(null);
    try {
      const copied = await sharePort.copyText(text);
      if (copied) {
        setActionNotice(t('teamwork.equipment.vy.copiedChecklistToast'));
      } else {
        setActionError(t('teamwork.equipment.vy.copyChecklistFailed'));
      }
    } catch {
      setActionError(t('teamwork.equipment.vy.copyChecklistFailed'));
    }
  };

  const aiStateNoticeKey = result ? equipmentAdvisorAiStateLabelKey(result.aiState) : null;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.equipment.vy.heading', { gm: gmName })}</SectionHeading>
        {result ? (
          <View style={styles.actionsRow}>
            <Badge
              label={t(equipmentAdvisorVerdictLabelKey(result.verdict))}
              tone={equipmentAdvisorVerdictTone(result.verdict)}
            />
            <Badge
              label={
                result.mode === 'ai'
                  ? t('teamwork.equipment.vy.badgeAi', { gm: gmName })
                  : t('teamwork.equipment.vy.badgeDeterministic')
              }
              tone={result.mode === 'ai' ? 'info' : 'warn'}
            />
          </View>
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.equipment.vy.subtitle')}</Body>

      {selectedCheckoutId || selectedAssetId ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.equipment.vy.scopeAll')}
            selected={advisorScope === 'all'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('all')}
          />
          {selectedCheckoutId ? (
            <ChoiceChip
              label={t('teamwork.equipment.vy.scopeSelectedCheckout')}
              selected={advisorScope === 'selectedCheckout'}
              disabled={running || busyProposalId !== null}
              onPress={() => handleScopeSwitch('selectedCheckout')}
            />
          ) : null}
          {selectedAssetId ? (
            <ChoiceChip
              label={t('teamwork.equipment.vy.scopeSelectedAsset')}
              selected={advisorScope === 'selectedAsset'}
              disabled={running || busyProposalId !== null}
              onPress={() => handleScopeSwitch('selectedAsset')}
            />
          ) : null}
        </View>
      ) : null}

      <PrimaryButton
        label={
          running
            ? t('teamwork.equipment.vy.running')
            : result
              ? t('teamwork.equipment.vy.refreshBtn', { gm: gmName })
              : t('teamwork.equipment.vy.runBtn', { gm: gmName })
        }
        busy={running}
        disabled={running || busyProposalId !== null || isOfflineOrReadOnly}
        onPress={() => void handleRunAdvisor()}
      />

      {!result && !running && !advisorError ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.equipment.vy.idleHint', { gm: gmName })}
        </Text>
      ) : null}

      {running ? <ActivityIndicator color={palette.primary} /> : null}

      {advisorError ? (
        <Banner tone="danger">
          <Body tone="danger">{advisorError}</Body>
        </Banner>
      ) : null}

      {actionError ? (
        <Banner tone="danger">
          <Body tone="danger">{actionError}</Body>
        </Banner>
      ) : null}

      {actionNotice ? (
        <Banner tone="info">
          <Body>{actionNotice}</Body>
        </Banner>
      ) : null}

      {result && !running ? (
        <View style={{ gap: 10 }}>
          <Banner tone="info">
            <Body tone="muted">
              {t('teamwork.equipment.vy.humanApprovalNotice', { gm: gmName })}
            </Body>
          </Banner>

          {aiStateNoticeKey ? (
            <Banner tone="warn">
              <Body tone="warning">{t(aiStateNoticeKey)}</Body>
            </Banner>
          ) : null}

          {result.stats.rentalBurnRedacted ? (
            <Banner tone="info">
              <Body tone="muted">{t('teamwork.equipment.vy.rentalRedactedNotice')}</Body>
            </Banner>
          ) : null}

          {result.notice ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{result.notice}</Text>
          ) : null}

          {result.verifiedCategories.length > 0 ? (
            <View style={styles.actionsRow}>
              {result.verifiedCategories.map((cat) => (
                <Badge
                  key={cat}
                  label={t(equipmentAdvisorCategoryLabelKey(cat))}
                  tone={equipmentAdvisorCategoryTone(cat)}
                />
              ))}
            </View>
          ) : null}

          <Body>{result.summary}</Body>

          <View
            style={[
              styles.card,
              { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.equipment.vy.statsActiveOverdue', {
                active: String(result.stats.activeCheckouts),
                overdue: String(result.stats.overdueCheckouts),
                missingPhotos: String(result.stats.missingPhotoCount),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('teamwork.equipment.vy.statsRentalBurn', {
                value: result.stats.rentalBurnRedacted
                  ? t('teamwork.equipment.vy.statsRentalBurnRestricted')
                  : (formattedRentalBurn ?? t('teamwork.equipment.vy.statsRentalBurnZero')),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.equipment.vy.statsExtra', {
                damaged: String(result.stats.damagedOrLostCount),
                unrecorded: String(result.stats.unrecordedRentalExpenseCount),
                maintenance: String(result.stats.longMaintenanceAssetCount),
              })}
            </Text>
          </View>

          {result.highlights.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.equipment.vy.highlightsHeading')}
              </Text>
              {result.highlights.map((item, idx) => (
                <Text key={idx} style={[styles.meta, { color: palette.muted }]}>
                  {`• ${item}`}
                </Text>
              ))}
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.equipment.vy.findingsHeading', {
                count: String(result.findings.length),
              })}
            </Text>
            {result.findings.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.vy.findingsEmpty')}
              </Text>
            ) : (
              result.findings.map((finding) => (
                <View
                  key={finding.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(equipmentAdvisorSeverityLabelKey(finding.severity))}
                      tone={equipmentAdvisorSeverityTone(finding.severity)}
                    />
                    <Badge
                      label={t(equipmentAdvisorCategoryLabelKey(finding.category))}
                      tone={equipmentAdvisorCategoryTone(finding.category)}
                    />
                    {finding.checkoutNumber ? (
                      <Badge label={finding.checkoutNumber} tone="info" />
                    ) : null}
                    {finding.assetCode ? (
                      <Badge label={finding.assetCode} tone="info" />
                    ) : null}
                  </View>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {finding.title}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>{finding.detail}</Text>
                </View>
              ))
            )}
          </View>

          {result.auditChecklistDraft.trim() ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.equipment.vy.checklistHeading')}
              </Text>
              <Text style={[styles.meta, { color: palette.text }]}>
                {result.auditChecklistDraft}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.vy.checklistNoAutoSend')}
              </Text>
              <SecondaryButton
                label={t('teamwork.equipment.vy.copyChecklistBtn')}
                onPress={() => void handleCopyChecklist()}
              />
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.equipment.vy.proposalsHeading', {
                count: String(result.proposals.length),
              })}
            </Text>
            {!canManage && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.vy.memberReadOnlyHint', { gm: gmName })}
              </Text>
            ) : null}
            {canManage && isReadOnlyLifecycle && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.vy.archivedApplyDisabled')}
              </Text>
            ) : null}
            {result.proposals.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.vy.proposalsEmpty')}
              </Text>
            ) : (
              result.proposals.map((proposal) => {
                const sig = buildEquipmentProposalSignature(proposal);
                const applied = appliedKeys.has(sig);
                const isThisBusy = busyProposalId === proposal.id;
                const targetParts = [proposal.checkoutNumber, proposal.assetCode].filter(
                  (part): part is string => Boolean(part && part.trim()),
                );
                const targetLabel = targetParts.join(' · ');

                return (
                  <View
                    key={proposal.id}
                    style={[
                      styles.card,
                      {
                        backgroundColor: palette.background,
                        borderColor: palette.border,
                        padding: 12,
                      },
                    ]}
                  >
                    <View style={styles.actionsRow}>
                      <Badge
                        label={t(equipmentAdvisorPriorityLabelKey(proposal.priority))}
                        tone={equipmentAdvisorPriorityTone(proposal.priority)}
                      />
                      <Badge
                        label={t(equipmentAdvisorProposalKindLabelKey(proposal.kind))}
                        tone="info"
                      />
                      {proposal.checkoutNumber ? (
                        <Badge label={proposal.checkoutNumber} tone="info" />
                      ) : null}
                      {proposal.assetCode ? (
                        <Badge label={proposal.assetCode} tone="info" />
                      ) : null}
                    </View>

                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                      {t('teamwork.equipment.vy.proposalPreviewHeading')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.equipment.vy.proposalFieldTitle', {
                        value: proposal.title,
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.equipment.vy.proposalFieldPriority', {
                        value: t(equipmentAdvisorPriorityLabelKey(proposal.priority)),
                      })}
                    </Text>
                    {targetLabel ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('teamwork.equipment.vy.proposalFieldTarget', {
                          value: targetLabel,
                        })}
                      </Text>
                    ) : null}
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.equipment.vy.proposalFieldDescription', {
                        value: proposal.description,
                      })}
                    </Text>
                    {proposal.rationale ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {proposal.rationale}
                      </Text>
                    ) : null}

                    {canManage ? (
                      applied ? (
                        <Badge
                          label={
                            proposal.kind === 'create_equipment_audit_note'
                              ? t('teamwork.equipment.vy.proposalAppliedNoteBadge')
                              : t('teamwork.equipment.vy.proposalAppliedTaskBadge')
                          }
                          tone="success"
                        />
                      ) : (
                        <SecondaryButton
                          label={
                            proposal.kind === 'create_equipment_audit_note'
                              ? t('teamwork.equipment.vy.applyNoteBtn')
                              : t('teamwork.equipment.vy.applyTaskBtn')
                          }
                          busy={isThisBusy}
                          disabled={isApplyDisabled || busyProposalId !== null}
                          onPress={() => confirmApplyProposal(proposal)}
                        />
                      )
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}
