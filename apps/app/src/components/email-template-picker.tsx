// SPDX-License-Identifier: AGPL-3.0-only
// Compact template picker shared by Campaign and Sequence composers (#13810):
// loads published org campaign templates (managers only) and starter templates for the active locale.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { EmailBlock, EmailTemplateLocale, LocalizationPack } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Field } from './ui.tsx';
import { orpc } from '../lib/api.ts';
import { resolveEmailDefaultPack } from '../lib/email-defaults.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export interface EmailTemplateSeed {
  name: string;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
  aiDrafted: boolean;
}

export function EmailTemplatePicker({
  locale,
  canLoadOrgTemplates,
  active,
  onApplyTemplate,
  idPrefix = 'email-template-picker',
  testIdPrefix = 'email-template-picker',
  localizationPack,
}: {
  locale: EmailTemplateLocale;
  canLoadOrgTemplates: boolean;
  active: boolean;
  onApplyTemplate: (seed: EmailTemplateSeed) => void;
  idPrefix?: string;
  testIdPrefix?: string;
  localizationPack?: LocalizationPack | undefined;
}) {
  const t = useTranslations('email.templates');
  const [selectedKey, setSelectedKey] = useState('');
  const effectivePack = resolveEmailDefaultPack(localizationPack);
  const starterLocale: EmailTemplateLocale = effectivePack === 'global' && !locale ? 'en' : locale;

  const orgTemplatesQuery = useQuery({
    ...orpc.email.templates.queryOptions(),
    enabled: active && canLoadOrgTemplates,
  });

  const startersQuery = useQuery({
    ...orpc.email.templateStarters.queryOptions({ input: { locale: starterLocale } }),
    enabled: active,
  });

  const publishedTemplates = (orgTemplatesQuery.data?.templates ?? []).filter(
    (tpl) => tpl.kind === 'campaign' && !tpl.archivedAt && tpl.publishedVersion !== null,
  );
  const starters = startersQuery.data?.starters ?? [];

  const handleApply = () => {
    if (!selectedKey) return;
    if (selectedKey.startsWith('org:')) {
      const id = selectedKey.slice(4);
      const tpl = publishedTemplates.find((item) => item.id === id);
      if (!tpl) return;
      onApplyTemplate({
        name: tpl.name,
        locale: tpl.locale,
        subject: tpl.subject,
        preheader: tpl.preheader,
        blocks: structuredClone(tpl.blocks),
        aiDrafted: tpl.aiDrafted,
      });
      setSelectedKey('');
      return;
    }
    if (selectedKey.startsWith('starter:')) {
      const starterId = selectedKey.slice(8);
      const starter = starters.find((item) => item.id === starterId);
      if (!starter) return;
      onApplyTemplate({
        name: starter.name,
        locale: starter.locale,
        subject: starter.subject,
        preheader: starter.preheader,
        blocks: structuredClone(starter.blocks),
        aiDrafted: false,
      });
      setSelectedKey('');
    }
  };

  const hasOptions = publishedTemplates.length > 0 || starters.length > 0;
  const isLoading = (canLoadOrgTemplates && orgTemplatesQuery.isPending) || startersQuery.isPending;

  return (
    <div
      className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-muted/20 p-3"
      data-testid={testIdPrefix}
    >
      <Field label={t('pickerLabel')} id={idPrefix} className="min-w-56 flex-1">
        {(control) => (
          <NativeSelect
            {...control}
            className="min-h-11 w-full"
            value={selectedKey}
            disabled={!hasOptions && isLoading}
            onChange={(e) => setSelectedKey(e.target.value)}
            data-testid={`${testIdPrefix}-select`}
          >
            <NativeSelectOption value="">
              {hasOptions || isLoading ? t('pickerPlaceholder') : t('pickerEmpty')}
            </NativeSelectOption>
            {publishedTemplates.map((tpl) => (
              <NativeSelectOption key={`org:${tpl.id}`} value={`org:${tpl.id}`}>
                {`${t('pickerGroupPublished')}: ${tpl.name} (v${tpl.publishedVersion}, ${tpl.locale.toUpperCase()})`}
              </NativeSelectOption>
            ))}
            {starters.map((starter) => (
              <NativeSelectOption key={`starter:${starter.id}`} value={`starter:${starter.id}`}>
                {`${t('pickerGroupStarters')}: ${starter.name} (${starter.locale.toUpperCase()})`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Button
        type="button"
        variant="outline"
        className={TOUCH_BUTTON}
        disabled={!selectedKey}
        onClick={handleApply}
        data-testid={`${testIdPrefix}-apply`}
      >
        {t('pickerApplyButton')}
      </Button>
    </div>
  );
}
