// SPDX-License-Identifier: AGPL-3.0-only
// Click-Only Metered @{gm} Material Waste & BOQ Audit Advisor Card for Mobile Material Receipts
// (Wave 42A Slice 1, issue #12625).
// Strictly click-only: NEVER auto-runs on mount, filter change, receipt switch, scope switch, or
// pull-to-refresh. Strictly {gm} coworker attribution only: zero "Hỏi <coworker>" buttons, zero
// separate coworker chat drawers, zero coworker chat switchers. Applying a proposal only creates
// a verification task or internal audit note after explicit manager confirmation and never
// approves/rejects receipts or posts expenses.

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
import { formatMoney, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { ScopedFieldOpsIdempotencyStore } from './field-ops-model.ts';
import {
  applyProjectMaterialReceiptProposalOnServer,
  buildMaterialReceiptProposalSignature,
  createMaterialReceiptsActionLock,
  createMaterialReceiptsRequestFence,
  materialAdvisorAiStateLabelKey,
  materialAdvisorFlagLabelKey,
  materialAdvisorFlagTone,
  materialAdvisorPriorityLabelKey,
  materialAdvisorPriorityTone,
  materialAdvisorProposalKindLabelKey,
  materialAdvisorSeverityLabelKey,
  materialAdvisorSeverityTone,
  runProjectMaterialReceiptsAdvisorOnServer,
  sharedMaterialReceiptsIdempotencyStore,
  shouldRetainMaterialIdempotencyKeyAfterError,
  type MaterialReceiptAdvisorApiResult,
  type MaterialReceiptAdvisorProposal,
  type MaterialReceiptDetailApiResult,
  type MaterialsClient,
} from './materials-model.ts';

export type MaterialReceiptsAdvisorScope = 'all' | 'selected';

export interface MaterialReceiptsAdvisorCardProps {
  client: MaterialsClient;
  projectId: string;
  scopeKey: string;
  selectedDetail: MaterialReceiptDetailApiResult | null;
  canManage: boolean;
  isArchived: boolean;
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

export function MaterialReceiptsAdvisorCard(props: MaterialReceiptsAdvisorCardProps) {
  const {
    client,
    projectId,
    scopeKey,
    selectedDetail,
    canManage,
    isArchived,
    isOfflineOrReadOnly,
    locale,
    gmName = DEFAULT_COWORKERS.gm,
    crypto = deviceCrypto,
    idempotencyStore = sharedMaterialReceiptsIdempotencyStore,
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
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = providedSharePort ?? defaultSharePort;

  const selectedReceiptId = selectedDetail?.receipt?.id ?? null;

  const [advisorScope, setAdvisorScope] = useState<MaterialReceiptsAdvisorScope>('all');
  const [result, setResult] = useState<MaterialReceiptAdvisorApiResult | null>(null);
  const [running, setRunning] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [appliedKeys, setAppliedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef({ scopeKey, projectId });
  activeScopeRef.current = { scopeKey, projectId };
  const fenceRef = useRef(createMaterialReceiptsRequestFence());
  const lockRef = useRef(createMaterialReceiptsActionLock());
  const prevSelectedIdRef = useRef<string | null>(selectedReceiptId);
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

  // If selected receipt changes while scoped to 'selected', clear stale results without auto-running.
  useEffect(() => {
    if (prevSelectedIdRef.current === selectedReceiptId) return;
    prevSelectedIdRef.current = selectedReceiptId;
    if (advisorScope !== 'selected') return;
    if (!selectedReceiptId) {
      setAdvisorScope('all');
    }
    fenceRef.current.invalidate();
    setResult(null);
    setRunning(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
    setBusyProposalId(null);
  }, [selectedReceiptId, advisorScope]);

  const canStillApply = useCallback(
    () => mountedRef.current && (isScopeStillActiveRef.current?.() ?? true),
    [],
  );

  // Strict RBAC guard: non-managers never see or invoke the material audit advisor.
  if (!canManage) {
    return null;
  }

  const effectiveReceiptId = advisorScope === 'selected' ? selectedReceiptId : null;
  const isApplyDisabled = isArchived || isOfflineOrReadOnly || !canManage;

  const handleScopeSwitch = (nextScope: MaterialReceiptsAdvisorScope) => {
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
      setAdvisorError(t('teamwork.materials.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    const lockKey = `advisor:run:${advisorScope}:${effectiveReceiptId ?? 'all'}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;
    const token = fenceRef.current.next(`${scopeKey}|${advisorScope}`, projectId);
    setRunning(true);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);

    try {
      const outcome = await runProjectMaterialReceiptsAdvisorOnServer({
        client,
        projectId,
        ...(effectiveReceiptId ? { receiptId: effectiveReceiptId } : {}),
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
          setAdvisorError(t('teamwork.materials.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setAdvisorError(t('teamwork.materials.restrictedBanner'));
        } else {
          setAdvisorError(outcome.message?.trim() || t('teamwork.materials.error.generic'));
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

  const executeApplyProposal = async (proposal: MaterialReceiptAdvisorProposal) => {
    if (isApplyDisabled) return;
    const sig = buildMaterialReceiptProposalSignature(proposal);
    if (appliedKeys.has(sig)) return;
    const lockKey = `advisor:apply:${sig}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;

    const targetScopeKey = scopeKey;
    const targetProjectId = projectId;
    const idemScope = `${targetScopeKey}|${targetProjectId}`;
    const slotKey = `proposal:${sig}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScope, slotKey, sig, crypto);
    setBusyProposalId(proposal.id);
    setActionError(null);
    setActionNotice(null);

    const isSameContext = () =>
      canStillApply() &&
      activeScopeRef.current.scopeKey === targetScopeKey &&
      activeScopeRef.current.projectId === targetProjectId;

    try {
      const outcome = await applyProjectMaterialReceiptProposalOnServer({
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
        !shouldRetainMaterialIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScope, slotKey);
      }
      if (!isSameContext()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          onNeedsMfaRef.current?.();
          setActionError(t('stepUp.kernel'));
        } else if (outcome.kind === 'offline') {
          setActionError(t('teamwork.materials.offlineWriteBlocked', { gm: gmName }));
        } else {
          setActionError(outcome.message?.trim() || t('teamwork.materials.error.generic'));
        }
        return;
      }
      setAppliedKeys((prev) => {
        const next = new Set(prev);
        next.add(sig);
        return next;
      });
      setActionNotice(
        outcome.value.kind === 'create_audit_note'
          ? t('teamwork.materials.vy.proposalAppliedNoteFeedback', { gm: gmName })
          : t('teamwork.materials.vy.proposalAppliedTaskFeedback', { gm: gmName }),
      );
      onReloadRef.current?.();
    } finally {
      lockRef.current.release(lockKey);
      if (isSameContext()) {
        setBusyProposalId(null);
      }
    }
  };

  const confirmApplyProposal = (proposal: MaterialReceiptAdvisorProposal) => {
    if (isApplyDisabled) {
      setActionError(
        isArchived
          ? t('teamwork.materials.vy.archivedApplyDisabled')
          : t('teamwork.materials.offlineWriteBlocked', { gm: gmName }),
      );
      return;
    }
    Alert.alert(
      t('teamwork.materials.vy.applyConfirmTitle', { gm: gmName }),
      proposal.kind === 'create_audit_note'
        ? t('teamwork.materials.vy.applyConfirmNoteBody', { title: proposal.title })
        : t('teamwork.materials.vy.applyConfirmTaskBody', { title: proposal.title }),
      [
        { text: t('teamwork.materials.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.materials.vy.applyConfirmProceed'),
          onPress: () => void executeApplyProposal(proposal),
        },
      ],
    );
  };

  const handleCopyChecklist = async () => {
    const text = result?.clarificationChecklistDraft?.trim();
    if (!text) return;
    setActionError(null);
    try {
      const copied = await sharePort.copyText(text);
      if (copied) {
        setActionNotice(t('teamwork.materials.vy.copiedChecklistToast'));
      } else {
        setActionError(t('teamwork.materials.vy.copyChecklistFailed'));
      }
    } catch {
      setActionError(t('teamwork.materials.vy.copyChecklistFailed'));
    }
  };

  const aiStateNoticeKey = result ? materialAdvisorAiStateLabelKey(result.aiState) : null;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.materials.vy.heading', { gm: gmName })}</SectionHeading>
        {result ? (
          <Badge
            label={
              result.mode === 'ai'
                ? t('teamwork.materials.vy.badgeAi', { gm: gmName })
                : t('teamwork.materials.vy.badgeDeterministic')
            }
            tone={result.mode === 'ai' ? 'info' : 'warn'}
          />
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.materials.vy.subtitle')}</Body>

      {selectedReceiptId ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.materials.vy.scopeAll')}
            selected={advisorScope === 'all'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('all')}
          />
          <ChoiceChip
            label={t('teamwork.materials.vy.scopeSelected')}
            selected={advisorScope === 'selected'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('selected')}
          />
        </View>
      ) : null}

      <PrimaryButton
        label={
          running
            ? t('teamwork.materials.vy.running')
            : result
              ? t('teamwork.materials.vy.refreshBtn', { gm: gmName })
              : t('teamwork.materials.vy.runBtn', { gm: gmName })
        }
        busy={running}
        disabled={running || busyProposalId !== null || isOfflineOrReadOnly}
        onPress={() => void handleRunAdvisor()}
      />

      {!result && !running && !advisorError ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.materials.vy.idleHint', { gm: gmName })}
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
              {t('teamwork.materials.vy.humanApprovalNotice', { gm: gmName })}
            </Body>
          </Banner>

          {aiStateNoticeKey ? (
            <Banner tone="warn">
              <Body tone="warning">{t(aiStateNoticeKey)}</Body>
            </Banner>
          ) : null}

          {result.notice ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{result.notice}</Text>
          ) : null}

          {result.verifiedFlagCodes.length > 0 ? (
            <View style={styles.actionsRow}>
              {result.verifiedFlagCodes.map((code) => (
                <Badge
                  key={code}
                  label={t(materialAdvisorFlagLabelKey(code))}
                  tone={materialAdvisorFlagTone(code)}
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
              {t('teamwork.materials.vy.statsLine', {
                receipts: String(result.stats.scannedReceiptCount),
                pending: String(result.stats.pendingReceiptCount),
                critical: String(result.stats.criticalCount),
                warn: String(result.stats.warnCount),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.materials.vy.statsMoneyLine', {
                pending: formatMoney(
                  result.stats.totalPendingSpend,
                  result.stats.currency,
                  locale,
                ),
                approved: formatMoney(
                  result.stats.totalApprovedSpend,
                  result.stats.currency,
                  locale,
                ),
              })}
            </Text>
          </View>

          {result.highlights.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.materials.vy.highlightsHeading')}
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
              {t('teamwork.materials.vy.findingsHeading', {
                count: String(result.findings.length),
              })}
            </Text>
            {result.findings.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.vy.findingsEmpty')}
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
                      label={t(materialAdvisorSeverityLabelKey(finding.severity))}
                      tone={materialAdvisorSeverityTone(finding.severity)}
                    />
                    {finding.receiptLabel ? (
                      <Badge label={finding.receiptLabel} tone="info" />
                    ) : null}
                    {finding.budgetLineCode ? (
                      <Badge label={finding.budgetLineCode} tone="info" />
                    ) : null}
                    <Badge
                      label={t(materialAdvisorFlagLabelKey(finding.flagCode))}
                      tone={materialAdvisorFlagTone(finding.flagCode)}
                    />
                  </View>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {finding.title}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>{finding.detail}</Text>
                  {finding.affectedAmount !== null ? (
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                      {formatMoney(finding.affectedAmount, result.stats.currency, locale)}
                    </Text>
                  ) : null}
                </View>
              ))
            )}
          </View>

          {result.clarificationChecklistDraft.trim() ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.materials.vy.checklistHeading')}
              </Text>
              <Text style={[styles.meta, { color: palette.text }]}>
                {result.clarificationChecklistDraft}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.vy.checklistNoAutoSend')}
              </Text>
              <SecondaryButton
                label={t('teamwork.materials.vy.copyChecklistBtn')}
                onPress={() => void handleCopyChecklist()}
              />
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.materials.vy.proposalsHeading', {
                count: String(result.proposals.length),
              })}
            </Text>
            {isArchived && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.vy.archivedApplyDisabled')}
              </Text>
            ) : null}
            {result.proposals.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.vy.proposalsEmpty')}
              </Text>
            ) : (
              result.proposals.map((proposal) => {
                const sig = buildMaterialReceiptProposalSignature(proposal);
                const applied = appliedKeys.has(sig);
                const isThisBusy = busyProposalId === proposal.id;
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
                        label={t(materialAdvisorPriorityLabelKey(proposal.priority))}
                        tone={materialAdvisorPriorityTone(proposal.priority)}
                      />
                      <Badge
                        label={t(materialAdvisorProposalKindLabelKey(proposal.kind))}
                        tone="info"
                      />
                      {proposal.receiptLabel ? (
                        <Badge label={proposal.receiptLabel} tone="info" />
                      ) : null}
                      {proposal.budgetLineCode ? (
                        <Badge label={proposal.budgetLineCode} tone="info" />
                      ) : null}
                    </View>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {proposal.title}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {proposal.description}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {proposal.rationale}
                    </Text>
                    {applied ? (
                      <Badge
                        label={t('teamwork.materials.vy.proposalAppliedBadge')}
                        tone="success"
                      />
                    ) : (
                      <SecondaryButton
                        label={
                          proposal.kind === 'create_audit_note'
                            ? t('teamwork.materials.vy.applyNoteBtn')
                            : t('teamwork.materials.vy.applyTaskBtn')
                        }
                        busy={isThisBusy}
                        disabled={isApplyDisabled || busyProposalId !== null}
                        onPress={() => confirmApplyProposal(proposal)}
                      />
                    )}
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
