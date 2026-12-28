// SPDX-License-Identifier: AGPL-3.0-only
// Curated Vietnamese OPC/SME starter preset gallery for 1-click flow creation via kernel.flow.create (#13542, Refs #13365).
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  STARTER_FLOW_PRESETS,
  flowI18nKey,
  type FlowPresetCategory,
  type StarterFlowPreset,
} from './flow-catalog.ts';

type PresetCategoryFilter = 'all' | FlowPresetCategory;

export function FlowTemplatesGallery({
  installedModules,
  isAdmin,
  installingKey,
  onQuickCreate,
  onCustomize,
}: {
  installedModules: readonly string[];
  isAdmin: boolean;
  installingKey: string | null;
  onQuickCreate: (preset: StarterFlowPreset, autoEnable: boolean) => void;
  onCustomize: (preset: StarterFlowPreset) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const tMod = useTranslations('modules');
  const [category, setCategory] = useState<PresetCategoryFilter>('all');

  const installedSet = useMemo(() => new Set(installedModules), [installedModules]);
  const presets = useMemo(
    () =>
      category === 'all'
        ? STARTER_FLOW_PRESETS
        : STARTER_FLOW_PRESETS.filter((preset) => preset.category === category),
    [category],
  );

  const categories: readonly PresetCategoryFilter[] = ['all', 'sales', 'finance', 'ops', 'support'];

  return (
    <div className="space-y-4" data-testid="flow-templates-gallery">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('templates.categoryAria')}>
        {categories.map((cat) => (
          <Button
            key={cat}
            type="button"
            variant={category === cat ? 'secondary' : 'outline'}
            size="sm"
            className="min-h-11 md:min-h-8"
            aria-pressed={category === cat}
            data-testid={`template-category-${cat}`}
            onClick={() => setCategory(cat)}
          >
            {t(`templates.categories.${cat}` as never)}
          </Button>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {presets.map((preset) => {
          const missingModules = preset.requiredModules.filter((mod) => !installedSet.has(mod));
          const allModulesReady = missingModules.length === 0;
          const busy = installingKey === preset.templateKey;

          return (
            <Card
              key={preset.templateKey}
              padding="md"
              className="flex flex-col justify-between gap-3"
              data-testid={`flow-preset-${preset.templateKey}`}
            >
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{t(`templates.categories.${preset.category}` as never)}</Badge>
                  {preset.hasAutoRun && <Badge variant="success">{t('guardrails.autoRunShort')}</Badge>}
                  {preset.hasProposal && <Badge variant="proposal">{t('guardrails.proposalOnlyShort')}</Badge>}
                  {preset.hasAiStep && <Badge variant="brand">{t('guardrails.aiMeteredShort')}</Badge>}
                </div>

                <div>
                  <h3 className="text-base font-medium text-foreground">
                    {t(`presets.${preset.templateKey}.title` as never)}
                  </h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t(`presets.${preset.templateKey}.summary` as never)}
                  </p>
                </div>

                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>
                    <span className="font-medium text-foreground">{t('templates.triggerLabel')}:</span>{' '}
                    {t(`triggers.${flowI18nKey(preset.triggerEvent)}` as never)}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{t('templates.modulesLabel')}:</span>
                    {preset.requiredModules.map((mod) => {
                      const active = installedSet.has(mod);
                      return (
                        <Badge key={mod} variant={active ? 'secondary' : 'warning'}>
                          {tMod(mod as never)}
                          {!active ? ` · ${t('templates.moduleOff')}` : ''}
                        </Badge>
                      );
                    })}
                  </div>
                </div>
              </div>

              {isAdmin && (
                <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    loading={busy}
                    disabled={busy}
                    data-testid={`preset-enable-btn-${preset.templateKey}`}
                    onClick={() => onQuickCreate(preset, allModulesReady)}
                  >
                    {allModulesReady ? t('templates.enableNow') : t('templates.createDraft')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    disabled={busy}
                    data-testid={`preset-customize-btn-${preset.templateKey}`}
                    onClick={() => onCustomize(preset)}
                  >
                    {t('templates.customize')}
                  </Button>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
