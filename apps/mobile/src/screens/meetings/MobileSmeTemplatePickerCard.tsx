// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Vietnam SME Quick-Template Picker card for Mobile RecordMeetingScreen
// (Initiative 4L-3, issue #13009).
// Renders a compact horizontal chip bar for 8 Vietnam SME templates, a deterministic
// smart recommendation pill derived from title/project/customer (100% AI-off & offline),
// and a 1-tap "Chèn khung ghi chú" button appending structured section cues non-destructively
// into noteDraft / offline live notes.

import { useMemo } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import {
  NOTES_BODY_MAX,
  type BuiltInSummaryTemplate,
} from './recording-model.ts';
import {
  getSmeQuickTemplate,
  recommendSmeQuickTemplate,
  SME_QUICK_TEMPLATES,
  smeQuickTemplateCues,
  smeQuickTemplateDescription,
  smeQuickTemplateLabel,
  type SmeQuickTemplateId,
} from './sme-templates-scorecard-model.ts';

export interface MobileSmeTemplatePickerCardProps {
  title: string;
  projectName: string | null;
  customerName: string | null;
  hasProject: boolean;
  hasCustomer: boolean;
  selectedTemplateId: SmeQuickTemplateId | null;
  activeBuiltInTemplate: BuiltInSummaryTemplate;
  noteDraftLength: number;
  maxDraftChars?: number;
  locale: Locale;
  disabled?: boolean;
  scaffoldFeedback?: { tone: 'info' | 'warn'; text: string } | null;
  onSelectTemplate: (
    templateId: SmeQuickTemplateId,
    builtInTemplate: BuiltInSummaryTemplate,
  ) => void;
  onInsertScaffold: (templateId: SmeQuickTemplateId) => void;
}

function builtInTemplateLabel(tpl: BuiltInSummaryTemplate, locale: Locale): string {
  if (locale === 'en') {
    if (tpl === 'customer') return 'Customer';
    if (tpl === 'briefing') return 'Briefing';
    if (tpl === 'supplier') return 'Supplier';
    if (tpl === 'one_on_one') return '1:1';
    return 'General';
  }
  if (tpl === 'customer') return 'Khách hàng';
  if (tpl === 'briefing') return 'Giao ban';
  if (tpl === 'supplier') return 'Nhà cung cấp';
  if (tpl === 'one_on_one') return '1:1';
  return 'Chung';
}

export function MobileSmeTemplatePickerCard(props: MobileSmeTemplatePickerCardProps) {
  const {
    title,
    projectName,
    customerName,
    hasProject,
    hasCustomer,
    selectedTemplateId,
    activeBuiltInTemplate,
    noteDraftLength,
    maxDraftChars = NOTES_BODY_MAX,
    locale,
    disabled = false,
    scaffoldFeedback = null,
    onSelectTemplate,
    onInsertScaffold,
  } = props;
  const palette = usePalette();
  const isEn = locale === 'en';

  const recommendation = useMemo(
    () =>
      recommendSmeQuickTemplate({
        title,
        projectName,
        customerName,
        hasProject,
        hasCustomer,
      }),
    [title, projectName, customerName, hasProject, hasCustomer],
  );

  const recommendedTemplate = useMemo(
    () => getSmeQuickTemplate(recommendation.templateId),
    [recommendation.templateId],
  );
  const activeTemplateId = selectedTemplateId ?? recommendation.templateId;
  const activeTemplate = useMemo(
    () => getSmeQuickTemplate(activeTemplateId),
    [activeTemplateId],
  );

  const recommendedLabel = smeQuickTemplateLabel(recommendedTemplate, locale);
  const activeLabel = smeQuickTemplateLabel(activeTemplate, locale);
  const activeDesc = smeQuickTemplateDescription(activeTemplate, locale);
  const activeCues = smeQuickTemplateCues(activeTemplate, locale);

  const recommendationReasonText =
    recommendation.reason === 'title_keyword'
      ? isEn
        ? 'Matched from meeting title'
        : 'Gợi ý theo tiêu đề cuộc họp'
      : recommendation.reason === 'customer_context'
        ? isEn
          ? 'Matched from linked customer'
          : 'Gợi ý theo khách hàng đã chọn'
        : recommendation.reason === 'project_context'
          ? isEn
            ? 'Matched from linked project'
            : 'Gợi ý theo dự án đã chọn'
          : isEn
            ? 'Quick SME default'
            : 'Gợi ý mặc định cho SME';

  return (
    <View
      testID="sme-quick-template-picker-card"
      style={[
        styles.card,
        {
          borderColor: palette.border,
          backgroundColor: palette.background,
          gap: 10,
        },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>
          {isEn ? 'Vietnam SME Quick Templates' : 'Mẫu cuộc họp nhanh SME'}
        </SectionHeading>
        <Badge
          label={builtInTemplateLabel(activeBuiltInTemplate, locale)}
          tone="info"
        />
      </View>

      <Pressable
        testID="sme-template-recommendation-pill"
        accessibilityRole="button"
        accessibilityLabel={
          isEn
            ? `Apply recommended template ${recommendedLabel}`
            : `Áp dụng mẫu gợi ý ${recommendedLabel}`
        }
        accessibilityState={{
          selected: selectedTemplateId === recommendedTemplate.id,
          disabled,
        }}
        disabled={disabled}
        onPress={() =>
          onSelectTemplate(recommendedTemplate.id, recommendedTemplate.builtInTemplate)
        }
        style={{
          minHeight: 48,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: palette.primary,
          backgroundColor: palette.surface,
          paddingHorizontal: 12,
          paddingVertical: 8,
          justifyContent: 'center',
          gap: 2,
          opacity: disabled ? 0.55 : 1,
        }}
      >
        <Text style={[styles.meta, { color: palette.primary, fontWeight: '700' }]}>
          {isEn
            ? `Recommended: ${recommendedLabel}`
            : `Gợi ý nhanh: ${recommendedLabel}`}
        </Text>
        <Text style={[styles.meta, { color: palette.muted }]}>
          {recommendationReasonText}
        </Text>
      </Pressable>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
      >
        {SME_QUICK_TEMPLATES.map((tpl) => {
          const label = smeQuickTemplateLabel(tpl, locale);
          const selected = selectedTemplateId === tpl.id;
          return (
            <Pressable
              key={tpl.id}
              testID={`sme-template-chip-${tpl.id}`}
              accessibilityRole="button"
              accessibilityLabel={
                isEn ? `Select SME template ${label}` : `Chọn mẫu SME ${label}`
              }
              accessibilityState={{ selected, disabled }}
              disabled={disabled}
              onPress={() => onSelectTemplate(tpl.id, tpl.builtInTemplate)}
              style={{
                minHeight: 48,
                minWidth: 48,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: selected ? palette.primary : palette.border,
                backgroundColor: selected ? palette.primary : palette.surface,
                paddingHorizontal: 14,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: disabled ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: '600',
                  color: selected ? palette.primaryText : palette.text,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <View
        style={{
          borderWidth: 1,
          borderColor: palette.border,
          borderRadius: 10,
          padding: 10,
          backgroundColor: palette.surface,
          gap: 6,
        }}
      >
        <Body tone="muted">{activeDesc}</Body>
        <View style={{ gap: 2 }}>
          {activeCues.slice(0, 2).map((cue, idx) => (
            <Text key={`cue-${idx}`} style={[styles.meta, { color: palette.text }]}>
              {cue}
            </Text>
          ))}
          {activeCues.length > 2 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {isEn
                ? `+${activeCues.length - 2} more structured prompts`
                : `+${activeCues.length - 2} mục gợi ý ghi chú khác`}
            </Text>
          ) : null}
        </View>

        <View style={styles.actionsRow}>
          <SecondaryButton
            label={isEn ? 'Insert note scaffold' : 'Chèn khung ghi chú'}
            accessibilityLabel={
              isEn
                ? `Insert structured note scaffold for ${activeLabel}`
                : `Chèn khung ghi chú cho mẫu ${activeLabel}`
            }
            disabled={disabled}
            onPress={() => onInsertScaffold(activeTemplate.id)}
          />
        </View>

        {noteDraftLength > 0 ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {isEn
              ? `Prepared draft notes: ${noteDraftLength}/${maxDraftChars} chars`
              : `Bản nháp ghi chú sẵn sàng: ${noteDraftLength}/${maxDraftChars} ký tự`}
          </Text>
        ) : null}
      </View>

      {scaffoldFeedback ? (
        <Banner
          tone={scaffoldFeedback.tone}
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
        >
          <Body tone={scaffoldFeedback.tone === 'warn' ? 'warning' : 'normal'}>
            {scaffoldFeedback.text}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}
