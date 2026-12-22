// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Text, TextInput, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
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
  removeDiacritics,
  cleanTemplateText,
  SECTIONS_MAX,
  SECTIONS_MIN,
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATES_ACTIVE_MAX,
  TEMPLATE_NAME_MAX,
  type TemplateInput,
} from './slice3z-model.ts';
import type { UseQueryResult } from '@tanstack/react-query';
import type { MinutesTemplateView } from './model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';

const SEARCH_QUERY_MAX = TEMPLATE_NAME_MAX * 2;

// Truncates by code point, dropping unpaired surrogates, and stops reading once the limit is reached.
export function sliceByCodePoints(value: string, maxCodePoints: number): string {
  if (typeof value !== 'string' || !Number.isFinite(maxCodePoints) || maxCodePoints <= 0) return '';
  const limit = Math.floor(maxCodePoints);
  let out = '';
  let count = 0;
  for (const char of value) {
    if (count >= limit) break;
    const code = char.charCodeAt(0);
    if (char.length === 1 && code >= 0xd800 && code <= 0xdfff) continue;
    out += char;
    count += 1;
  }
  return out;
}

function isSameTemplateId(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = a.trim().toLowerCase();
  return left !== '' && left === b.trim().toLowerCase();
}

// A refetch dropped because the session changed or went offline, not a refusal by the server.
function isStaleQueryError(error: unknown): boolean {
  return error instanceof Error && (error.message === 'stale-session' || error.name === 'AbortError');
}

function templateSections(tpl: MinutesTemplateView): MinutesTemplateView['sections'] {
  return Array.isArray(tpl.sections) ? tpl.sections : [];
}

export function normalizeSectionTitleKey(raw: string): string {
  return cleanTemplateText(raw).normalize('NFC').toLowerCase();
}

export function buildDuplicateTemplateName(rawName: string, copySuffix: string): string {
  const cleanBase = cleanTemplateText(rawName);
  const safeSuffix = sliceByCodePoints(copySuffix, TEMPLATE_NAME_MAX);
  const suffixLen = Array.from(safeSuffix).length;
  const baseBudget = Math.max(0, TEMPLATE_NAME_MAX - suffixLen);
  const slicedBase = Array.from(cleanBase).slice(0, baseBudget).join('').trimEnd();
  const combined = slicedBase.length > 0 ? `${slicedBase}${safeSuffix}` : cleanTemplateText(safeSuffix);
  return Array.from(combined).slice(0, TEMPLATE_NAME_MAX).join('');
}

export function MeetingsOrgTemplatesTab({
  query,
  isReadOnly,
  onCreate,
  onUpdate,
  onArchive,
  feedback,
}: {
  query: UseQueryResult<{ templates: MinutesTemplateView[] }, any>;
  isReadOnly: boolean;
  feedback?: { tone: 'info' | 'danger'; text: string } | null;
  onCreate: (input: TemplateInput) => Promise<boolean>;
  onUpdate: (id: string, input: TemplateInput) => Promise<boolean>;
  onArchive: (id: string) => Promise<boolean>;
}) {
  const palette = usePalette();
  const [filter, setFilter] = useState<'all' | 'active' | 'archived'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null); // 'new' for create
  const [isArchivedView, setIsArchivedView] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftSections, setDraftSections] = useState<Array<{ clientId: string; key?: string; title: string; hint: string }>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const actionTokenRef = useRef(0);
  const retryingRef = useRef(false);
  const retryTokenRef = useRef(0);
  const prevReadOnlyRef = useRef(isReadOnly);
  const alertOpenRef = useRef(false);
  const alertSeqRef = useRef(0);
  const editorSeqRef = useRef(0);
  const nextSectionClientIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionTokenRef.current += 1;
      actingRef.current = false;
      retryTokenRef.current += 1;
      retryingRef.current = false;
      alertSeqRef.current += 1;
      alertOpenRef.current = false;
    };
  }, []);

  const hasQueryData = query.data !== undefined && query.data !== null;
  const isFetching = query.isFetching === true;
  const showLoadError = query.isError && !(hasQueryData && isStaleQueryError(query.error));
  const templates = useMemo(() => query.data?.templates ?? [], [query.data?.templates]);
  const activeCount = useMemo(() => templates.filter((tpl) => !tpl.archived).length, [templates]);
  const isBusy = submitting || archivingId !== null;
  const feedbackText = sanitizeHermesDisplayLine(feedback?.text);

  // An org switch, logout or loss of write access abandons the action in flight: its late
  // completion must not touch the state (or release the lock) of whatever runs next.
  useEffect(() => {
    const readOnlyActivated = isReadOnly && !prevReadOnlyRef.current;
    prevReadOnlyRef.current = isReadOnly;
    if (hasQueryData && !readOnlyActivated) return;
    actionTokenRef.current += 1;
    actingRef.current = false;
    setSubmitting(false);
    setArchivingId(null);
    retryTokenRef.current += 1;
    retryingRef.current = false;
    setRetrying(false);
  }, [hasQueryData, isReadOnly]);

  useEffect(() => {
    if (hasQueryData) return;
    editorSeqRef.current += 1;
    setEditingId(null);
    setIsArchivedView(false);
    setDraftName('');
    setDraftSections([]);
    setConfirmArchiveId(null);
    setSearchQuery('');
    setFilter('all');
  }, [hasQueryData]);

  useEffect(() => {
    if (editingId === null) return;
    if (isReadOnly && (editingId === 'new' || !isArchivedView)) {
      editorSeqRef.current += 1;
      setEditingId(null);
      setIsArchivedView(false);
      setDraftName('');
      setDraftSections([]);
      return;
    }
    if (!hasQueryData || editingId === 'new') return;
    const target = templates.find((tpl) => isSameTemplateId(tpl.id, editingId));
    if (!target) {
      editorSeqRef.current += 1;
      setEditingId(null);
      setIsArchivedView(false);
      setDraftName('');
      setDraftSections([]);
      return;
    }
    const targetArchived = Boolean(target.archived);
    if (isArchivedView !== targetArchived) {
      editorSeqRef.current += 1;
      setEditingId(null);
      setIsArchivedView(false);
      setDraftName('');
      setDraftSections([]);
    }
  }, [editingId, hasQueryData, isArchivedView, isReadOnly, templates]);

  useEffect(() => {
    if (confirmArchiveId === null || archivingId !== null) return;
    if (isReadOnly) {
      setConfirmArchiveId(null);
      return;
    }
    const target = templates.find((tpl) => isSameTemplateId(tpl.id, confirmArchiveId));
    if (!target || target.archived) {
      setConfirmArchiveId(null);
    }
  }, [archivingId, confirmArchiveId, isReadOnly, templates]);

  const filtered = useMemo(() => {
    let res = templates;
    if (filter === 'active') res = res.filter((tpl) => !tpl.archived);
    if (filter === 'archived') res = res.filter((tpl) => tpl.archived);
    const cleanedSearch = cleanTemplateText(searchQuery);
    if (cleanedSearch.length > 0) {
      const q = removeDiacritics(cleanedSearch);
      if (q.length > 0) {
        res = res.filter((tpl) => removeDiacritics(cleanTemplateText(tpl.name)).includes(q));
      }
    }
    return res;
  }, [templates, filter, searchQuery]);

  const sectionTitleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of draftSections) {
      const key = normalizeSectionTitleKey(s.title);
      if (key !== '') {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return counts;
  }, [draftSections]);

  function showValidationAlert(title: string, message: string) {
    if (alertOpenRef.current) return;
    const alertSeq = ++alertSeqRef.current;
    alertOpenRef.current = true;
    const releaseAlertGuard = () => {
      if (alertSeqRef.current === alertSeq) {
        alertOpenRef.current = false;
      }
    };
    try {
      Alert.alert(
        title,
        message,
        [{ text: t('meetings.admin.close'), onPress: releaseAlertGuard }],
        { cancelable: true, onDismiss: releaseAlertGuard },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  function handleAdd() {
    if (actingRef.current || isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX) return;
    editorSeqRef.current += 1;
    setConfirmArchiveId(null);
    setIsArchivedView(false);
    setEditingId('new');
    setDraftName('');
    setDraftSections([{ title: '', hint: '', clientId: `new-${++nextSectionClientIdRef.current}` }]);
  }

  function handleEdit(tpl: MinutesTemplateView) {
    if (actingRef.current || isBusy) return;
    const archived = Boolean(tpl.archived);
    if (!archived && isReadOnly) return;
    editorSeqRef.current += 1;
    setConfirmArchiveId(null);
    setIsArchivedView(archived);
    setEditingId(tpl.id);
    setDraftName(sliceByCodePoints(cleanTemplateText(tpl.name), TEMPLATE_NAME_MAX));
    setDraftSections(
      templateSections(tpl).map((s) => ({
        ...s,
        title: sliceByCodePoints(cleanTemplateText(s.title), SECTION_TITLE_MAX),
        hint: sliceByCodePoints(cleanTemplateText(s.hint), SECTION_HINT_MAX),
        clientId: `e-${++nextSectionClientIdRef.current}`,
      })),
    );
  }

  function handleDuplicate(tpl: MinutesTemplateView) {
    if (actingRef.current || isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX) return;
    editorSeqRef.current += 1;
    setConfirmArchiveId(null);
    setIsArchivedView(false);
    setEditingId('new');
    setDraftName(buildDuplicateTemplateName(tpl.name, t('meetings.admin.templates.copySuffix')));
    const duplicatedSections = templateSections(tpl).slice(0, SECTIONS_MAX).map((s) => ({
      title: sliceByCodePoints(cleanTemplateText(s.title), SECTION_TITLE_MAX),
      hint: sliceByCodePoints(cleanTemplateText(s.hint), SECTION_HINT_MAX),
      clientId: `d-${++nextSectionClientIdRef.current}`,
    }));
    setDraftSections(
      duplicatedSections.length > 0
        ? duplicatedSections
        : [{ title: '', hint: '', clientId: `d-${++nextSectionClientIdRef.current}` }],
    );
  }

  function handleChangeDraftName(value: string) {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    setDraftName(sliceByCodePoints(value, TEMPLATE_NAME_MAX));
  }

  function handleUpdateSectionField(clientId: string, field: 'title' | 'hint', rawValue: string) {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    const maxLen = field === 'title' ? SECTION_TITLE_MAX : SECTION_HINT_MAX;
    const value = sliceByCodePoints(rawValue, maxLen);
    setDraftSections((prev) => {
      const idx = prev.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return prev;
      const curr = prev[idx];
      if (!curr || curr[field] === value) return prev;
      const next = [...prev];
      next[idx] = { ...curr, [field]: value };
      return next;
    });
  }

  function handleAddSection() {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    setDraftSections((prev) => {
      if (prev.length >= SECTIONS_MAX) return prev;
      return [
        ...prev,
        { title: '', hint: '', clientId: `new-${++nextSectionClientIdRef.current}` },
      ];
    });
  }

  function handleRemoveSection(index: number) {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    if (!Number.isInteger(index)) return;
    setDraftSections((prev) => {
      if (prev.length <= SECTIONS_MIN || index < 0 || index >= prev.length) return prev;
      const next = [...prev];
      next.splice(index, 1);
      return next;
    });
  }

  function handleMoveUp(index: number) {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    if (!Number.isInteger(index)) return;
    setDraftSections((prev) => {
      if (index <= 0 || index >= prev.length) return prev;
      const next = [...prev];
      const previous = next[index - 1];
      const curr = next[index];
      if (!previous || !curr) return prev;
      next[index - 1] = curr;
      next[index] = previous;
      return next;
    });
  }

  function handleMoveDown(index: number) {
    if (actingRef.current || isBusy || isArchivedView || isReadOnly) return;
    if (!Number.isInteger(index)) return;
    setDraftSections((prev) => {
      if (index < 0 || index >= prev.length - 1) return prev;
      const next = [...prev];
      const curr = next[index];
      const following = next[index + 1];
      if (!curr || !following) return prev;
      next[index] = following;
      next[index + 1] = curr;
      return next;
    });
  }

  async function handleSave() {
    if (actingRef.current || isReadOnly || isBusy || isArchivedView || editingId === null) return;
    const targetId = editingId;
    if (targetId === 'new') {
      if (activeCount >= TEMPLATES_ACTIVE_MAX) {
        showValidationAlert(t('meetings.admin.templates.error'), t('meetings.admin.templates.errorMax'));
        return;
      }
    } else {
      const existing = templates.find((tpl) => isSameTemplateId(tpl.id, targetId));
      if (!existing || existing.archived) return;
    }

    const cleanName = cleanTemplateText(draftName);
    const cleanSections = draftSections.map((s) => ({
      ...(targetId === 'new' ? {} : s.key ? { key: s.key } : {}),
      title: cleanTemplateText(s.title),
      hint: cleanTemplateText(s.hint),
    }));

    if (cleanSections.length < SECTIONS_MIN || cleanSections.length > SECTIONS_MAX) {
      showValidationAlert(t('meetings.admin.templates.error'), t('meetings.admin.templates.errorSectionsInvalid'));
      return;
    }
    if (!cleanName || cleanSections.some((s) => !s.title)) {
      showValidationAlert(t('meetings.admin.templates.error'), t('meetings.admin.templates.validationEmpty'));
      return;
    }
    if (
      Array.from(cleanName).length > TEMPLATE_NAME_MAX ||
      cleanSections.some(
        (s) =>
          Array.from(s.title).length > SECTION_TITLE_MAX ||
          Array.from(s.hint).length > SECTION_HINT_MAX,
      )
    ) {
      showValidationAlert(t('meetings.admin.templates.error'), t('meetings.admin.templates.errorSectionsInvalid'));
      return;
    }
    const titles = new Set(cleanSections.map((s) => normalizeSectionTitleKey(s.title)));
    if (titles.size !== cleanSections.length) {
      showValidationAlert(t('meetings.admin.templates.error'), t('meetings.admin.templates.validationDuplicate'));
      return;
    }

    const saveSeq = editorSeqRef.current;
    const actionToken = ++actionTokenRef.current;
    actingRef.current = true;
    setSubmitting(true);
    let ok = false;
    try {
      if (targetId === 'new') {
        ok = await onCreate({ name: cleanName, sections: cleanSections });
      } else {
        ok = await onUpdate(targetId, { name: cleanName, sections: cleanSections });
      }
    } catch {
      /* handled by modal */
    } finally {
      if (actionTokenRef.current === actionToken) {
        actingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
    }
    if (
      !mountedRef.current ||
      actionTokenRef.current !== actionToken ||
      editorSeqRef.current !== saveSeq
    ) {
      return;
    }
    if (ok) {
      setEditingId(null);
      setIsArchivedView(false);
      setDraftName('');
      setDraftSections([]);
    }
  }

  async function handleConfirmArchive(id: string) {
    if (actingRef.current || isReadOnly || isBusy) return;
    const existing = templates.find((tpl) => isSameTemplateId(tpl.id, id));
    if (!existing || existing.archived) {
      setConfirmArchiveId((prev) => (isSameTemplateId(prev, id) ? null : prev));
      return;
    }
    const actionToken = ++actionTokenRef.current;
    actingRef.current = true;
    setArchivingId(id);
    let ok = false;
    try {
      ok = await onArchive(id);
    } catch {
      /* handled by modal */
    } finally {
      if (actionTokenRef.current === actionToken) {
        actingRef.current = false;
        if (mountedRef.current) setArchivingId(null);
      }
    }
    if (!mountedRef.current || actionTokenRef.current !== actionToken) return;
    if (ok) {
      setConfirmArchiveId((prev) => (isSameTemplateId(prev, id) ? null : prev));
    }
  }

  async function handleRetry() {
    if (retryingRef.current || actingRef.current || isReadOnly || isBusy || isFetching) return;
    if (typeof query.refetch !== 'function') return;
    const retryToken = ++retryTokenRef.current;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await query.refetch();
    } catch {
      /* query.isError keeps the banner and Retry on screen */
    } finally {
      if (retryTokenRef.current === retryToken) {
        retryingRef.current = false;
        if (mountedRef.current) setRetrying(false);
      }
    }
  }

  const feedbackBanner =
    feedback && feedbackText !== '' ? (
      <View
        accessibilityRole="alert"
        accessibilityLiveRegion={feedback.tone === 'danger' ? 'assertive' : 'polite'}
      >
        <Banner tone={feedback.tone}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedbackText}</Body>
        </Banner>
      </View>
    ) : null;

  if (editingId !== null) {
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 16 }]}>
        <SectionHeading>
          {editingId === 'new'
            ? t('meetings.admin.templates.create')
            : isArchivedView
              ? t('meetings.admin.templates.view')
              : t('meetings.admin.templates.edit')}
        </SectionHeading>
        {feedbackBanner}

        <View style={{ gap: 4 }}>
          <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{t('meetings.admin.templates.name')}</Text>
          <TextInput
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={draftName}
            accessibilityLabel={t('meetings.admin.templates.name')}
            onChangeText={handleChangeDraftName}
            editable={!isBusy && !isArchivedView && !isReadOnly}
          />
          <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(draftName).length}/{TEMPLATE_NAME_MAX}</Text>
        </View>

        {draftSections.map((section, idx) => {
          const sectionLabel = t('meetings.admin.templates.section', { index: String(idx + 1) });
          const titleKey = normalizeSectionTitleKey(section.title);
          const isDuplicateTitle = titleKey !== '' && (sectionTitleCounts.get(titleKey) ?? 0) > 1;
          return (
            <View key={section.clientId} style={{ padding: 12, borderWidth: 1, borderColor: palette.border, borderRadius: 8, gap: 8 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{sectionLabel}</Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <View style={{ minWidth: 48, minHeight: 44 }}>
                    <LinkButton
                      label="↑"
                      accessibilityLabel={`${sectionLabel}: ${t('meetings.admin.templates.moveUp')}`}
                      onPress={() => handleMoveUp(idx)}
                      disabled={idx === 0 || isBusy || isArchivedView || isReadOnly}
                    />
                  </View>
                  <View style={{ minWidth: 48, minHeight: 44 }}>
                    <LinkButton
                      label="↓"
                      accessibilityLabel={`${sectionLabel}: ${t('meetings.admin.templates.moveDown')}`}
                      onPress={() => handleMoveDown(idx)}
                      disabled={idx === draftSections.length - 1 || isBusy || isArchivedView || isReadOnly}
                    />
                  </View>
                  <View style={{ minWidth: 48, minHeight: 44 }}>
                    <LinkButton
                      label="✕"
                      accessibilityLabel={`${sectionLabel}: ${t('meetings.admin.templates.remove')}`}
                      onPress={() => handleRemoveSection(idx)}
                      disabled={draftSections.length <= SECTIONS_MIN || isBusy || isArchivedView || isReadOnly}
                    />
                  </View>
                </View>
              </View>
              <TextInput
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
                value={section.title}
                onChangeText={(v) => handleUpdateSectionField(section.clientId, 'title', v)}
                placeholder={t('meetings.admin.templates.sectionTitle')}
                accessibilityLabel={`${sectionLabel}: ${t('meetings.admin.templates.sectionTitle')}`}
                placeholderTextColor={palette.muted}
                editable={!isBusy && !isArchivedView && !isReadOnly}
              />
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                {isDuplicateTitle ? (
                  <Text
                    accessibilityRole="alert"
                    accessibilityLiveRegion="polite"
                    style={[styles.meta, { color: palette.danger }]}
                  >
                    {t('meetings.admin.templates.validationDuplicate')}
                  </Text>
                ) : <View />}
                <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(section.title).length}/{SECTION_TITLE_MAX}</Text>
              </View>
              <TextInput
                style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 60 }]}
                value={section.hint}
                onChangeText={(v) => handleUpdateSectionField(section.clientId, 'hint', v)}
                placeholder={t('meetings.admin.templates.sectionHint')}
                accessibilityLabel={`${sectionLabel}: ${t('meetings.admin.templates.sectionHint')}`}
                placeholderTextColor={palette.muted}
                multiline
                editable={!isBusy && !isArchivedView && !isReadOnly}
              />
              <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(section.hint).length}/{SECTION_HINT_MAX}</Text>
            </View>
          );
        })}

        {!isArchivedView ? (
          <SecondaryButton
            label={t('meetings.admin.templates.addSection')}
            onPress={handleAddSection}
            disabled={draftSections.length >= SECTIONS_MAX || isBusy || isReadOnly}
          />
        ) : null}

        <View style={styles.actionsRow}>
          {!isArchivedView ? (
            <PrimaryButton
              label={t('meetings.admin.settings.save')}
              onPress={() => void handleSave()}
              busy={submitting}
              disabled={isBusy || isReadOnly}
            />
          ) : null}
          <SecondaryButton
            label={isArchivedView ? t('meetings.admin.close') : t('meetings.admin.cancel')}
            onPress={() => {
              if (actingRef.current || isBusy) return;
              editorSeqRef.current += 1;
              setEditingId(null);
              setIsArchivedView(false);
              setDraftName('');
              setDraftSections([]);
            }}
            disabled={isBusy}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 }]}>
      <SectionHeading>{t('meetings.admin.templates.title')}</SectionHeading>
      <Body tone="muted">{t('meetings.admin.templates.subtitle')}</Body>

      <Banner tone="warn">
        <Body tone="warning">{t('meetings.admin.templates.privacyNotice')}</Body>
      </Banner>
      <TextInput
        style={[styles.input, { color: palette.text, borderColor: palette.border }]}
        value={searchQuery}
        onChangeText={(value) => setSearchQuery(sliceByCodePoints(value, SEARCH_QUERY_MAX))}
        placeholder={t('meetings.admin.templates.search')}
        accessibilityLabel={t('meetings.admin.templates.search')}
        placeholderTextColor={palette.muted}
      />

      {query.data ? (
        <View style={{ gap: 8 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
            {t('meetings.admin.templates.capacity', { count: String(activeCount), max: String(TEMPLATES_ACTIVE_MAX) })}
          </Text>
          <View style={{ height: 8, borderRadius: 4, backgroundColor: palette.border, overflow: 'hidden' }} accessibilityRole="progressbar" accessibilityLabel={t('meetings.admin.templates.capacity', { count: String(activeCount), max: String(TEMPLATES_ACTIVE_MAX) })} accessibilityValue={{ min: 0, max: TEMPLATES_ACTIVE_MAX, now: Math.min(TEMPLATES_ACTIVE_MAX, Math.max(0, activeCount)) }}>
            <View style={{ height: 8, width: `${Math.min(1, Math.max(0, activeCount / TEMPLATES_ACTIVE_MAX)) * 100}%`, backgroundColor: activeCount >= TEMPLATES_ACTIVE_MAX ? palette.danger : palette.primary }} />
          </View>
        </View>
      ) : null}

      <View
        style={styles.actionsRow}
        accessibilityRole="radiogroup"
        accessibilityLabel={t('meetings.admin.templates.title')}
      >
        <ChoiceChip label={t('meetings.admin.links.filterAll', { count: String(templates.length) })} selected={filter === 'all'} onPress={() => setFilter('all')} />
        <ChoiceChip label={t('meetings.admin.templates.active')} selected={filter === 'active'} onPress={() => setFilter('active')} />
        <ChoiceChip label={t('meetings.admin.templates.archived')} selected={filter === 'archived'} onPress={() => setFilter('archived')} />
      </View>

      <PrimaryButton
        label={t('meetings.admin.templates.add')}
        onPress={handleAdd}
        disabled={isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX}
      />

      {query.isLoading ? (
        <ActivityIndicator
          color={palette.primary}
          accessibilityLabel={t('meetings.detail.audio.loading')}
        />
      ) : null}
      {feedbackBanner}
      {showLoadError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Banner tone="danger">
              <Body tone="danger">{t('meetings.admin.templates.error')}</Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              onPress={() => void handleRetry()}
              busy={retrying || isFetching}
              disabled={isReadOnly || isBusy || retrying || isFetching}
            />
          </View>
        </View>
      ) : null}

      {query.data && !showLoadError ? (
        <View style={{ gap: 10 }}>
          {filtered.length === 0 ? (
            <Body tone="muted">{t('meetings.admin.templates.empty')}</Body>
          ) : (
            filtered.map((tpl) => {
              const isConfirmingArchive = !tpl.archived && isSameTemplateId(confirmArchiveId, tpl.id);
              const isArchivingThis = isSameTemplateId(archivingId, tpl.id);
              return (
                <View key={tpl.id} style={{ padding: 12, borderWidth: 1, borderColor: palette.border, borderRadius: 8, gap: 8, opacity: tpl.archived ? 0.6 : 1 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{cleanTemplateText(tpl.name)}</Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.admin.templates.sectionCount', { count: String(templateSections(tpl).length) })}
                    {tpl.archived ? ' · ' + t('meetings.admin.templates.archived') : ''}
                  </Text>
                  {isConfirmingArchive ? (
                    <View style={{ gap: 8 }}>
                      <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                        <Banner tone="danger">
                          <Text style={[styles.body, { color: palette.danger, fontWeight: '700' }]}>
                            {t('meetings.admin.templates.archiveConfirmTitle')}
                          </Text>
                          <Body tone="danger">{t('meetings.admin.templates.archiveConfirmBody')}</Body>
                        </Banner>
                      </View>
                      <View style={styles.actionsRow}>
                        <DangerButton
                          label={t('meetings.admin.templates.archive')}
                          busy={isArchivingThis}
                          disabled={isReadOnly || isBusy}
                          onPress={() => void handleConfirmArchive(tpl.id)}
                        />
                        <SecondaryButton
                          label={t('meetings.admin.cancel')}
                          disabled={isBusy}
                          onPress={() => {
                            if (actingRef.current || isBusy) return;
                            setConfirmArchiveId(null);
                          }}
                        />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.actionsRow}>
                      {!tpl.archived ? (
                        <>
                          <SecondaryButton
                            label={t('meetings.admin.templates.edit')}
                            onPress={() => handleEdit(tpl)}
                            disabled={isReadOnly || isBusy}
                          />
                          <SecondaryButton
                            label={t('meetings.admin.templates.archive')}
                            onPress={() => {
                              if (actingRef.current || isReadOnly || isBusy) return;
                              setConfirmArchiveId(tpl.id);
                            }}
                            busy={isArchivingThis}
                            disabled={isReadOnly || isBusy}
                          />
                        </>
                      ) : (
                        <SecondaryButton
                          label={t('meetings.admin.templates.view')}
                          onPress={() => handleEdit(tpl)}
                          disabled={isBusy}
                        />
                      )}
                      <SecondaryButton
                        label={t('meetings.admin.templates.duplicate')}
                        onPress={() => handleDuplicate(tpl)}
                        disabled={isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX}
                      />
                    </View>
                  )}
                </View>
              );
            })
          )}
        </View>
      ) : null}
    </View>
  );
}
