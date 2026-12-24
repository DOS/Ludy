// SPDX-License-Identifier: AGPL-3.0-only
// Click-Only Metered @{gm} Payment Certificate Audit Advisor Card for Mobile Subcontracts
// (Wave 41A Slice 1, issue #12505).
// Strictly click-only: NEVER auto-runs on mount, package switch, scope switch, or pull-to-refresh.
// Strictly {gm} coworker attribution only: zero "Hỏi <coworker>" buttons, zero separate coworker
// chat drawers, zero coworker chat switchers. Applying a proposal only creates a verification task
// after explicit manager confirmation and never approves certificates or posts expenses.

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
  applyProjectSubcontractProposalOnServer,
  buildSubcontractProposalSignature,
  createSubcontractsActionLock,
  createSubcontractsRequestFence,
  runProjectSubcontractsAdvisorOnServer,
  sharedSubcontractsIdempotencyStore,
  shouldRetainSubcontractIdempotencyKeyAfterError,
  subcontractAdvisorAiStateLabelKey,
  subcontractAdvisorFlagLabelKey,
  subcontractAdvisorFlagTone,
  subcontractAdvisorPriorityLabelKey,
  subcontractAdvisorPriorityTone,
  subcontractAdvisorProposalKindLabelKey,
  subcontractAdvisorSeverityLabelKey,
  subcontractAdvisorSeverityTone,
  type SubcontractAdvisorApiResult,
  type SubcontractAdvisorProposal,
  type SubcontractDetailApiResult,
  type SubcontractsClient,
} from './subcontracts-model.ts';

export type SubcontractAdvisorScope = 'all' | 'selected';

export interface SubcontractAdvisorCardProps {
  client: SubcontractsClient;
  projectId: string;
  scopeKey: string;
  selectedDetail: SubcontractDetailApiResult | null;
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

export function SubcontractAdvisorCard(props: SubcontractAdvisorCardProps) {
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
    idempotencyStore = sharedSubcontractsIdempotencyStore,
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

  const selectedSubcontractId = selectedDetail?.subcontract?.id ?? null;
  const selectedSubcontractCode = selectedDetail?.subcontract?.code ?? null;

  const [advisorScope, setAdvisorScope] = useState<SubcontractAdvisorScope>('all');
  const [result, setResult] = useState<SubcontractAdvisorApiResult | null>(null);
  const [running, setRunning] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [appliedKeys, setAppliedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeScopeRef = useRef({ scopeKey, projectId });
  activeScopeRef.current = { scopeKey, projectId };
  const fenceRef = useRef(createSubcontractsRequestFence());
  const lockRef = useRef(createSubcontractsActionLock());
  const prevSelectedIdRef = useRef<string | null>(selectedSubcontractId);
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

  // Reset advisor cleanly on project/tenant change (never auto-runs).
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

  // If selected package changes while scoped to 'selected', fence and clear stale results without auto-running.
  useEffect(() => {
    if (prevSelectedIdRef.current === selectedSubcontractId) return;
    prevSelectedIdRef.current = selectedSubcontractId;
    if (advisorScope !== 'selected') return;
    if (!selectedSubcontractId) {
      setAdvisorScope('all');
    }
    fenceRef.current.invalidate();
    setResult(null);
    setRunning(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
    setBusyProposalId(null);
  }, [selectedSubcontractId, advisorScope]);

  const canStillApply = useCallback(
    () => mountedRef.current && (isScopeStillActiveRef.current?.() ?? true),
    [],
  );

  // Strict RBAC guard: non-managers never see or run the subcontract audit advisor.
  if (!canManage) {
    return null;
  }

  const effectiveSubcontractId = advisorScope === 'selected' ? selectedSubcontractId : null;
  const isApplyDisabled = isArchived || isOfflineOrReadOnly || !canManage;

  const handleScopeSwitch = (nextScope: SubcontractAdvisorScope) => {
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
      setAdvisorError(t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    const lockKey = `advisor:run:${advisorScope}:${effectiveSubcontractId ?? 'all'}`;
    if (!lockRef.current.tryAcquire(lockKey)) return;
    const token = fenceRef.current.next(`${scopeKey}|${advisorScope}`, projectId);
    setRunning(true);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);

    try {
      const outcome = await runProjectSubcontractsAdvisorOnServer({
        client,
        projectId,
        ...(effectiveSubcontractId ? { subcontractId: effectiveSubcontractId } : {}),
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
          setAdvisorError(t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }));
        } else if (outcome.kind === 'forbidden') {
          setAdvisorError(t('teamwork.subcontracts.restrictedBanner'));
        } else {
          setAdvisorError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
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

  const executeApplyProposal = async (proposal: SubcontractAdvisorProposal) => {
    if (isApplyDisabled) return;
    const sig = buildSubcontractProposalSignature(proposal);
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
      const outcome = await applyProjectSubcontractProposalOnServer({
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
        !shouldRetainSubcontractIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScope, slotKey);
      }
      if (!isSameContext()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          onNeedsMfaRef.current?.();
          setActionError(t('stepUp.kernel'));
        } else if (outcome.kind === 'offline') {
          setActionError(t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }));
        } else {
          setActionError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }
      setAppliedKeys((prev) => {
        const next = new Set(prev);
        next.add(sig);
        return next;
      });
      setActionNotice(t('teamwork.subcontracts.vy.proposalAppliedFeedback', { gm: gmName }));
      onReloadRef.current?.();
    } finally {
      lockRef.current.release(lockKey);
      if (isSameContext()) {
        setBusyProposalId(null);
      }
    }
  };

  const confirmApplyProposal = (proposal: SubcontractAdvisorProposal) => {
    if (isApplyDisabled) {
      setActionError(
        isArchived
          ? t('teamwork.subcontracts.vy.archivedApplyDisabled')
          : t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }),
      );
      return;
    }
    Alert.alert(
      t('teamwork.subcontracts.vy.applyConfirmTitle', { gm: gmName }),
      t('teamwork.subcontracts.vy.applyConfirmBody', { title: proposal.title }),
      [
        { text: t('teamwork.subcontracts.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.subcontracts.vy.applyConfirmProceed'),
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
        setActionNotice(t('teamwork.subcontracts.vy.copiedChecklistToast'));
      } else {
        setActionError(t('teamwork.subcontracts.vy.copyChecklistFailed'));
      }
    } catch {
      setActionError(t('teamwork.subcontracts.vy.copyChecklistFailed'));
    }
  };

  const aiStateNoticeKey = result ? subcontractAdvisorAiStateLabelKey(result.aiState) : null;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.subcontracts.vy.heading', { gm: gmName })}</SectionHeading>
        {result ? (
          <Badge
            label={
              result.mode === 'ai'
                ? t('teamwork.subcontracts.vy.badgeAi', { gm: gmName })
                : t('teamwork.subcontracts.vy.badgeDeterministic')
            }
            tone={result.mode === 'ai' ? 'info' : 'warn'}
          />
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.subcontracts.vy.subtitle')}</Body>

      {selectedSubcontractId && selectedSubcontractCode ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.subcontracts.vy.scopeAll')}
            selected={advisorScope === 'all'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('all')}
          />
          <ChoiceChip
            label={t('teamwork.subcontracts.vy.scopeSelected', { code: selectedSubcontractCode })}
            selected={advisorScope === 'selected'}
            disabled={running || busyProposalId !== null}
            onPress={() => handleScopeSwitch('selected')}
          />
        </View>
      ) : null}

      <PrimaryButton
        label={
          running
            ? t('teamwork.subcontracts.vy.running')
            : result
              ? t('teamwork.subcontracts.vy.refreshBtn', { gm: gmName })
              : t('teamwork.subcontracts.vy.runBtn', { gm: gmName })
        }
        busy={running}
        disabled={running || busyProposalId !== null || isOfflineOrReadOnly}
        onPress={() => void handleRunAdvisor()}
      />

      {!result && !running && !advisorError ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.subcontracts.vy.idleHint', { gm: gmName })}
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
          {/* Explicit human-approval & money boundary notice */}
          <Banner tone="info">
            <Body tone="muted">
              {t('teamwork.subcontracts.vy.humanApprovalNotice', { gm: gmName })}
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
                  label={t(subcontractAdvisorFlagLabelKey(code))}
                  tone={subcontractAdvisorFlagTone(code)}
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
              {t('teamwork.subcontracts.vy.statsLine', {
                packages: String(result.stats.scannedPackageCount),
                pending: String(result.stats.pendingCertCount),
                critical: String(result.stats.criticalCount),
                warn: String(result.stats.warnCount),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.subcontracts.vy.statsMoneyLine', {
                pendingNet: formatMoney(
                  result.stats.totalPendingNetPayable,
                  result.stats.currency,
                  locale,
                ),
                remaining: formatMoney(
                  result.stats.totalRemaining,
                  result.stats.currency,
                  locale,
                ),
              })}
            </Text>
          </View>

          {result.highlights.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.subcontracts.vy.highlightsHeading')}
              </Text>
              {result.highlights.map((item, idx) => (
                <Text key={idx} style={[styles.meta, { color: palette.muted }]}>
                  {`• ${item}`}
                </Text>
              ))}
            </View>
          ) : null}

          {/* Structured Audit Findings */}
          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.subcontracts.vy.findingsHeading', {
                count: String(result.findings.length),
              })}
            </Text>
            {result.findings.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.subcontracts.vy.findingsEmpty')}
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
                      label={t(subcontractAdvisorSeverityLabelKey(finding.severity))}
                      tone={subcontractAdvisorSeverityTone(finding.severity)}
                    />
                    <Badge label={finding.subcontractCode} tone="info" />
                    {finding.certNo !== null ? (
                      <Badge
                        label={t('teamwork.subcontracts.certs.number', {
                          num: String(finding.certNo),
                        })}
                        tone="info"
                      />
                    ) : null}
                    <Badge
                      label={t(subcontractAdvisorFlagLabelKey(finding.flagCode))}
                      tone={subcontractAdvisorFlagTone(finding.flagCode)}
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

          {/* Copyable Clarification Checklist Draft */}
          {result.clarificationChecklistDraft.trim() ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('teamwork.subcontracts.vy.checklistHeading')}
              </Text>
              <Text style={[styles.meta, { color: palette.text }]}>
                {result.clarificationChecklistDraft}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.subcontracts.vy.checklistNoAutoSend')}
              </Text>
              <SecondaryButton
                label={t('teamwork.subcontracts.vy.copyChecklistBtn')}
                onPress={() => void handleCopyChecklist()}
              />
            </View>
          ) : null}

          {/* Per-Proposal Explicit Human-Approved Apply Buttons */}
          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('teamwork.subcontracts.vy.proposalsHeading', {
                count: String(result.proposals.length),
              })}
            </Text>
            {isArchived && result.proposals.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.subcontracts.vy.archivedApplyDisabled')}
              </Text>
            ) : null}
            {result.proposals.length === 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.subcontracts.vy.proposalsEmpty')}
              </Text>
            ) : (
              result.proposals.map((proposal) => {
                const sig = buildSubcontractProposalSignature(proposal);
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
                        label={t(subcontractAdvisorPriorityLabelKey(proposal.priority))}
                        tone={subcontractAdvisorPriorityTone(proposal.priority)}
                      />
                      <Badge
                        label={t(subcontractAdvisorProposalKindLabelKey(proposal.kind))}
                        tone="info"
                      />
                      <Badge label={proposal.subcontractCode} tone="info" />
                      {proposal.certNo !== null ? (
                        <Badge
                          label={t('teamwork.subcontracts.certs.number', {
                            num: String(proposal.certNo),
                          })}
                          tone="info"
                        />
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
                        label={t('teamwork.subcontracts.vy.proposalAppliedBadge')}
                        tone="success"
                      />
                    ) : (
                      <SecondaryButton
                        label={t('teamwork.subcontracts.vy.applyProposalBtn')}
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
