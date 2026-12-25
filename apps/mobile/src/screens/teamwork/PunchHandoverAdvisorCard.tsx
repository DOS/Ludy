// SPDX-License-Identifier: AGPL-3.0-only
// Click-Only Metered @{gm} Handover Readiness & Snag Triage Advisor Card for Mobile
// Project Punch List & Client Handovers (Wave 43A Slice 1, issue #12882).
// Strictly click-only: NEVER auto-runs on mount, filter change, tab switch, item selection,
// scope switch, or pull-to-refresh. Strictly {gm} coworker attribution only: zero
// "Hỏi <coworker>" buttons, zero separate coworker chat drawers, zero coworker chat switchers.
// Previews full persisted proposal details (title, severity, priority, location, description)
// before explicit human manager approval; applying a proposal only creates a remediation task
// or draft punch item (never signs/voids handovers or verifies/deletes punch items).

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
  applyProjectPunchHandoverProposalOnServer,
  buildPunchHandoverProposalSignature,
  createPunchHandoverActionLock,
  createPunchHandoverRequestFence,
  punchAdvisorAiStateLabelKey,
  punchAdvisorFlagLabelKey,
  punchAdvisorFlagTone,
  punchAdvisorPriorityLabelKey,
  punchAdvisorPriorityTone,
  punchAdvisorProposalKindLabelKey,
  punchAdvisorSeverityLabelKey,
  punchAdvisorSeverityTone,
  punchAdvisorVerdictLabelKey,
  punchAdvisorVerdictTone,
  punchSeverityLabelKey,
  punchSeverityTone,
  runProjectPunchHandoverAdvisorOnServer,
  sharedPunchHandoverIdempotencyStore,
  shouldRetainPunchIdempotencyKeyAfterError,
  type PunchHandoverAdvisorApiResult,
  type PunchHandoverAdvisorProposal,
  type PunchHandoverClient,
} from './punch-handover-model.ts';

export type PunchHandoverAdvisorScope = 'all' | 'selectedPunch' | 'selectedHandover';

export interface PunchHandoverAdvisorCardProps {
  client: PunchHandoverClient;
  projectId: string;
  scopeKey: string;
  selectedPunchItemId: string | null;
  selectedHandoverId: string | null;
  canUse: boolean;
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

export function PunchHandoverAdvisorCard(props: PunchHandoverAdvisorCardProps) {
  const {
    client,
    projectId,
    scopeKey,
    selectedPunchItemId,
    selectedHandoverId,
    canUse,
    canManage,
    isArchived,
    isOfflineOrReadOnly,
    locale,
    gmName = DEFAULT_COWORKERS.gm,
    crypto = deviceCrypto,
    idempotencyStore = sharedPunchHandoverIdempotencyStore,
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

  const [advisorScope, setAdvisorScope] = useState<PunchHandoverAdvisorScope>('all');
  const [result, setResult] = useState<PunchHandoverAdvisorApiResult | null>(null);
  const [running, setRunning] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [appliedKeys, setAppliedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef({ scopeKey, projectId });
  activeScopeRef.current = { scopeKey, projectId };
  const fenceRef = useRef(createPunchHandoverRequestFence());
  const lockRef = useRef(createPunchHandoverActionLock());
  const prevPunchIdRef = useRef<string | null>(selectedPunchItemId);
  const prevHandoverIdRef = useRef<string | null>(selectedHandoverId);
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

  // Clear stale scoped results if selected punch item or handover changes (NEVER auto-runs).
  useEffect(() => {
    const punchChanged = prevPunchIdRef.current !== selectedPunchItemId;
    const handoverChanged = prevHandoverIdRef.current !== selectedHandoverId;
    prevPunchIdRef.current = selectedPunchItemId;
    prevHandoverIdRef.current = selectedHandoverId;

    if (advisorScope === 'selectedPunch' && punchChanged) {
      if (!selectedPunchItemId) setAdvisorScope('all');
      fenceRef.current.invalidate();
      setResult(null);
      setRunning(false);
      setAdvisorError(null);
      setActionNotice(null);
      setActionError(null);
      setBusyProposalId(null);
    } else if (advisorScope === 'selectedHandover' && handoverChanged) {
      if (!selectedHandoverId) setAdvisorScope('all');
      fenceRef.current.invalidate();
      setResult(null);
      setRunning(false);
      setAdvisorError(null);
      setActionNotice(null);
      setActionError(null);
      setBusyProposalId(null);
    }
  }, [selectedPunchItemId, selectedHandoverId, advisorScope]);

  const canStillApply = useCallback(
    () => mountedRef.current && (isScopeStillActiveRef.current?.() ?? true),
    [],
  );

  // Strict RBAC guard: viewers never see or invoke the handover readiness advisor.
  if (!canUse) {
    return null;
  }

  const effectivePunchId = advisorScope === 'selectedPunch' ? selectedPunchItemId : null;
  const effectiveHandoverId = advisorScope === 'selectedHandover' ? selectedHandoverId : null;
  const isApplyDisabled = isArchived || isOfflineOrReadOnly || !canManage;

  const handleScopeSwitch = (nextScope: PunchHandoverAdvisorScope) => {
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
      setAdvisorError(t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    const lockKey = `punch-advisor:run:${advisorScope}:${effectivePunchId ?? ''}:${effectiveHandoverId ?? ''}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;
    const token = fenceRef.current.next(`${scopeKey}|${advisorScope}`, projectId);
    setRunning(true);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);

    try {
      const outcome = await runProjectPunchHandoverAdvisorOnServer({
        client,
        projectId,
        ...(effectivePunchId ? { punchItemId: effectivePunchId } : {}),
        ...(effectiveHandoverId ? { handoverId: effectiveHandoverId } : {}),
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
          setAdvisorError(t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setAdvisorError(t('teamwork.punchHandover.error.restricted'));
        } else {
          setAdvisorError(outcome.message?.trim() || t('teamwork.punchHandover.error.generic'));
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

  const executeApplyProposal = async (proposal: PunchHandoverAdvisorProposal) => {
    if (isApplyDisabled) return;
    const sig = buildPunchHandoverProposalSignature(proposal);
    if (appliedKeys.has(sig)) return;
    const lockKey = `punch-advisor:apply:${sig}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;

    const targetScopeKey = scopeKey;
    const targetProjectId = projectId;
    const idemScope = `${targetScopeKey}|${targetProjectId}`;
    const slotKey = `punch-proposal:${sig}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScope, slotKey, sig, crypto);
    setBusyProposalId(proposal.id);
    setActionError(null);
    setActionNotice(null);

    const isSameContext = () =>
      canStillApply() &&
      activeScopeRef.current.scopeKey === targetScopeKey &&
      activeScopeRef.current.projectId === targetProjectId;

    try {
      const outcome = await applyProjectPunchHandoverProposalOnServer({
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
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScope, slotKey);
      }
      if (!isSameContext()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          onNeedsMfaRef.current?.();
          setActionError(t('stepUp.kernel'));
        } else if (outcome.kind === 'offline') {
          setActionError(t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setActionError(t('teamwork.punchHandover.error.restricted'));
        } else {
          setActionError(outcome.message?.trim() || t('teamwork.punchHandover.error.generic'));
        }
        return;
      }
      setAppliedKeys((prev) => {
        const next = new Set(prev);
        next.add(sig);
        return next;
      });
      setActionNotice(
        outcome.value.kind === 'add_punch_item_draft'
          ? t('teamwork.punchHandover.vy.proposalAppliedPunchFeedback', { gm: gmName })
          : t('teamwork.punchHandover.vy.proposalAppliedTaskFeedback', { gm: gmName }),
      );
      onReloadRef.current?.();
    } finally {
      lockRef.current.release(lockKey);
      if (isSameContext()) {
        setBusyProposalId(null);
      }
    }
  };

  const confirmApplyProposal = (proposal: PunchHandoverAdvisorProposal) => {
    if (isApplyDisabled) {
      setActionError(
        isArchived
          ? t('teamwork.punchHandover.vy.archivedApplyDisabled')
          : !canManage
            ? t('teamwork.punchHandover.vy.memberReadOnlyHint', { gm: gmName })
            : t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName }),
      );
      return;
    }
    const kindLabel = t(punchAdvisorProposalKindLabelKey(proposal.kind));
    const severityLabel = t(punchSeverityLabelKey(proposal.severity));
    const priorityLabel = t(punchAdvisorPriorityLabelKey(proposal.priority));
    const locationLabel =
      proposal.location.trim() || t('teamwork.punchHandover.vy.applyConfirmLocationNone');

    Alert.alert(
      t('teamwork.punchHandover.vy.applyConfirmTitle', { gm: gmName }),
      t('teamwork.punchHandover.vy.applyConfirmBody', {
        kind: kindLabel,
        title: proposal.title,
        severity: severityLabel,
        priority: priorityLabel,
        location: locationLabel,
        description: proposal.description,
      }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.vy.applyConfirmProceed'),
          onPress: () => void executeApplyProposal(proposal),
        },
      ],
    );
  };

  const handleCopyChecklist = async () => {
    const text = result?.handoverChecklistDraft?.trim();
    if (!text) return;
    setActionError(null);
    try {
      const copied = await sharePort.copyText(text);
      if (copied) {
        setActionNotice(t('teamwork.punchHandover.vy.copiedChecklistToast'));
      } else {
        setActionError(t('teamwork.punchHandover.vy.copyChecklistFailed'));
      }
    } catch {
      setActionError(t('teamwork.punchHandover.vy.copyChecklistFailed'));
    }
  };

  const aiStateNoticeKey = result ? punchAdvisorAiStateLabelKey(result.aiState) : null;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.punchHandover.vy.heading', { gm: gmName })}</SectionHeading>
        {result ? (
          <View style={styles.actionsRow}>
            <Badge
              label={t(punchAdvisorVerdictLabelKey(result.verdict))}
              tone={punchAdvisorVerdictTone(result.verdict)}
            />
            <Badge
              label={
                result.mode === 'ai'
                  ? t('teamwork.punchHandover.vy.badgeAi', { gm: gmName })
                  : t('teamwork.punchHandover.vy.badgeDeterministic')
              }
              tone={result.mode === 'ai' ? 'info' : 'warn'}
            />
          </View>
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.punchHandover.vy.subtitle')}</Body>

      {selectedPunchItemId || selectedHandoverId ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.punchHandover.vy.scopeAll')}
            selected={advisorScope === 'all'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('all')}
          />
          {selectedPunchItemId ? (
            <ChoiceChip
              label={t('teamwork.punchHandover.vy.scopeSelectedPunch')}
              selected={advisorScope === 'selectedPunch'}
              disabled={running || busyProposalId !== null}
              onPress={() => handleScopeSwitch('selectedPunch')}
            />
          ) : null}
          {selectedHandoverId ? (
            <ChoiceChip
              label={t('teamwork.punchHandover.vy.scopeSelectedHandover')}
              selected={advisorScope === 'selectedHandover'}
              disabled={running || busyProposalId !== null}
              onPress={() => handleScopeSwitch('selectedHandover')}
            />
          ) : null}
        </View>
      ) : null}

      <PrimaryButton
        label={
          running
            ? t('teamwork.punchHandover.vy.running')
            : result
              ? t('teamwork.punchHandover.vy.refreshBtn', { gm: gmName })
              : t('teamwork.punchHandover.vy.runBtn', { gm: gmName })
        }
        busy={running}
        disabled={running || busyProposalId !== null || isOfflineOrReadOnly}
        onPress={() => void handleRunAdvisor()}
      />

      {!result && !running && !advisorError ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.punchHandover.vy.idleHint', { gm: gmName })}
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
              {t('teamwork.punchHandover.vy.humanApprovalNotice', { gm: gmName })}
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
                  label={t(punchAdvisorFlagLabelKey(code))}
                  tone={punchAdvisorFlagTone(code)}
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
              {t('teamwork.punchHandover.vy.statsLine', {
                total: String(result.stats.totalPunchItems),
                critical: String(result.stats.openCriticalCount),
                missingPhotos: String(result.stats.missingVerificationPhotoCount),
                overdue: String(result.stats.overdueSnagCount),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.punchHandover.vy.statsHandoversLine', {
                total: String(result.stats.totalHandoverCount),
                ready: String(result.stats.unsignedReadyHandoverCount),
                signed: String(result.stats.signedHandoverCount),
              })}
            </Text>
          </View>

          {result.highlights.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.punchHandover.vy.highlightsHeading')}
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
              {t('teamwork.punchHandover.vy.findingsHeading', {
                count: String(result.findings.length),
              })}
            </Text>
            {result.findings.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.punchHandover.vy.findingsEmpty')}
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
                      label={t(punchAdvisorSeverityLabelKey(finding.severity))}
                      tone={punchAdvisorSeverityTone(finding.severity)}
                    />
                    {finding.punchItemCode ? (
                      <Badge label={finding.punchItemCode} tone="info" />
                    ) : null}
                    {finding.handoverNumber ? (
                      <Badge label={finding.handoverNumber} tone="info" />
                    ) : null}
                    <Badge
                      label={t(punchAdvisorFlagLabelKey(finding.flagCode))}
                      tone={punchAdvisorFlagTone(finding.flagCode)}
                    />
                  </View>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {finding.title}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>{finding.detail}</Text>
                </View>
              ))
            )}
          </View>

          {result.handoverChecklistDraft.trim() ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.punchHandover.vy.checklistHeading')}
              </Text>
              <Text style={[styles.meta, { color: palette.text }]}>
                {result.handoverChecklistDraft}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.punchHandover.vy.checklistNoAutoSend')}
              </Text>
              <SecondaryButton
                label={t('teamwork.punchHandover.vy.copyChecklistBtn')}
                onPress={() => void handleCopyChecklist()}
              />
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.punchHandover.vy.proposalsHeading', {
                count: String(result.proposals.length),
              })}
            </Text>
            {!canManage && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.punchHandover.vy.memberReadOnlyHint', { gm: gmName })}
              </Text>
            ) : null}
            {canManage && isArchived && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.punchHandover.vy.archivedApplyDisabled')}
              </Text>
            ) : null}
            {result.proposals.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.punchHandover.vy.proposalsEmpty')}
              </Text>
            ) : (
              result.proposals.map((proposal) => {
                const sig = buildPunchHandoverProposalSignature(proposal);
                const applied = appliedKeys.has(sig);
                const isThisBusy = busyProposalId === proposal.id;
                const locationText =
                  proposal.location.trim() ||
                  t('teamwork.punchHandover.vy.applyConfirmLocationNone');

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
                        label={t(punchAdvisorPriorityLabelKey(proposal.priority))}
                        tone={punchAdvisorPriorityTone(proposal.priority)}
                      />
                      <Badge
                        label={t(punchSeverityLabelKey(proposal.severity))}
                        tone={punchSeverityTone(proposal.severity)}
                      />
                      <Badge
                        label={t(punchAdvisorProposalKindLabelKey(proposal.kind))}
                        tone="info"
                      />
                      {proposal.punchItemCode ? (
                        <Badge label={proposal.punchItemCode} tone="info" />
                      ) : null}
                      {proposal.handoverNumber ? (
                        <Badge label={proposal.handoverNumber} tone="info" />
                      ) : null}
                    </View>

                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                      {t('teamwork.punchHandover.vy.proposalPreviewHeading')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.punchHandover.vy.proposalFieldTitle', {
                        value: proposal.title,
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.punchHandover.vy.proposalFieldSeverity', {
                        value: t(punchSeverityLabelKey(proposal.severity)),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.punchHandover.vy.proposalFieldPriority', {
                        value: t(punchAdvisorPriorityLabelKey(proposal.priority)),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.punchHandover.vy.proposalFieldLocation', {
                        value: locationText,
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.punchHandover.vy.proposalFieldDescription', {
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
                            proposal.kind === 'add_punch_item_draft'
                              ? t('teamwork.punchHandover.vy.proposalAppliedPunchBadge')
                              : t('teamwork.punchHandover.vy.proposalAppliedTaskBadge')
                          }
                          tone="success"
                        />
                      ) : (
                        <SecondaryButton
                          label={
                            proposal.kind === 'add_punch_item_draft'
                              ? t('teamwork.punchHandover.vy.applyPunchBtn')
                              : t('teamwork.punchHandover.vy.applyTaskBtn')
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
