// SPDX-License-Identifier: AGPL-3.0-only
// Compact template picker shared by Campaign and Sequence composers (#13810):
// loads immutable published org campaign template versions (managers only) and starter templates.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { EmailBlock, EmailTemplateLocale } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Field } from './ui.tsx';
import { orpc, queryClient } from '../lib/api.ts';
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
  getApplyEpoch,
  resetKey,
  idPrefix = 'email-template-picker',
  testIdPrefix = 'email-template-picker',
}: {
  locale: EmailTemplateLocale;
  canLoadOrgTemplates: boolean;
  active: boolean;
  onApplyTemplate: (seed: EmailTemplateSeed) => void;
  getApplyEpoch?: (() => number) | undefined;
  resetKey?: string | number | null | undefined;
  idPrefix?: string;
  testIdPrefix?: string;
}) {
  const t = useTranslations('email.templates');
  const [selectedKey, setSelectedKey] = useState('');
  const [loadingVersion, setLoadingVersion] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const requestEpochRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestEpochRef.current += 1;
    setLoadingVersion(false);
    if (!active) {
      setLoadError(null);
      setSelectedKey('');
    }
  }, [active, resetKey]);

  const orgTemplatesQuery = useQuery({
    ...orpc.email.templates.queryOptions(),
    enabled: active && canLoadOrgTemplates,
  });

  const startersQuery = useQuery({
    ...orpc.email.templateStarters.queryOptions({ input: { locale } }),
    enabled: active,
  });

  const publishedTemplates = (orgTemplatesQuery.data?.templates ?? []).filter(
    (tpl) => tpl.kind === 'campaign' && !tpl.archivedAt && tpl.publishedVersion !== null,
  );
  const starters = startersQuery.data?.starters ?? [];

  const handleApply = async () => {
    if (!selectedKey || loadingVersion) return;
    setLoadError(null);
    if (selectedKey.startsWith('org:')) {
      const id = selectedKey.slice(4);
      const tpl = publishedTemplates.find((item) => item.id === id);
      if (!tpl || tpl.publishedVersion === null) return;
      const myEpoch = requestEpochRef.current + 1;
      requestEpochRef.current = myEpoch;
      const callerEpoch = getApplyEpoch ? getApplyEpoch() : null;
      setLoadingVersion(true);
      try {
        // Fetch the immutable published version instead of reading mutable draft fields from template.list.
        const detail = await queryClient.fetchQuery(
          orpc.email.template.queryOptions({ input: { id: tpl.id } }),
        );
        // Drop stale result if sheet closed, draft switched, or user edited while fetching.
        if (
          !mountedRef.current ||
          !activeRef.current ||
          requestEpochRef.current !== myEpoch ||
          (getApplyEpoch && callerEpoch !== null && getApplyEpoch() !== callerEpoch)
        ) {
          return;
        }
        const published = detail.versions.find((v) => v.version === tpl.publishedVersion);
        if (!published) {
          setLoadError(t('pickerLoadError'));
          return;
        }
        onApplyTemplate({
          name: tpl.name,
          locale: tpl.locale,
          subject: published.subject,
          preheader: published.preheader,
          blocks: structuredClone(published.blocks),
          aiDrafted: tpl.aiDrafted,
        });
        setSelectedKey('');
      } catch {
        if (mountedRef.current && activeRef.current && requestEpochRef.current === myEpoch) {
          setLoadError(t('pickerLoadError'));
        }
      } finally {
        if (mountedRef.current && requestEpochRef.current === myEpoch) {
          setLoadingVersion(false);
        }
      }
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
  const queryError =
    (canLoadOrgTemplates && orgTemplatesQuery.isError) || startersQuery.isError ? t('loadError') : null;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3" data-testid={testIdPrefix}>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('pickerLabel')} id={idPrefix} className="min-w-56 flex-1">
          {(control) => (
            <NativeSelect
              {...control}
              className="min-h-11 w-full"
              value={selectedKey}
              disabled={(!hasOptions && isLoading) || loadingVersion}
              onChange={(e) => {
                setLoadError(null);
                setSelectedKey(e.target.value);
              }}
              data-testid={`${testIdPrefix}-select`}
            >
              <NativeSelectOption value="">
                {hasOptions || isLoading ? t('pickerPlaceholder') : t('pickerEmpty')}
              </NativeSelectOption>
              {publishedTemplates.length > 0 && (
                <optgroup label={t('pickerGroupPublished')}>
                  {publishedTemplates.map((tpl) => (
                    <NativeSelectOption key={`org:${tpl.id}`} value={`org:${tpl.id}`}>
                      {`${tpl.name} (v${tpl.publishedVersion}, ${tpl.locale.toUpperCase()})`}
                    </NativeSelectOption>
                  ))}
                </optgroup>
              )}
              {starters.length > 0 && (
                <optgroup label={t('pickerGroupStarters')}>
                  {starters.map((starter) => (
                    <NativeSelectOption key={`starter:${starter.id}`} value={`starter:${starter.id}`}>
                      {`${starter.name} (${starter.locale.toUpperCase()})`}
                    </NativeSelectOption>
                  ))}
                </optgroup>
              )}
            </NativeSelect>
          )}
        </Field>
        <Button
          type="button"
          variant="outline"
          className={TOUCH_BUTTON}
          disabled={!selectedKey || loadingVersion}
          onClick={() => void handleApply()}
          data-testid={`${testIdPrefix}-apply`}
        >
          {t('pickerApplyButton')}
        </Button>
      </div>
      {(loadError || queryError) && <ErrorText>{loadError ?? queryError}</ErrorText>}
    </div>
  );
}
