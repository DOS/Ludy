// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy 30-second Project & SOP Catch-Up card (issue #10696).
// Strictly @Vy (gm) read-only summary with explicit tainted-AI warning when AI runs,
// instant deterministic offline/AI-off fallback, and >=48px accessible controls.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type {
  CachedProjectBoardSnapshot,
  CachedProjectPulseItem,
} from './projects-cache.ts';
import type { CachedProjectCatchupItem, CachedSopDocument } from './sop-cache.ts';
import {
  buildLocalProjectCatchupSummary,
  extractDeterministicSopOutline,
  loadProjectWeeklyCatchupFromServer,
  loadSopVyCatchupFromServer,
  projectCatchupAiStateHintKey,
  sopQaAiStateHintKey,
  toCachedProjectCatchupItem,
  type NotesKnowledgeQaApiResult,
} from './sop-model.ts';

interface VyCatchupBaseProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
}

export interface VyProjectCatchupCardProps extends VyCatchupBaseProps {
  mode: 'project';
  projectId: string;
  projectName: string;
  projectSummary: CachedProjectPulseItem | null;
  projectBoard: CachedProjectBoardSnapshot | null;
  cachedProjectCatchup: CachedProjectCatchupItem | null;
  onSaveProjectCatchup?: ((item: CachedProjectCatchupItem) => void) | undefined;
}

export interface VySopCatchupCardProps extends VyCatchupBaseProps {
  mode: 'sop';
  doc: CachedSopDocument;
  onOpenCitationNote?: ((noteId: string) => void) | undefined;
}

export type VyCatchupCardProps = VyProjectCatchupCardProps | VySopCatchupCardProps;

export function VyCatchupCard(props: VyCatchupCardProps) {
  const { serverUrl, orgId, orgSlug, userId, role, locale, isOfflineOrReadOnly } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const targetKey =
    props.mode === 'project'
      ? `project:${serverUrl}|${orgSlug}|${userId ?? ''}|${props.projectId}`
      : `sop:${serverUrl}|${orgSlug}|${userId ?? ''}|${props.doc.id}:${props.doc.revision}`;

  const [loading, setLoading] = useState(false);
  const [liveProjectCatchup, setLiveProjectCatchup] = useState<CachedProjectCatchupItem | null>(
    null,
  );
  const [liveSopQa, setLiveSopQa] = useState<NotesKnowledgeQaApiResult | null>(null);
  const [fallbackReason, setFallbackReason] = useState<'offline' | 'forbidden' | 'error' | null>(
    null,
  );

  const requestSeqRef = useRef(0);
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;

  useEffect(() => {
    requestSeqRef.current += 1;
    setLoading(false);
    setLiveProjectCatchup(null);
    setLiveSopQa(null);
    setFallbackReason(null);
  }, [targetKey]);

  const isContextStillActive = useCallback(
    (expectedSeq: number, expectedKey: string): boolean => {
      if (requestSeqRef.current !== expectedSeq || targetKeyRef.current !== expectedKey) {
        return false;
      }
      const cur = session.state();
      if (cur.status !== 'active') return false;
      if (cur.serverUrl !== serverUrl || cur.orgSlug !== orgSlug) return false;
      const bound = session.boundUserId();
      if (userId && bound && bound !== userId) return false;
      return true;
    },
    [serverUrl, orgSlug, userId],
  );

  const isProjectMode = props.mode === 'project';
  const projectIdProp = props.mode === 'project' ? props.projectId : '';
  const projectNameProp = props.mode === 'project' ? props.projectName : '';
  const projectSummaryProp = props.mode === 'project' ? props.projectSummary : null;
  const projectBoardProp = props.mode === 'project' ? props.projectBoard : null;
  const onSaveProjectCatchupProp =
    props.mode === 'project' ? props.onSaveProjectCatchup : undefined;
  const sopDocIdProp = props.mode === 'sop' ? props.doc.id : '';
  const sopDocTitleProp = props.mode === 'sop' ? props.doc.title : '';
  const sopDocBodyProp = props.mode === 'sop' ? props.doc.body : '';
  const sopDocKindProp = props.mode === 'sop' ? props.doc.docKind : 'note';
  const sopDocStatusProp = props.mode === 'sop' ? props.doc.sopStatus : null;

  const localProjectSummary = useMemo(() => {
    if (!isProjectMode) return '';
    return buildLocalProjectCatchupSummary({
      projectName: projectNameProp,
      summary: projectSummaryProp,
      board: projectBoardProp,
      locale,
    });
  }, [isProjectMode, projectNameProp, projectSummaryProp, projectBoardProp, locale]);

  const sopOutline = useMemo(() => {
    if (isProjectMode) return null;
    return extractDeterministicSopOutline({
      title: sopDocTitleProp,
      body: sopDocBodyProp,
    });
  }, [isProjectMode, sopDocTitleProp, sopDocBodyProp]);

  const handleRunCatchup = useCallback(async () => {
    if (loading) return;
    if (isOfflineOrReadOnly) {
      setFallbackReason('offline');
      return;
    }

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const expectedKey = targetKeyRef.current;
    setLoading(true);
    setFallbackReason(null);

    try {
      if (isProjectMode) {
        const outcome = await loadProjectWeeklyCatchupFromServer({
          client,
          role,
          projectId: projectIdProp,
          language: locale,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isContextStillActive(seq, expectedKey)) return;
        if (!outcome.ok) {
          setFallbackReason(
            outcome.kind === 'forbidden'
              ? 'forbidden'
              : outcome.kind === 'offline'
                ? 'offline'
                : 'error',
          );
          return;
        }
        const cachedItem = toCachedProjectCatchupItem(outcome.value, locale, Date.now());
        setLiveProjectCatchup(cachedItem);
        if (orgId && userId) {
          onSaveProjectCatchupProp?.(cachedItem);
        }
      } else {
        const outcome = await loadSopVyCatchupFromServer({
          client,
          role,
          noteId: sopDocIdProp,
          title: sopDocTitleProp,
          docKind: sopDocKindProp,
          sopStatus: sopDocStatusProp,
          language: locale,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isContextStillActive(seq, expectedKey)) return;
        if (!outcome.ok) {
          setFallbackReason(
            outcome.kind === 'forbidden'
              ? 'forbidden'
              : outcome.kind === 'offline'
                ? 'offline'
                : 'error',
          );
          return;
        }
        setLiveSopQa(outcome.value);
      }
    } finally {
      if (isContextStillActive(seq, expectedKey)) {
        setLoading(false);
      }
    }
  }, [
    loading,
    isOfflineOrReadOnly,
    isProjectMode,
    projectIdProp,
    onSaveProjectCatchupProp,
    sopDocIdProp,
    sopDocTitleProp,
    sopDocKindProp,
    sopDocStatusProp,
    client,
    role,
    locale,
    isContextStillActive,
    orgId,
    userId,
  ]);

  if (props.mode === 'project') {
    const activeCatchup = liveProjectCatchup ?? props.cachedProjectCatchup;
    const aiUsed = activeCatchup?.aiState === 'used' && activeCatchup.tainted;
    const stateHintKey = activeCatchup ? projectCatchupAiStateHintKey(activeCatchup.aiState) : null;
    const summaryText =
      activeCatchup && activeCatchup.deterministicSummary.trim().length > 0
        ? activeCatchup.deterministicSummary
        : localProjectSummary;

    return (
      <View
        style={{
          borderWidth: 1,
          borderColor: palette.border,
          borderRadius: 10,
          padding: 12,
          gap: 8,
          backgroundColor: palette.background,
        }}
      >
        <View style={styles.row}>
          <Text style={[styles.sectionTitle, { color: palette.text, flex: 1 }]}>
            {t('teamwork.catchup.projectHeading')}
          </Text>
          <Badge
            label={
              aiUsed ? t('teamwork.catchup.badgeAi') : t('teamwork.catchup.badgeDeterministic')
            }
            tone={aiUsed ? 'warn' : 'info'}
          />
        </View>

        {aiUsed ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.catchup.taintedNotice')}</Body>
          </Banner>
        ) : null}

        {fallbackReason === 'forbidden' ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.catchup.stateForbidden')}</Body>
          </Banner>
        ) : fallbackReason === 'offline' || isOfflineOrReadOnly ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.catchup.offlineHint')}</Body>
          </Banner>
        ) : fallbackReason === 'error' ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.catchup.errorFallback')}</Body>
          </Banner>
        ) : !aiUsed && stateHintKey ? (
          <Banner tone="info">
            <Body tone="muted">{t(stateHintKey)}</Body>
          </Banner>
        ) : null}

        {loading ? (
          <View style={styles.row}>
            <ActivityIndicator accessibilityLabel={t('teamwork.catchup.loading')} />
            <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
              {t('teamwork.catchup.loading')}
            </Text>
          </View>
        ) : aiUsed && activeCatchup.sentences.length > 0 ? (
          <View style={{ gap: 6 }}>
            {activeCatchup.sentences.map((sentence, idx) => (
              <Text key={`proj-sent:${idx}`} style={[styles.body, { color: palette.text }]}>
                {sentence}
              </Text>
            ))}
          </View>
        ) : summaryText ? (
          <Text style={[styles.body, { color: palette.text }]}>{summaryText}</Text>
        ) : null}

        {activeCatchup ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.catchup.countsSummary', {
              done: String(activeCatchup.counts.doneThisWeek),
              overdue: String(activeCatchup.counts.overdue),
              waiting: String(activeCatchup.counts.waiting),
              nextWeek: String(activeCatchup.counts.dueNextWeek),
            })}
          </Text>
        ) : null}

        <View style={styles.actionsRow}>
          <SecondaryButton
            label={
              activeCatchup
                ? t('teamwork.catchup.refreshButton')
                : t('teamwork.catchup.triggerButton')
            }
            accessibilityLabel={t('teamwork.catchup.triggerA11y', { name: props.projectName })}
            busy={loading}
            disabled={isOfflineOrReadOnly || loading}
            onPress={() => void handleRunCatchup()}
          />
        </View>

        {activeCatchup ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.catchup.cachedAt', {
              time: formatDateTimeShort(activeCatchup.savedAt, locale),
            })}
          </Text>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.catchup.noWritesHint')}
        </Text>
      </View>
    );
  }

  // SOP / Pinned Note mode: instant local outline + explicit 1-tap @Vy 30s catch-up.
  const sopAiUsed = liveSopQa?.ai === 'used';
  const sopStateHintKey = liveSopQa ? sopQaAiStateHintKey(liveSopQa.ai) : null;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.sectionTitle, { color: palette.text, flex: 1 }]}>
          {t('teamwork.catchup.sopHeading')}
        </Text>
        <Badge
          label={
            sopAiUsed
              ? t('teamwork.catchup.badgeAi')
              : liveSopQa
                ? t('teamwork.catchup.badgeDeterministic')
                : t('teamwork.catchup.badgeLocalOutline')
          }
          tone={sopAiUsed ? 'warn' : 'info'}
        />
      </View>

      {sopOutline ? (
        <View style={{ gap: 6 }}>
          <View style={styles.actionsRow}>
            <Badge
              label={t('teamwork.catchup.readTime', {
                minutes: String(sopOutline.readingMinutes),
              })}
              tone="info"
            />
            {sopOutline.checklistTotal > 0 ? (
              <Badge
                label={t('teamwork.catchup.checklistCount', {
                  done: String(sopOutline.checklistDone),
                  total: String(sopOutline.checklistTotal),
                })}
                tone="info"
              />
            ) : null}
          </View>

          {sopOutline.leadSummary ? (
            <Text style={[styles.body, { color: palette.text }]}>{sopOutline.leadSummary}</Text>
          ) : null}

          {sopOutline.headings.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('teamwork.catchup.outlineHeadings')}
              </Text>
              {sopOutline.headings.map((heading, idx) => (
                <Text key={`outline-h:${idx}`} style={[styles.meta, { color: palette.text }]}>
                  {`- ${heading}`}
                </Text>
              ))}
            </View>
          ) : null}

          {sopOutline.keySteps.length > 0 ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('teamwork.catchup.outlineSteps')}
              </Text>
              {sopOutline.keySteps.map((step, idx) => (
                <Text key={`outline-s:${idx}`} style={[styles.meta, { color: palette.text }]}>
                  {`${idx + 1}. ${step}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {sopAiUsed ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.catchup.taintedNotice')}</Body>
        </Banner>
      ) : null}

      {fallbackReason === 'forbidden' ? (
        <Banner tone="info">
          <Body tone="muted">{t('teamwork.catchup.stateForbidden')}</Body>
        </Banner>
      ) : fallbackReason === 'offline' || isOfflineOrReadOnly ? (
        <Banner tone="info">
          <Body tone="muted">{t('teamwork.catchup.offlineHint')}</Body>
        </Banner>
      ) : fallbackReason === 'error' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.catchup.errorFallback')}</Body>
        </Banner>
      ) : !sopAiUsed && sopStateHintKey ? (
        <Banner tone="info">
          <Body tone="muted">{t(sopStateHintKey)}</Body>
        </Banner>
      ) : null}

      {loading ? (
        <View style={styles.row}>
          <ActivityIndicator accessibilityLabel={t('teamwork.catchup.loading')} />
          <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
            {t('teamwork.catchup.loading')}
          </Text>
        </View>
      ) : liveSopQa && liveSopQa.answer.trim().length > 0 ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 8,
            gap: 8,
          }}
        >
          <Text style={[styles.body, { color: palette.text }]}>{liveSopQa.answer.trim()}</Text>
          {liveSopQa.citations.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('teamwork.catchup.citationsHeading', {
                  count: String(liveSopQa.citations.length),
                })}
              </Text>
              <View style={styles.actionsRow}>
                {liveSopQa.citations.map((citation, idx) => (
                  <Pressable
                    key={`${citation.noteId}:${idx}`}
                    accessibilityRole="button"
                    accessibilityLabel={t('teamwork.catchup.openCitationA11y', {
                      title: citation.title,
                    })}
                    disabled={!props.onOpenCitationNote}
                    onPress={() => props.onOpenCitationNote?.(citation.noteId)}
                    style={{
                      minHeight: 48,
                      paddingHorizontal: 12,
                      paddingVertical: 8,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
                      {`${citation.title} (v${citation.revision})`}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        <SecondaryButton
          label={
            liveSopQa
              ? t('teamwork.catchup.refreshButton')
              : t('teamwork.catchup.triggerButton')
          }
          accessibilityLabel={t('teamwork.catchup.triggerA11y', { name: props.doc.title })}
          busy={loading}
          disabled={isOfflineOrReadOnly || loading}
          onPress={() => void handleRunCatchup()}
        />
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('teamwork.catchup.noWritesHint')}
      </Text>
    </View>
  );
}
