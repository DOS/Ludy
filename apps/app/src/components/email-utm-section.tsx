// SPDX-License-Identifier: AGPL-3.0-only
// Compact collapsible UTM attribution section (DisclosureCard + Switch + 4 inputs + live tagged URL preview)
// shared by EmailCampaignsPanel and EmailSequencesPanel (#8945).
import { useTranslations } from 'use-intl';
import {
  EMAIL_UTM_DEFAULT_MEDIUM,
  EMAIL_UTM_DEFAULT_SOURCE,
  EMAIL_UTM_MAX_LENGTH,
  appendUtmParams,
  isValidUtmParam,
  resolveEmailUtmParams,
  slugifyUtmParam,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Switch } from '@ludy/ui/components/switch';
import { ErrorText, Field } from './ui.tsx';
import { defaultEmailUtmSampleUrl } from '../lib/email-defaults.ts';

export const DEFAULT_UTM_SAMPLE_URL = defaultEmailUtmSampleUrl({ localizationPack: 'vn' });
export { defaultEmailUtmSampleUrl };

export interface EmailUtmDraftValues {
  readonly utmEnabled: boolean;
  readonly utmSource: string;
  readonly utmMedium: string;
  readonly utmCampaign: string;
  readonly utmContent: string;
}

export function hasInvalidUtmInputs(values: EmailUtmDraftValues): boolean {
  const fields = [values.utmSource, values.utmMedium, values.utmCampaign, values.utmContent];
  return fields.some((raw) => {
    const trimmed = raw.trim();
    return trimmed.length > 0 && !isValidUtmParam(trimmed);
  });
}

export function buildUtmSavePayload(values: EmailUtmDraftValues): {
  utmEnabled: boolean;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
} {
  const clean = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!values.utmEnabled && !isValidUtmParam(trimmed)) return null;
    return trimmed;
  };
  return {
    utmEnabled: values.utmEnabled,
    utmSource: clean(values.utmSource),
    utmMedium: clean(values.utmMedium),
    utmCampaign: clean(values.utmCampaign),
    utmContent: clean(values.utmContent),
  };
}

function resolveSampleBaseUrl(candidate?: string, localizationPack?: LocalizationPack): string {
  const fallback = defaultEmailUtmSampleUrl({ localizationPack });
  if (!candidate) return fallback;
  const trimmed = candidate.trim();
  if (!/^https?:\/\//i.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname && !parsed.pathname.startsWith('/-/u/')) {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export interface EmailUtmSectionProps extends EmailUtmDraftValues {
  readonly testIdPrefix: string;
  readonly onUtmEnabledChange: (enabled: boolean) => void;
  readonly onUtmSourceChange: (value: string) => void;
  readonly onUtmMediumChange: (value: string) => void;
  readonly onUtmCampaignChange: (value: string) => void;
  readonly onUtmContentChange: (value: string) => void;
  readonly fallbackName: string;
  readonly fallbackCampaignSlug: 'campaign' | 'sequence';
  readonly defaultContentValue?: string | null | undefined;
  readonly contentPlaceholder?: string | undefined;
  readonly sampleUrl?: string | undefined;
  readonly localizationPack?: LocalizationPack | undefined;
  readonly defaultOpen?: boolean | undefined;
}

export function EmailUtmSection({
  testIdPrefix,
  utmEnabled,
  utmSource,
  utmMedium,
  utmCampaign,
  utmContent,
  onUtmEnabledChange,
  onUtmSourceChange,
  onUtmMediumChange,
  onUtmCampaignChange,
  onUtmContentChange,
  fallbackName,
  fallbackCampaignSlug,
  defaultContentValue,
  contentPlaceholder,
  sampleUrl,
  localizationPack,
  defaultOpen = false,
}: EmailUtmSectionProps) {
  const t = useTranslations('email.utm');
  const autoCampaignSlug = slugifyUtmParam(fallbackName, fallbackCampaignSlug);
  const resolved = resolveEmailUtmParams(
    {
      utmEnabled,
      utmSource: utmSource.trim() || null,
      utmMedium: utmMedium.trim() || null,
      utmCampaign: utmCampaign.trim() || null,
      utmContent: utmContent.trim() || null,
    },
    {
      name: fallbackName,
      fallbackCampaign: fallbackCampaignSlug,
      defaultContent: defaultContentValue ?? null,
    },
  );
  const baseUrl = resolveSampleBaseUrl(sampleUrl, localizationPack);
  const previewUrl = appendUtmParams(baseUrl, resolved);
  const invalidParam = hasInvalidUtmInputs({ utmEnabled, utmSource, utmMedium, utmCampaign, utmContent });

  return (
    <DisclosureCard
      title={t('sectionTitle')}
      summary={utmEnabled ? `${resolved?.utm_source ?? EMAIL_UTM_DEFAULT_SOURCE} / ${resolved?.utm_campaign ?? autoCampaignSlug}` : t('summaryOff')}
      badge={
        <Badge variant={utmEnabled ? 'secondary' : 'outline'} data-testid={`${testIdPrefix}-badge`}>
          {utmEnabled ? t('badgeOn') : t('badgeOff')}
        </Badge>
      }
      defaultOpen={defaultOpen}
      data-testid={`${testIdPrefix}-section`}
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor={`${testIdPrefix}-toggle`}
              className="inline-flex min-h-11 cursor-pointer items-center text-sm font-medium text-foreground"
            >
              {t('toggleLabel')}
            </label>
            <InfoPopover label={t('infoAria')} title={t('sectionTitle')}>
              {t('infoBody')}
            </InfoPopover>
          </div>
          <Switch
            id={`${testIdPrefix}-toggle`}
            checked={utmEnabled}
            data-testid={`${testIdPrefix}-toggle`}
            onCheckedChange={(checked) => onUtmEnabledChange(Boolean(checked))}
          />
        </div>

        {utmEnabled && (
          <div className="space-y-3 border-t border-border pt-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('sourceLabel')} id={`${testIdPrefix}-source`}>
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    maxLength={EMAIL_UTM_MAX_LENGTH}
                    value={utmSource}
                    placeholder={EMAIL_UTM_DEFAULT_SOURCE}
                    data-testid={`${testIdPrefix}-source`}
                    onChange={(e) => onUtmSourceChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('mediumLabel')} id={`${testIdPrefix}-medium`}>
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    maxLength={EMAIL_UTM_MAX_LENGTH}
                    value={utmMedium}
                    placeholder={EMAIL_UTM_DEFAULT_MEDIUM}
                    data-testid={`${testIdPrefix}-medium`}
                    onChange={(e) => onUtmMediumChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('campaignLabel')} id={`${testIdPrefix}-campaign`}>
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    maxLength={EMAIL_UTM_MAX_LENGTH}
                    value={utmCampaign}
                    placeholder={autoCampaignSlug}
                    data-testid={`${testIdPrefix}-campaign`}
                    onChange={(e) => onUtmCampaignChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t('contentLabel')} id={`${testIdPrefix}-content`}>
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    maxLength={EMAIL_UTM_MAX_LENGTH}
                    value={utmContent}
                    placeholder={contentPlaceholder ?? defaultContentValue ?? t('contentPlaceholder')}
                    data-testid={`${testIdPrefix}-content`}
                    onChange={(e) => onUtmContentChange(e.target.value)}
                  />
                )}
              </Field>
            </div>

            {invalidParam && (
              <div data-testid={`${testIdPrefix}-error`}>
                <ErrorText>{t('invalidParamError')}</ErrorText>
              </div>
            )}

            <div className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2">
              <span className="text-xs font-medium text-muted-foreground">{t('previewLabel')}</span>
              <code
                className="block break-all font-mono text-xs text-foreground"
                data-testid={`${testIdPrefix}-preview`}
              >
                {previewUrl}
              </code>
            </div>
          </div>
        )}
      </div>
    </DisclosureCard>
  );
}

export function EmailUtmDetailBadge({
  utmEnabled,
  utmSource,
  utmMedium,
  utmCampaign,
  fallbackName,
  fallbackCampaignSlug,
  testId,
}: {
  readonly utmEnabled: boolean;
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly fallbackName: string;
  readonly fallbackCampaignSlug: 'campaign' | 'sequence';
  readonly testId?: string;
}) {
  const t = useTranslations('email.utm');
  if (!utmEnabled) {
    return (
      <Badge variant="outline" data-testid={testId}>
        {t('detailOff')}
      </Badge>
    );
  }
  const resolved = resolveEmailUtmParams(
    { utmEnabled, utmSource, utmMedium, utmCampaign },
    { name: fallbackName, fallbackCampaign: fallbackCampaignSlug },
  );
  return (
    <Badge variant="secondary" data-testid={testId}>
      {t('detailOn', {
        source: resolved?.utm_source ?? EMAIL_UTM_DEFAULT_SOURCE,
        campaign: resolved?.utm_campaign ?? slugifyUtmParam(fallbackName, fallbackCampaignSlug),
      })}
    </Badge>
  );
}
