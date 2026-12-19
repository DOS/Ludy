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
  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const nextSectionClientIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const templates = useMemo(() => query.data?.templates ?? [], [query.data?.templates]);
  const activeCount = templates.filter((tpl) => !tpl.archived).length;
  const isBusy = submitting || archivingId !== null;

  useEffect(() => {
    if (confirmArchiveId === null || archivingId !== null) return;
    if (isReadOnly) {
      setConfirmArchiveId(null);
      return;
    }
    const target = templates.find((tpl) => tpl.id === confirmArchiveId);
    if (!target || target.archived) {
      setConfirmArchiveId(null);
    }
  }, [archivingId, confirmArchiveId, isReadOnly, templates]);

  const filtered = useMemo(() => {
    let res = templates;
    if (filter === 'active') res = res.filter((tpl) => !tpl.archived);
    if (filter === 'archived') res = res.filter((tpl) => tpl.archived);
    if (searchQuery.trim().length > 0) {
      const q = removeDiacritics(searchQuery.trim());
      res = res.filter((tpl) => removeDiacritics(tpl.name).includes(q));
    }
    return res;
  }, [templates, filter, searchQuery]);

  function handleAdd() {
    if (actingRef.current || isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX) return;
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
    setConfirmArchiveId(null);
    setIsArchivedView(archived);
    setEditingId(tpl.id);
    setDraftName(tpl.name);
    setDraftSections(tpl.sections.map((s, i) => ({ ...s, clientId: s.key ?? `e-${i}` })));
  }

  function handleDuplicate(tpl: MinutesTemplateView) {
    if (actingRef.current || isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX) return;
    setConfirmArchiveId(null);
    setIsArchivedView(false);
    setEditingId('new');
    setDraftName(
      Array.from(`${tpl.name}${t('meetings.admin.templates.copySuffix')}`)
        .slice(0, TEMPLATE_NAME_MAX)
        .join(''),
    );
    setDraftSections(tpl.sections.map((s, i) => ({ title: s.title, hint: s.hint, clientId: `d-${i}` })));
  }

  function handleAddSection() {
    if (isBusy || isArchivedView || isReadOnly || draftSections.length >= SECTIONS_MAX) return;
    setDraftSections([
      ...draftSections,
      { title: '', hint: '', clientId: `new-${++nextSectionClientIdRef.current}` },
    ]);
  }

  function handleRemoveSection(index: number) {
    if (isBusy || isArchivedView || isReadOnly || draftSections.length <= SECTIONS_MIN) return;
    const next = [...draftSections];
    next.splice(index, 1);
    setDraftSections(next);
  }

  function handleMoveUp(index: number) {
    if (isBusy || isArchivedView || isReadOnly || index === 0) return;
    const next = [...draftSections];
    const prev = next[index - 1];
    const curr = next[index];
    if (prev && curr) {
      next[index - 1] = curr;
      next[index] = prev;
    }
    setDraftSections(next);
  }

  function handleMoveDown(index: number) {
    if (isBusy || isArchivedView || isReadOnly || index === draftSections.length - 1) return;
    const next = [...draftSections];
    const curr = next[index];
    const following = next[index + 1];
    if (curr && following) {
      next[index] = following;
      next[index + 1] = curr;
    }
    setDraftSections(next);
  }

  async function handleSave() {
    if (actingRef.current || isReadOnly || isBusy || isArchivedView || editingId === null) return;
    const targetId = editingId;
    const cleanName = cleanTemplateText(draftName);
    const cleanSections = draftSections.map((s) => ({
      ...(targetId === 'new' ? {} : s.key ? { key: s.key } : {}),
      title: cleanTemplateText(s.title),
      hint: cleanTemplateText(s.hint),
    }));

    if (cleanSections.length < SECTIONS_MIN || cleanSections.length > SECTIONS_MAX) {
      Alert.alert(t('meetings.admin.templates.error'), t('meetings.admin.templates.errorSectionsInvalid'));
      return;
    }
    if (!cleanName || cleanSections.some((s) => !s.title)) {
      Alert.alert(t('meetings.admin.templates.error'), t('meetings.admin.templates.validationEmpty'));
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
      Alert.alert(t('meetings.admin.templates.error'), t('meetings.admin.templates.errorSectionsInvalid'));
      return;
    }
    const titles = new Set(cleanSections.map((s) => s.title.toLowerCase()));
    if (titles.size !== cleanSections.length) {
      Alert.alert(t('meetings.admin.templates.error'), t('meetings.admin.templates.validationDuplicate'));
      return;
    }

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
      actingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
    if (!mountedRef.current) return;
    if (ok) {
      setEditingId(null);
      setIsArchivedView(false);
    }
  }

  async function handleConfirmArchive(id: string) {
    if (actingRef.current || isReadOnly || isBusy) return;
    actingRef.current = true;
    setArchivingId(id);
    let ok = false;
    try {
      ok = await onArchive(id);
    } catch {
      /* handled by modal */
    } finally {
      actingRef.current = false;
      if (mountedRef.current) setArchivingId(null);
    }
    if (!mountedRef.current) return;
    if (ok) {
      setConfirmArchiveId(null);
    }
  }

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
        {feedback ? (
          <Banner tone={feedback.tone}>
            <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
          </Banner>
        ) : null}

        <View style={{ gap: 4 }}>
          <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{t('meetings.admin.templates.name')}</Text>
          <TextInput
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={draftName}
            accessibilityLabel={t('meetings.admin.templates.name')}
            onChangeText={setDraftName}
            maxLength={TEMPLATE_NAME_MAX}
            editable={!isBusy && !isArchivedView && !isReadOnly}
          />
          <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(draftName).length}/{TEMPLATE_NAME_MAX}</Text>
        </View>

        {draftSections.map((section, idx) => (
          <View key={section.clientId} style={{ padding: 12, borderWidth: 1, borderColor: palette.border, borderRadius: 8, gap: 8 }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{t('meetings.admin.templates.section', { index: String(idx + 1) })}</Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <View style={{ minWidth: 48 }}><LinkButton label="↑" accessibilityLabel={t('meetings.admin.templates.moveUp')} onPress={() => handleMoveUp(idx)} disabled={idx === 0 || isBusy || isArchivedView || isReadOnly} /></View>
                <View style={{ minWidth: 48 }}><LinkButton label="↓" accessibilityLabel={t('meetings.admin.templates.moveDown')} onPress={() => handleMoveDown(idx)} disabled={idx === draftSections.length - 1 || isBusy || isArchivedView || isReadOnly} /></View>
                <View style={{ minWidth: 48 }}><LinkButton label="✕" accessibilityLabel={t('meetings.admin.templates.remove')} onPress={() => handleRemoveSection(idx)} disabled={draftSections.length <= SECTIONS_MIN || isBusy || isArchivedView || isReadOnly} /></View>
              </View>
            </View>
            <TextInput
              style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              value={section.title}
              onChangeText={(v) => {
                const next = [...draftSections];
                const curr = next[idx];
                if (curr) {
                  next[idx] = { ...curr, title: v };
                  setDraftSections(next);
                }
              }}
              placeholder={t('meetings.admin.templates.sectionTitle')}
              accessibilityLabel={t('meetings.admin.templates.sectionTitle')}
              placeholderTextColor={palette.muted}
              maxLength={SECTION_TITLE_MAX}
              editable={!isBusy && !isArchivedView && !isReadOnly}
            />
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              {draftSections.filter((s) => cleanTemplateText(s.title).toLowerCase() === cleanTemplateText(section.title).toLowerCase() && cleanTemplateText(section.title) !== '').length > 1 ? (
                <Text style={[styles.meta, { color: palette.danger }]}>{t('meetings.admin.templates.validationDuplicate')}</Text>
              ) : <View />}
              <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(section.title).length}/{SECTION_TITLE_MAX}</Text>
            </View>
            <TextInput
              style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 60 }]}
              value={section.hint}
              onChangeText={(v) => {
                const next = [...draftSections];
                const curr = next[idx];
                if (curr) {
                  next[idx] = { ...curr, hint: v };
                  setDraftSections(next);
                }
              }}
              placeholder={t('meetings.admin.templates.sectionHint')}
              accessibilityLabel={t('meetings.admin.templates.sectionHint')}
              placeholderTextColor={palette.muted}
              multiline
              maxLength={SECTION_HINT_MAX}
              editable={!isBusy && !isArchivedView && !isReadOnly}
            />
            <Text style={[styles.meta, { color: palette.muted, textAlign: 'right' }]}>{Array.from(section.hint).length}/{SECTION_HINT_MAX}</Text>
          </View>
        ))}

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
              setEditingId(null);
              setIsArchivedView(false);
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
        onChangeText={setSearchQuery}
        placeholder={t('meetings.admin.templates.search')}
        accessibilityLabel={t('meetings.admin.templates.search')}
        placeholderTextColor={palette.muted}
      />

      {query.data ? (
        <View style={{ gap: 8 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
            {t('meetings.admin.templates.capacity', { count: String(activeCount), max: String(TEMPLATES_ACTIVE_MAX) })}
          </Text>
          <View style={{ height: 8, borderRadius: 4, backgroundColor: palette.border, overflow: 'hidden' }} accessibilityRole="progressbar" accessibilityLabel={t('meetings.admin.templates.capacity', { count: String(activeCount), max: String(TEMPLATES_ACTIVE_MAX) })} accessibilityValue={{ min: 0, max: TEMPLATES_ACTIVE_MAX, now: activeCount }}>
            <View style={{ height: 8, width: `${Math.min(1, Math.max(0, activeCount / TEMPLATES_ACTIVE_MAX)) * 100}%`, backgroundColor: activeCount >= TEMPLATES_ACTIVE_MAX ? palette.danger : palette.primary }} />
          </View>
        </View>
      ) : null}

      <View style={styles.actionsRow}>
        <ChoiceChip label={t('meetings.admin.links.filterAll', { count: String(templates.length) })} selected={filter === 'all'} onPress={() => setFilter('all')} />
        <ChoiceChip label={t('meetings.admin.templates.active')} selected={filter === 'active'} onPress={() => setFilter('active')} />
        <ChoiceChip label={t('meetings.admin.templates.archived')} selected={filter === 'archived'} onPress={() => setFilter('archived')} />
      </View>

      <PrimaryButton
        label={t('meetings.admin.templates.add')}
        onPress={handleAdd}
        disabled={isReadOnly || isBusy || activeCount >= TEMPLATES_ACTIVE_MAX}
      />

      {query.isLoading ? <ActivityIndicator color={palette.primary} /> : null}
      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
        </Banner>
      ) : null}
      {query.isError ? (
        <Banner tone="danger">
          <Body tone="danger">{t('meetings.admin.links.error')}</Body>
        </Banner>
      ) : null}

      {query.data ? (
        <View style={{ gap: 10 }}>
          {filtered.length === 0 ? (
            <Body tone="muted">{t('meetings.admin.templates.empty')}</Body>
          ) : (
            filtered.map((tpl) => {
              const isConfirmingArchive = !tpl.archived && confirmArchiveId === tpl.id;
              const isArchivingThis = archivingId === tpl.id;
              return (
                <View key={tpl.id} style={{ padding: 12, borderWidth: 1, borderColor: palette.border, borderRadius: 8, gap: 8, opacity: tpl.archived ? 0.6 : 1 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: 'bold' }]}>{tpl.name}</Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.admin.templates.sectionCount', { count: String(tpl.sections.length) })}
                    {tpl.archived ? ' · ' + t('meetings.admin.templates.archived') : ''}
                  </Text>
                  {isConfirmingArchive ? (
                    <View style={{ gap: 8 }}>
                      <Banner tone="danger">
                        <Text style={[styles.body, { color: palette.danger, fontWeight: '700' }]}>
                          {t('meetings.admin.templates.archiveConfirmTitle')}
                        </Text>
                        <Body tone="danger">{t('meetings.admin.templates.archiveConfirmBody')}</Body>
                      </Banner>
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
