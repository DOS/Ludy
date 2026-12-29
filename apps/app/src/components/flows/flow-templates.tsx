// SPDX-License-Identifier: AGPL-3.0-only
// Starter template gallery: the curated catalog the server ships (`flows.templatesList`), installed in one click through
// `flows.installTemplate` (#13613, Refs #13365, docs/plan/ludy-flows.md sections 7 and 8).
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { FLOW_TEMPLATE_CATEGORIES, type FlowTemplateCategory, type FlowTemplateView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { flowI18nKey } from './flow-catalog.ts';

type TemplateCategoryFilter = 'all' | FlowTemplateCategory;

const CATEGORY_FILTERS: readonly TemplateCategoryFilter[] = ['all', ...FLOW_TEMPLATE_CATEGORIES];

export function FlowTemplatesGallery({
  templates,
  isAdmin,
  installingKey,
  customizingKey = null,
  onInstall,
  onCustomize,
  onShowInstalled,
}: {
  templates: readonly FlowTemplateView[];
  isAdmin: boolean;
  installingKey: string | null;
  customizingKey?: string | null;
  onInstall: (template: FlowTemplateView) => void;
  onCustomize: (template: FlowTemplateView) => void;
  onShowInstalled: () => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const tMod = useTranslations('modules');
  const english = useLocale() === 'en';
  const [category, setCategory] = useState<TemplateCategoryFilter>('all');

  const visible = useMemo(
    () => (category === 'all' ? templates : templates.filter((template) => template.category === category)),
    [category, templates],
  );

  return (
    <div className="space-y-4" data-testid="flow-templates-gallery">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('templates.categoryAria')}>
        {CATEGORY_FILTERS.map((cat) => (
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
        {visible.map((template) => {
          const title = english ? template.titleEn : template.titleVi;
          const titleId = `flow-template-title-${template.templateKey}`;
          const missing = new Set(template.missingModules);
          const installed = template.installedFlowIds.length > 0;
          const busy = installingKey !== null || customizingKey !== null;

          return (
            <Card
              key={template.templateKey}
              padding="md"
              className="flex flex-col justify-between gap-3"
              data-testid={`flow-template-${template.templateKey}`}
            >
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {installed && <Badge variant="secondary">{t('templates.installed')}</Badge>}
                  <Badge variant="outline">{t(`templates.categories.${template.category}` as never)}</Badge>
                  {template.autoActionCount > 0 && <Badge variant="success">{t('guardrails.autoRunShort')}</Badge>}
                  {template.proposalActionCount > 0 && (
                    <Badge variant="proposal">{t('guardrails.proposalOnlyShort')}</Badge>
                  )}
                  {template.hasAiStep && <Badge variant="brand">{t('guardrails.aiMeteredShort')}</Badge>}
                </div>

                <div>
                  <h3 id={titleId} className="text-base font-medium text-foreground">
                    {title}
                  </h3>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {english ? template.descriptionEn : template.descriptionVi}
                  </p>
                </div>

                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>
                    <span className="font-medium text-foreground">{t('templates.triggerLabel')}:</span>{' '}
                    {t(`triggers.${flowI18nKey(template.triggerEvent)}` as never)}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{t('templates.modulesLabel')}:</span>
                    {template.requiredModules.map((mod) => (
                      <Badge key={mod} variant={missing.has(mod) ? 'warning' : 'secondary'}>
                        {tMod(mod as never)}
                        {missing.has(mod) ? ` · ${t('templates.moduleOff')}` : ''}
                      </Badge>
                    ))}
                  </div>
                </div>
              </div>

              {isAdmin && (
                <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
                  {installed ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      aria-describedby={titleId}
                      data-testid={`template-show-btn-${template.templateKey}`}
                      onClick={onShowInstalled}
                    >
                      {t('templates.showInstalled')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      loading={installingKey === template.templateKey}
                      disabled={busy}
                      aria-describedby={titleId}
                      data-testid={`template-install-btn-${template.templateKey}`}
                      onClick={() => onInstall(template)}
                    >
                      {template.readyForOrg ? t('templates.enableNow') : t('templates.createDraft')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    loading={customizingKey === template.templateKey}
                    disabled={busy}
                    aria-describedby={titleId}
                    data-testid={`template-customize-btn-${template.templateKey}`}
                    onClick={() => onCustomize(template)}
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
