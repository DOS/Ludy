// SPDX-License-Identifier: AGPL-3.0-only
// Click-Only Metered @{gm} Project Drawing IFC Readiness Advisor Card (Wave 45A S1, #13132).
// Strictly click-only: NEVER auto-runs on mount, project switch, filter change, drawing selection,
// or pull-to-refresh. Strictly {gm} (Vy) attribution only (DESIGN.md 1.1): zero "Hỏi <coworker>"
// buttons, zero separate coworker chat drawers, zero coworker chat switchers. Advisory read-only.

import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Clipboard, Pressable, Share, StyleSheet, Text, View } from 'react-native';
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
import type { Locale } from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import {
  drawingDisciplineLabelKey,
  formatDrawingOutcomeError,
  runDrawingAdvisorOnServer,
  type DrawingAdvisorAiState,
  type DrawingAdvisorApiResult,
  type DrawingAdvisorVerdict,
  type DrawingBadgeTone,
  type DrawingsClient,
} from './drawings-model.ts';

export type DrawingsAdvisorScope = 'all' | 'selectedDrawing';

export interface DrawingsAdvisorCardProps {
  client: DrawingsClient;
  projectId: string;
  selectedDrawingId: string | null;
  selectedDrawingNumber: string | null;
  isOfflineOrReadOnly: boolean;
  locale: Locale;
  gmName?: string;
  sharePort?: SharePort;
  cachedResultsByKey?: Record<string, DrawingAdvisorApiResult>;
  onResultCached?: (cacheKey: string, result: DrawingAdvisorApiResult) => void;
  isScopeStillActive?: () => boolean;
  onSelectDrawing?: (drawingId: string) => void;
  onNeedsMfa?: () => void;
  onKernelError?: (error: unknown) => void;
}

const localStyles = StyleSheet.create({
  subCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    minHeight: 48,
    gap: 4,
  },
  boldBody: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '600',
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
  },
  focusLink: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 2,
  },
});

function verdictTone(verdict: DrawingAdvisorVerdict): DrawingBadgeTone {
  switch (verdict) {
    case 'ready':
      return 'success';
    case 'attention':
      return 'warn';
    case 'critical':
      return 'danger';
  }
}

function verdictLabelKey(verdict: DrawingAdvisorVerdict) {
  switch (verdict) {
    case 'ready':
      return 'teamwork.drawings.advisor.verdict.ready' as const;
    case 'attention':
      return 'teamwork.drawings.advisor.verdict.attention' as const;
    case 'critical':
      return 'teamwork.drawings.advisor.verdict.critical' as const;
  }
}

function priorityTone(priority: 'high' | 'medium' | 'low'): DrawingBadgeTone {
  switch (priority) {
    case 'high':
      return 'danger';
    case 'medium':
      return 'warn';
    case 'low':
      return 'info';
  }
}

function priorityLabelKey(priority: 'high' | 'medium' | 'low') {
  switch (priority) {
    case 'high':
      return 'teamwork.drawings.advisor.severity.high' as const;
    case 'medium':
      return 'teamwork.drawings.advisor.severity.medium' as const;
    case 'low':
      return 'teamwork.drawings.advisor.severity.low' as const;
  }
}

function findingSeverityTone(severity: 'critical' | 'warn' | 'info'): DrawingBadgeTone {
  switch (severity) {
    case 'critical':
      return 'danger';
    case 'warn':
      return 'warn';
    case 'info':
      return 'info';
  }
}

function findingSeverityLabelKey(severity: 'critical' | 'warn' | 'info') {
  switch (severity) {
    case 'critical':
      return 'teamwork.drawings.advisor.findingSeverity.critical' as const;
    case 'warn':
      return 'teamwork.drawings.advisor.findingSeverity.warn' as const;
    case 'info':
      return 'teamwork.drawings.advisor.findingSeverity.info' as const;
  }
}

function aiStateBannerMessage(aiState: DrawingAdvisorAiState, gmName: string): string | null {
  switch (aiState) {
    case 'used':
      return null;
    case 'ai_off':
      return t('teamwork.drawings.advisor.aiState.ai_off');
    case 'ai_paused':
      return t('teamwork.drawings.advisor.aiState.ai_paused');
    case 'budget_exhausted':
      return t('teamwork.drawings.advisor.aiState.budget_exhausted');
    case 'busy':
      return t('teamwork.drawings.advisor.aiState.busy', { gm: gmName });
    case 'provider_unavailable':
      return t('teamwork.drawings.advisor.aiState.provider_unavailable');
    case 'provider_refused':
      return t('teamwork.drawings.advisor.aiState.provider_refused');
  }
}

export function DrawingsAdvisorCard(props: DrawingsAdvisorCardProps) {
  const {
    client,
    projectId,
    selectedDrawingId,
    selectedDrawingNumber,
    isOfflineOrReadOnly,
    locale,
    gmName = DEFAULT_COWORKERS.gm,
    sharePort: providedSharePort,
    cachedResultsByKey,
    onResultCached,
    isScopeStillActive,
    onSelectDrawing,
    onNeedsMfa,
    onKernelError,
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

  const [advisorScope, setAdvisorScope] = useState<DrawingsAdvisorScope>('all');
  const [localResult, setLocalResult] = useState<DrawingAdvisorApiResult | null>(null);
  const [running, setRunning] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [errorTone, setErrorTone] = useState<'danger' | 'warn'>('danger');
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const activeCacheKey =
    advisorScope === 'selectedDrawing' && selectedDrawingId
      ? `${projectId}:${selectedDrawingId}`
      : `${projectId}:all`;
  const result = cachedResultsByKey
    ? (cachedResultsByKey[activeCacheKey] ?? null)
    : localResult;

  // Reset stale advisor output whenever the project changes (never auto-run!).
  useEffect(() => {
    requestSeqRef.current += 1;
    setLocalResult(null);
    setRunning(false);
    setErrorText(null);
    setCopyNotice(null);
    setAdvisorScope('all');
  }, [projectId]);

  // If the selected drawing clears while scope was 'selectedDrawing', revert scope chip to 'all'.
  useEffect(() => {
    if (!selectedDrawingId && advisorScope === 'selectedDrawing') {
      setAdvisorScope('all');
    }
  }, [selectedDrawingId, advisorScope]);

  async function handleRunAdvisor() {
    if (running) return;
    if (isOfflineOrReadOnly) {
      setErrorTone('warn');
      setErrorText(t('teamwork.drawings.advisor.offlineBlocked', { gm: gmName }));
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setRunning(true);
    setErrorText(null);
    setCopyNotice(null);

    try {
      const targetDrawingId =
        advisorScope === 'selectedDrawing' && selectedDrawingId ? selectedDrawingId : undefined;
      const runCacheKey = targetDrawingId ? `${projectId}:${targetDrawingId}` : `${projectId}:all`;
      const outcome = await runDrawingAdvisorOnServer(
        client,
        {
          projectId,
          drawingId: targetDrawingId,
          locale,
        },
        onKernelError,
      );
      if (requestSeqRef.current !== seq) return;
      if (isScopeStillActive && !isScopeStillActive()) return;

      if (outcome.ok) {
        onResultCached?.(runCacheKey, outcome.value);
        if (!cachedResultsByKey) {
          setLocalResult(outcome.value);
        }
        return;
      }

      if (outcome.kind === 'mfa') {
        onNeedsMfa?.();
        setErrorTone('warn');
        setErrorText(t('teamwork.drawings.mfaBody'));
        return;
      }
      if (outcome.kind === 'budget_exhausted') {
        setErrorTone('warn');
        setErrorText(t('teamwork.drawings.advisor.aiState.budget_exhausted'));
        return;
      }
      if (outcome.kind === 'busy') {
        setErrorTone('warn');
        setErrorText(t('teamwork.drawings.advisor.aiState.busy', { gm: gmName }));
        return;
      }
      if (outcome.kind === 'offline') {
        setErrorTone('warn');
        setErrorText(t('teamwork.drawings.advisor.offlineBlocked', { gm: gmName }));
        return;
      }
      setErrorTone('danger');
      setErrorText(
        outcome.kind === 'forbidden' ||
          outcome.kind === 'not-found' ||
          outcome.kind === 'module-disabled'
          ? formatDrawingOutcomeError(outcome, t, gmName)
          : t('teamwork.drawings.advisor.errorGeneric', { gm: gmName }),
      );
    } finally {
      if (requestSeqRef.current === seq) {
        setRunning(false);
      }
    }
  }

  async function handleCopyChecklist() {
    const checklistText = result?.checklistDraft.trim() ?? '';
    if (!checklistText) return;
    const copied = await sharePort.copyText(checklistText);
    if (copied) {
      setCopyNotice(t('teamwork.drawings.advisor.checklistCopied'));
    }
  }

  const checklistLines = useMemo(() => {
    const raw = result?.checklistDraft.trim() ?? '';
    if (!raw) return [];
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }, [result?.checklistDraft]);

  const aiBannerText = result ? aiStateBannerMessage(result.aiState, gmName) : null;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.drawings.advisor.title', { gm: gmName })}</SectionHeading>
        {result ? (
          <Badge label={t(verdictLabelKey(result.verdict))} tone={verdictTone(result.verdict)} />
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.drawings.advisor.subtitle')}</Body>

      {selectedDrawingId && selectedDrawingNumber ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.drawings.advisor.scopeAll')}
            selected={advisorScope === 'all'}
            onPress={() => setAdvisorScope('all')}
          />
          <ChoiceChip
            label={t('teamwork.drawings.advisor.scopeSelected', { code: selectedDrawingNumber })}
            selected={advisorScope === 'selectedDrawing'}
            onPress={() => setAdvisorScope('selectedDrawing')}
          />
        </View>
      ) : null}

      <PrimaryButton
        label={
          running
            ? t('teamwork.drawings.advisor.running', { gm: gmName })
            : result
              ? t('teamwork.drawings.advisor.rerunButton', { gm: gmName })
              : t('teamwork.drawings.advisor.runButton', { gm: gmName })
        }
        busy={running}
        disabled={running || isOfflineOrReadOnly}
        onPress={() => void handleRunAdvisor()}
      />

      {running ? (
        <View style={[styles.row, { justifyContent: 'flex-start' }]}>
          <ActivityIndicator size="small" color={palette.primary} />
          <Body tone="muted">{t('teamwork.drawings.advisor.running', { gm: gmName })}</Body>
        </View>
      ) : null}

      {errorText ? (
        <Banner tone={errorTone}>
          <Body tone={errorTone === 'danger' ? 'danger' : 'warning'}>{errorText}</Body>
        </Banner>
      ) : null}

      {result ? (
        <View style={{ gap: 10 }}>
          <View style={styles.actionsRow}>
            <Badge
              label={
                result.mode === 'ai'
                  ? t('teamwork.drawings.advisor.mode.ai', { gm: gmName })
                  : t('teamwork.drawings.advisor.mode.deterministic_fallback')
              }
              tone={result.mode === 'ai' ? 'info' : 'warn'}
            />
          </View>

          {aiBannerText ? (
            <Banner tone="warn">
              <Body tone="warning">{aiBannerText}</Body>
            </Banner>
          ) : null}

          {result.notice ? (
            <Banner tone="info">
              <Body tone="normal">{result.notice}</Body>
            </Banner>
          ) : null}

          <Text style={[localStyles.boldBody, { color: palette.text }]}>{result.summary}</Text>

          <Body tone="muted">{t('teamwork.drawings.advisor.humanOnlyNote', { gm: gmName })}</Body>

          {result.disciplineCoverage.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[localStyles.label, { color: palette.muted }]}>
                {t('teamwork.drawings.advisor.coverageTitle')}
              </Text>
              <View style={styles.actionsRow}>
                {result.disciplineCoverage.map((cov) => (
                  <Badge
                    key={cov.discipline}
                    label={t('teamwork.drawings.advisor.coverageItem', {
                      discipline: t(drawingDisciplineLabelKey(cov.discipline)),
                      ifc: String(cov.withCurrentIfc),
                      total: String(cov.activeDrawings),
                    })}
                    tone={cov.missingIfc > 0 ? 'warn' : 'success'}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {result.highlights.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[localStyles.label, { color: palette.muted }]}>
                {t('teamwork.drawings.advisor.highlightsTitle')}
              </Text>
              {result.highlights.map((hl, idx) => (
                <Text key={`hl-${idx}`} style={[styles.body, { color: palette.text }]}>
                  • {hl}
                </Text>
              ))}
            </View>
          ) : null}

          {result.findings.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={[localStyles.label, { color: palette.muted }]}>
                {t('teamwork.drawings.advisor.findingsTitle', {
                  count: String(result.findings.length),
                })}
              </Text>
              {result.findings.map((finding) => {
                const canFocus = Boolean(finding.drawingId && onSelectDrawing);
                return (
                  <Pressable
                    key={finding.id}
                    accessibilityRole={canFocus ? 'button' : undefined}
                    accessibilityLabel={
                      canFocus && finding.drawingNumber
                        ? `${finding.drawingNumber} · ${finding.title}`
                        : finding.title
                    }
                    disabled={!canFocus}
                    onPress={() => {
                      if (finding.drawingId && onSelectDrawing) {
                        onSelectDrawing(finding.drawingId);
                      }
                    }}
                    style={[
                      localStyles.subCard,
                      {
                        backgroundColor: palette.background,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[localStyles.boldBody, { color: palette.text, flex: 1 }]}>
                        {finding.drawingNumber ? `${finding.drawingNumber} · ` : ''}
                        {finding.title}
                      </Text>
                      <Badge
                        label={t(findingSeverityLabelKey(finding.severity))}
                        tone={findingSeverityTone(finding.severity)}
                      />
                    </View>
                    <Body tone="muted">{finding.detail}</Body>
                    {canFocus && finding.drawingNumber ? (
                      <Text style={[localStyles.focusLink, { color: palette.primary }]}>
                        {t('teamwork.drawings.advisor.focusDrawing', {
                          code: finding.drawingNumber,
                        })}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {result.recommendations.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={[localStyles.label, { color: palette.muted }]}>
                {t('teamwork.drawings.advisor.recommendationsTitle', {
                  count: String(result.recommendations.length),
                })}
              </Text>
              {result.recommendations.map((rec) => {
                const canFocus = Boolean(rec.drawingId && onSelectDrawing);
                return (
                  <Pressable
                    key={rec.id}
                    accessibilityRole={canFocus ? 'button' : undefined}
                    accessibilityLabel={
                      rec.drawingNumber ? `${rec.drawingNumber} · ${rec.title}` : rec.title
                    }
                    disabled={!canFocus}
                    onPress={() => {
                      if (rec.drawingId && onSelectDrawing) {
                        onSelectDrawing(rec.drawingId);
                      }
                    }}
                    style={[
                      localStyles.subCard,
                      {
                        backgroundColor: palette.background,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[localStyles.boldBody, { color: palette.text, flex: 1 }]}>
                        {rec.drawingNumber ? `${rec.drawingNumber} · ` : ''}
                        {rec.title}
                      </Text>
                      <Badge
                        label={t(priorityLabelKey(rec.priority))}
                        tone={priorityTone(rec.priority)}
                      />
                    </View>
                    <Body>{rec.actionHint}</Body>
                    <Body tone="muted">{rec.rationale}</Body>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {checklistLines.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={styles.row}>
                <Text style={[localStyles.label, { color: palette.muted }]}>
                  {t('teamwork.drawings.advisor.checklistTitle')}
                </Text>
                <SecondaryButton
                  label={t('teamwork.drawings.advisor.copyChecklist')}
                  onPress={() => void handleCopyChecklist()}
                />
              </View>
              {copyNotice ? <Body tone="normal">{copyNotice}</Body> : null}
              {checklistLines.map((line, idx) => (
                <Text key={`chk-${idx}`} style={[styles.body, { color: palette.text }]}>
                  {line}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
