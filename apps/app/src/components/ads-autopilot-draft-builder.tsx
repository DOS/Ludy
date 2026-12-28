// SPDX-License-Identifier: AGPL-3.0-only
// Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): interactive brief-to-campaign draft builder and
// multi-variant copy studio inside Marketing Ads. Works with AI on (metered Uy generation) and AI off
// (deterministic fallback builder), shows clear VND daily/total budget caps and deterministic URL/policy/budget
// check badges, lets the member edit 3-5 ad copy variants, save via Runtime.execute(), and submit for 1-tap
// human approval (`ads.campaign.launch` proposal). Follows DESIGN.md 1.1: autonomous coworker drafts only, no chat drawer.
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ADS_PLAN_LIMITS,
  ADS_REQUEST_BRIEF_MAX,
  adProviderCampaignRules,
  isSafeAdsHttpsUrl,
  lintAdsCopyPolicy,
  zAdsBudget,
  type AdAccountView,
  type AdsAutopilotCheckCode,
  type AdsAutopilotCheckItem,
  type AdsAutopilotDraftAiState,
  type AdsAutopilotDraftResult,
  type AdsAutopilotVariant,
  type AdsCallToAction,
  type AdsCampaignPlanDraft,
  type AdsObjective,
  type AdsPolicyLintCode,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { adProviderName, isSandboxProvider, keyFor, type KeyHolder } from '../lib/ads.ts';
import {
  budgetTextOf,
  callToActionText,
  issueText,
  objectiveText,
  variantCounters,
  type TextCounterSpec,
} from '../lib/ads-campaigns.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { tidyMoneyInput } from '../lib/money-input.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { refreshCampaigns, type PageChoice } from './ads-campaign-builder.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { ErrorText, Field, focusFirstInvalid } from './ui.tsx';

interface EditableAutopilotVariant extends AdsAutopilotVariant {
  selected: boolean;
}

const counterTone = (spec: TextCounterSpec): string =>
  spec.over ? (spec.hard ? 'font-medium text-destructive' : 'text-warning') : 'text-muted-foreground';

const checkVariant = (status: AdsAutopilotCheckItem['status']): 'success' | 'warning' | 'destructive' =>
  status === 'pass' ? 'success' : status === 'warn' ? 'warning' : 'destructive';

function aiStateBadgeVariant(state: AdsAutopilotDraftAiState): 'proposal' | 'outline' | 'warning' {
  if (state === 'ok') return 'proposal';
  if (state === 'budget' || state === 'paused' || state === 'busy' || state === 'refused') return 'warning';
  return 'outline';
}

type AdsTranslator = ReturnType<typeof useTranslations<'ads'>>;

function aiStateLabel(state: AdsAutopilotDraftAiState, marketing: string, t: AdsTranslator): string {
  switch (state) {
    case 'ok':
      return t('autopilotBuilder.aiState.ok', { marketing });
    case 'ai_off':
      return t('autopilotBuilder.aiState.ai_off');
    case 'paused':
      return t('autopilotBuilder.aiState.paused');
    case 'budget':
      return t('autopilotBuilder.aiState.budget');
    case 'busy':
      return t('autopilotBuilder.aiState.busy');
    case 'refused':
      return t('autopilotBuilder.aiState.refused');
    case 'deterministic':
      return t('autopilotBuilder.aiState.deterministic');
  }
}

function checkLabel(code: AdsAutopilotCheckCode, status: AdsAutopilotCheckItem['status'], t: AdsTranslator): string {
  switch (code) {
    case 'url_safety':
      return status === 'pass'
        ? t('autopilotBuilder.check.url_safety.pass')
        : status === 'warn'
          ? t('autopilotBuilder.check.url_safety.warn')
          : t('autopilotBuilder.check.url_safety.fail');
    case 'budget_bounds':
      return status === 'pass'
        ? t('autopilotBuilder.check.budget_bounds.pass')
        : status === 'warn'
          ? t('autopilotBuilder.check.budget_bounds.warn')
          : t('autopilotBuilder.check.budget_bounds.fail');
    case 'policy_lint':
      return status === 'pass'
        ? t('autopilotBuilder.check.policy_lint.pass')
        : status === 'warn'
          ? t('autopilotBuilder.check.policy_lint.warn')
          : t('autopilotBuilder.check.policy_lint.fail');
    case 'copy_bounds':
      return status === 'pass'
        ? t('autopilotBuilder.check.copy_bounds.pass')
        : status === 'warn'
          ? t('autopilotBuilder.check.copy_bounds.warn')
          : t('autopilotBuilder.check.copy_bounds.fail');
    case 'human_approval_required':
      return t('autopilotBuilder.check.human_approval_required.pass');
  }
}

function policyBadgeLabel(code: AdsPolicyLintCode, t: AdsTranslator): string {
  switch (code) {
    case 'policy_prohibited_claim':
      return t('autopilotBuilder.policyBadge.policy_prohibited_claim');
    case 'policy_excessive_caps':
      return t('autopilotBuilder.policyBadge.policy_excessive_caps');
  }
}

export function AdsAutopilotDraftBuilder({
  account,
  aiOn,
  canManage,
  pages,
  onOpenDraft,
}: {
  account: AdAccountView;
  aiOn: boolean;
  canManage: boolean;
  pages: readonly PageChoice[];
  onOpenDraft: (draftId: string) => void;
}) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const coworkerNames = useCoworkerNames();
  const sectionId = useId();
  const rules = adProviderCampaignRules(account.provider);

  const [brief, setBrief] = useState('');
  const [targetAudience, setTargetAudience] = useState('');
  const [objective, setObjective] = useState<AdsObjective>(() => rules.defaultObjective);
  const selectedObjective = rules.objectives.includes(objective) ? objective : rules.defaultObjective;
  const [dailyBudgetCap, setDailyBudgetCap] = useState('');
  const [totalBudgetCap, setTotalBudgetCap] = useState('');
  const [durationDays, setDurationDays] = useState('7');
  const [destinationUrl, setDestinationUrl] = useState('');
  const [mode, setMode] = useState<'auto' | 'deterministic'>(() => (aiOn ? 'auto' : 'deterministic'));
  const [pageConnectionId, setPageConnectionId] = useState(() => pages[0]?.id ?? '');

  const [attempted, setAttempted] = useState(false);
  const [result, setResult] = useState<AdsAutopilotDraftResult | null>(null);
  const [campaignName, setCampaignName] = useState('');
  const [variants, setVariants] = useState<EditableAutopilotVariant[]>([]);
  const [savedDraftId, setSavedDraftId] = useState<string | null>(null);

  const saveAttempt = useRef<KeyHolder | null>(null);
  const submitAttempt = useRef<KeyHolder | null>(null);

  const parsedDailyCap = dailyBudgetCap.trim() === '' ? null : budgetTextOf(dailyBudgetCap);
  const parsedTotalCap = totalBudgetCap.trim() === '' ? null : budgetTextOf(totalBudgetCap);
  const dailyCapInvalid = parsedDailyCap !== null && !zAdsBudget.safeParse(parsedDailyCap).success;
  const totalCapInvalid = parsedTotalCap !== null && !zAdsBudget.safeParse(parsedTotalCap).success;
  const parsedDuration = Number.parseInt(durationDays.trim(), 10);
  const durationInvalid = !Number.isInteger(parsedDuration) || parsedDuration < 1 || parsedDuration > 30;
  const urlInvalid = destinationUrl.trim() !== '' && !isSafeAdsHttpsUrl(destinationUrl);
  const briefInvalid = brief.trim() === '';

  const generate = useMutation(
    orpc.ads.generateAutopilotDraft.mutationOptions({
      onSuccess: (generated) => {
        setResult(generated);
        setCampaignName(generated.plan.name);
        setSavedDraftId(null);
        if (generated.plan.pageConnectionId && pageConnectionId === '') {
          setPageConnectionId(generated.plan.pageConnectionId);
        }
        setVariants(
          generated.variants.map((v, idx) => ({
            ...v,
            selected: idx < ADS_PLAN_LIMITS.variantsMax,
          })),
        );
      },
    }),
  );

  const saveDraft = useMutation(orpc.ads.saveCampaignDraft.mutationOptions());
  const requestApproval = useMutation(orpc.ads.requestChange.mutationOptions());

  const handleGenerate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAttempted(true);
    if (briefInvalid || dailyCapInvalid || totalCapInvalid || durationInvalid || urlInvalid) {
      requestAnimationFrame(() => focusFirstInvalid(event.currentTarget));
      return;
    }
    const effectiveMode = aiOn ? mode : 'deterministic';
    generate.mutate({
      adAccountId: account.id,
      brief: brief.trim(),
      ...(targetAudience.trim() !== '' ? { targetAudience: targetAudience.trim() } : {}),
      objective: selectedObjective,
      dailyBudgetCap: parsedDailyCap,
      totalBudgetCap: parsedTotalCap,
      durationDays: parsedDuration,
      destinationUrl: destinationUrl.trim() === '' ? null : destinationUrl.trim(),
      language: locale === 'en' ? 'en' : 'vi',
      mode: effectiveMode,
    });
  };

  const selectedVariants = variants.filter((v) => v.selected);
  const selectedCount = selectedVariants.length;

  const updateVariant = (index: number, patch: Partial<EditableAutopilotVariant>) => {
    setSavedDraftId(null);
    setVariants((current) =>
      current.map((item, i) => {
        if (i !== index) return item;
        const next = { ...item, ...patch };
        return {
          ...next,
          policyWarnings: lintAdsCopyPolicy(`${next.headline}\n${next.primaryText}`),
        };
      }),
    );
  };

  const toggleVariantSelected = (index: number) => {
    setSavedDraftId(null);
    setVariants((current) => {
      const target = current[index];
      if (!target) return current;
      const count = current.filter((v) => v.selected).length;
      if (target.selected && count <= 1) return current;
      if (!target.selected && count >= ADS_PLAN_LIMITS.variantsMax) return current;
      return current.map((v, i) => (i === index ? { ...v, selected: !v.selected } : v));
    });
  };

  const buildPlanForSave = (): AdsCampaignPlanDraft | null => {
    if (!result) return null;
    const chosen = selectedVariants
      .slice(0, ADS_PLAN_LIMITS.variantsMax)
      .filter((v) => v.headline.trim() !== '' && v.primaryText.trim() !== '');
    if (chosen.length === 0) return null;
    const trimmedName = campaignName.trim() || result.plan.name;
    const effectiveUrl =
      !rules.requiresLinkUrlAlways && result.plan.objective === 'messenger'
        ? null
        : destinationUrl.trim() !== '' && isSafeAdsHttpsUrl(destinationUrl)
          ? destinationUrl.trim()
          : result.plan.linkUrl ?? null;
    const effectivePage = rules.requiresFacebookPage
      ? pageConnectionId || result.plan.pageConnectionId || null
      : null;

    return {
      ...result.plan,
      name: trimmedName,
      linkUrl: effectiveUrl,
      pageConnectionId: effectivePage,
      variants: chosen.map((v) => ({
        headline: v.headline.trim(),
        primaryText: v.primaryText.trim(),
        callToAction: rules.callsToAction.includes(v.callToAction) ? v.callToAction : rules.callsToAction[0] ?? 'learn_more',
      })),
    };
  };

  const handleSave = async (submitAfterSave: boolean) => {
    const plan = buildPlanForSave();
    if (!plan) return;
    try {
      const payload = { adAccountId: account.id, plan };
      saveAttempt.current = keyFor(saveAttempt.current, JSON.stringify(payload));
      const saved = await saveDraft.mutateAsync({ ...payload, idempotencyKey: saveAttempt.current.key });
      saveAttempt.current = null;
      setSavedDraftId(saved.id);
      await refreshCampaigns();

      if (!submitAfterSave) {
        toast(t('autopilotBuilder.draftSavedToast'));
        onOpenDraft(saved.id);
        return;
      }

      const blockingErrors = saved.issues.filter((i) => i.severity === 'error');
      if (blockingErrors.length > 0) {
        toast(t('autopilotBuilder.draftSavedFixBeforeSubmit'));
        onOpenDraft(saved.id);
        return;
      }

      submitAttempt.current = keyFor(submitAttempt.current, `launch:${saved.id}:${saved.revision}`);
      await requestApproval.mutateAsync({
        change: 'campaign_launch',
        draftId: saved.id,
        idempotencyKey: submitAttempt.current.key,
      });
      submitAttempt.current = null;
      await refreshCampaigns();
      toast(t('autopilotBuilder.submittedForApprovalToast'));
      onOpenDraft(saved.id);
    } catch {
      // Mutation errors are displayed inline via saveDraft.error and requestApproval.error.
    }
  };

  const busyMutating = saveDraft.isPending || requestApproval.isPending;
  const currency = result?.currency ?? account.currency ?? 'VND';

  return (
    <Card className="block space-y-4 p-4 sm:p-5" data-testid="ads-autopilot-draft-builder">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <CoworkerAttribution
            coworker="marketing"
            title={t('autopilotBuilder.title')}
            titleAs="h2"
          />
          <p id={sectionId} className="text-sm text-muted-foreground">
            {t('autopilotBuilder.subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isSandboxProvider(account.provider) && (
            <Badge variant="outline" data-testid="autopilot-builder-platform">
              {adProviderName(account.provider)}
            </Badge>
          )}
          <Badge variant={aiOn ? 'proposal' : 'outline'} data-testid="autopilot-builder-mode-badge">
            {aiOn ? t('autopilotBuilder.modeBadgeAi', { marketing: coworkerNames.marketing }) : t('autopilotBuilder.modeBadgeManual')}
          </Badge>
        </div>
      </div>

      {!aiOn && (
        <Alert role="status" data-testid="autopilot-builder-ai-off-note">
          {t('autopilotBuilder.aiOffNote')}
        </Alert>
      )}

      <form className="space-y-4" onSubmit={handleGenerate} noValidate aria-describedby={sectionId}>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <Field
            label={t('autopilotBuilder.briefLabel')}
            hint={t('campaigns.briefCount', { count: String(brief.length), max: String(ADS_REQUEST_BRIEF_MAX) })}
            error={attempted && briefInvalid ? t('autopilotBuilder.briefNeeded') : undefined}
            className="md:col-span-2"
          >
            {(control) => (
              <Textarea
                {...control}
                rows={3}
                maxLength={ADS_REQUEST_BRIEF_MAX}
                placeholder={t('autopilotBuilder.briefPlaceholder')}
                value={brief}
                onChange={(e) => setBrief(e.target.value)}
                data-testid="autopilot-brief-input"
              />
            )}
          </Field>

          <Field label={t('autopilotBuilder.audienceLabel')} hint={t('autopilotBuilder.audienceHint')}>
            {(control) => (
              <Input
                {...control}
                maxLength={300}
                placeholder={t('autopilotBuilder.audiencePlaceholder')}
                value={targetAudience}
                onChange={(e) => setTargetAudience(e.target.value)}
                data-testid="autopilot-audience-input"
              />
            )}
          </Field>

          <Field label={t('campaigns.objectiveLabel')}>
            {(control) => (
              <NativeSelect
                {...control}
                className="w-full"
                value={selectedObjective}
                onChange={(e) => setObjective(e.target.value as AdsObjective)}
                data-testid="autopilot-objective-select"
              >
                {rules.objectives.map((obj) => (
                  <NativeSelectOption key={obj} value={obj}>
                    {objectiveText(obj, root)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          <Field
            label={t('autopilotBuilder.dailyCapLabel', { currency })}
            hint={t('autopilotBuilder.dailyCapHint')}
            error={attempted && dailyCapInvalid ? t('campaigns.problem.budgetFormat') : undefined}
          >
            {(control) => (
              <Input
                {...control}
                inputMode="decimal"
                placeholder={currency === 'VND' ? '150.000' : '25.00'}
                value={dailyBudgetCap}
                onChange={(e) => setDailyBudgetCap(e.target.value)}
                onBlur={() => setDailyBudgetCap((prev) => tidyMoneyInput(prev, locale))}
                data-testid="autopilot-daily-cap-input"
              />
            )}
          </Field>

          <Field
            label={t('autopilotBuilder.totalCapLabel', { currency })}
            hint={t('autopilotBuilder.totalCapHint')}
            error={attempted && totalCapInvalid ? t('campaigns.problem.budgetFormat') : undefined}
          >
            {(control) => (
              <Input
                {...control}
                inputMode="decimal"
                placeholder={currency === 'VND' ? '1.000.000' : '150.00'}
                value={totalBudgetCap}
                onChange={(e) => setTotalBudgetCap(e.target.value)}
                onBlur={() => setTotalBudgetCap((prev) => tidyMoneyInput(prev, locale))}
                data-testid="autopilot-total-cap-input"
              />
            )}
          </Field>

          <Field
            label={t('autopilotBuilder.durationLabel')}
            error={attempted && durationInvalid ? t('autopilotBuilder.durationInvalid') : undefined}
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                max={30}
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                data-testid="autopilot-duration-input"
              />
            )}
          </Field>

          <Field
            label={t('autopilotBuilder.urlLabel')}
            hint={rules.requiresLinkUrlAlways ? t('campaigns.linkHintRequired') : t('autopilotBuilder.urlHint')}
            error={attempted && urlInvalid ? t('autopilotBuilder.urlInvalid') : undefined}
          >
            {(control) => (
              <Input
                {...control}
                type="url"
                maxLength={2000}
                placeholder="https://yourbusiness.vn/uu-dai"
                value={destinationUrl}
                onChange={(e) => setDestinationUrl(e.target.value)}
                data-testid="autopilot-url-input"
              />
            )}
          </Field>

          {aiOn && (
            <Field label={t('autopilotBuilder.modeLabel')}>
              {(control) => (
                <NativeSelect
                  {...control}
                  className="w-full"
                  value={mode}
                  onChange={(e) => setMode(e.target.value as 'auto' | 'deterministic')}
                  data-testid="autopilot-mode-select"
                >
                  <NativeSelectOption value="auto">
                    {t('autopilotBuilder.modes.auto', { marketing: coworkerNames.marketing })}
                  </NativeSelectOption>
                  <NativeSelectOption value="deterministic">
                    {t('autopilotBuilder.modes.deterministic')}
                  </NativeSelectOption>
                </NativeSelect>
              )}
            </Field>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            size="lg"
            loading={generate.isPending}
            className={TOUCH_BUTTON}
            data-testid="autopilot-generate-button"
          >
            {generate.isPending ? t('autopilotBuilder.generating') : t('autopilotBuilder.generateButton')}
          </Button>
          <span className="text-xs text-muted-foreground">{t('autopilotBuilder.approvalSafetyNote')}</span>
        </div>

        {generate.error && <ErrorText>{errorMessage(generate.error)}</ErrorText>}
      </form>

      {result && (
        <div className="space-y-4 border-t border-border pt-4" data-testid="autopilot-draft-preview">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={aiStateBadgeVariant(result.aiState)} data-testid="autopilot-ai-state">
                {aiStateLabel(result.aiState, coworkerNames.marketing, t)}
              </Badge>
              <Badge variant="outline">
                {t('autopilotBuilder.selectedVariantsCount', {
                  selected: String(selectedCount),
                  max: String(ADS_PLAN_LIMITS.variantsMax),
                })}
              </Badge>
            </div>
            {result.dailyBudget !== null && result.maxSpend !== null && result.currency !== null && (
              <p className="text-sm font-medium text-foreground tabular-nums" data-testid="autopilot-budget-summary">
                {t('autopilotBuilder.budgetSummary', {
                  daily: f.money(result.dailyBudget, result.currency),
                  days: result.days,
                  maxSpend: f.money(result.maxSpend, result.currency),
                })}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2" role="list" aria-label={t('autopilotBuilder.checksTitle')} data-testid="autopilot-checks">
            {result.checks.map((check) => (
              <Badge key={check.code} variant={checkVariant(check.status)} role="listitem">
                {checkLabel(check.code, check.status, t)}
              </Badge>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label={t('campaigns.name')}>
              {(control) => (
                <Input
                  {...control}
                  maxLength={ADS_PLAN_LIMITS.nameMax}
                  value={campaignName}
                  onChange={(e) => {
                    setSavedDraftId(null);
                    setCampaignName(e.target.value);
                  }}
                  data-testid="autopilot-campaign-name-input"
                />
              )}
            </Field>
            {rules.requiresFacebookPage && (
              <Field label={t('campaigns.page')} hint={pages.length === 0 ? t('campaigns.pageNone') : undefined}>
                {(control) => (
                  <NativeSelect
                    {...control}
                    className="w-full"
                    value={pageConnectionId}
                    onChange={(e) => {
                      setSavedDraftId(null);
                      setPageConnectionId(e.target.value);
                    }}
                    disabled={pages.length === 0}
                    data-testid="autopilot-page-select"
                  >
                    <NativeSelectOption value="">{t('campaigns.pageChoose')}</NativeSelectOption>
                    {pages.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            )}
          </div>

          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-foreground">{t('autopilotBuilder.variantsTitle')}</h3>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2" data-testid="autopilot-variants-grid">
              {variants.map((variant, index) => {
                const counters = variantCounters(variant, account.provider);
                const disableToggle =
                  (variant.selected && selectedCount <= 1) ||
                  (!variant.selected && selectedCount >= ADS_PLAN_LIMITS.variantsMax);
                return (
                  <div
                    key={index}
                    className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                    data-testid="autopilot-variant-card"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {t('campaigns.variant', { number: String(index + 1) })}
                        </span>
                        <Badge variant="outline">{variant.hook}</Badge>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={variant.selected ? 'secondary' : 'outline'}
                        disabled={disableToggle}
                        className={TOUCH_BUTTON}
                        onClick={() => toggleVariantSelected(index)}
                        data-testid={`autopilot-variant-toggle-${index}`}
                      >
                        {variant.selected ? t('autopilotBuilder.variantIncluded') : t('autopilotBuilder.variantInclude')}
                      </Button>
                    </div>

                    <p className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{t('autopilotBuilder.creativeBriefLabel')}: </span>
                      {variant.creativeBrief}
                    </p>

                    <Field
                      label={t('campaigns.headline')}
                      hint={
                        <span className={counterTone(counters.headline)}>
                          {t('campaigns.textCount', { count: String(counters.headline.count), max: String(counters.headline.max) })}
                        </span>
                      }
                    >
                      {(control) => (
                        <Input
                          {...control}
                          maxLength={ADS_PLAN_LIMITS.headlineMax}
                          value={variant.headline}
                          onChange={(e) => updateVariant(index, { headline: e.target.value })}
                        />
                      )}
                    </Field>

                    <Field
                      label={t('campaigns.primaryText')}
                      hint={
                        <span className={counterTone(counters.primaryText)}>
                          {t('campaigns.textCount', { count: String(counters.primaryText.count), max: String(counters.primaryText.max) })}
                        </span>
                      }
                    >
                      {(control) => (
                        <Textarea
                          {...control}
                          rows={2}
                          maxLength={ADS_PLAN_LIMITS.primaryTextMax}
                          value={variant.primaryText}
                          onChange={(e) => updateVariant(index, { primaryText: e.target.value })}
                        />
                      )}
                    </Field>

                    {rules.supportsCallToAction && (
                      <Field label={t('campaigns.callToAction')}>
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="w-full"
                            value={variant.callToAction}
                            onChange={(e) => updateVariant(index, { callToAction: e.target.value as AdsCallToAction })}
                          >
                            {rules.callsToAction.map((cta) => (
                              <NativeSelectOption key={cta} value={cta}>
                                {callToActionText(cta, root)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    )}

                    {variant.policyWarnings.length > 0 && (
                      <div className="flex flex-wrap gap-1.5" role="status">
                        {variant.policyWarnings.map((code) => (
                          <Badge key={code} variant="warning">
                            {policyBadgeLabel(code, t)}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {result.issues.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-border bg-card p-3" data-testid="autopilot-issues">
              <p className="text-xs font-semibold text-foreground">{t('autopilotBuilder.serverChecksTitle')}</p>
              <ul className="space-y-1 text-xs">
                {result.issues.map((item, idx) => (
                  <li
                    key={`${item.code}:${item.field ?? ''}:${idx}`}
                    className={item.severity === 'error' ? 'text-destructive' : 'text-warning'}
                  >
                    {issueText(item, root, (day) => f.date(day))}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="lg"
              loading={saveDraft.isPending && !requestApproval.isPending}
              disabled={busyMutating || selectedCount === 0}
              className={TOUCH_BUTTON}
              onClick={() => void handleSave(false)}
              data-testid="autopilot-save-draft-button"
            >
              {t('autopilotBuilder.saveDraftButton')}
            </Button>
            {canManage && (
              <Button
                type="button"
                size="lg"
                loading={requestApproval.isPending}
                disabled={busyMutating || selectedCount === 0}
                className={TOUCH_BUTTON}
                onClick={() => void handleSave(true)}
                data-testid="autopilot-submit-approval-button"
              >
                {t('autopilotBuilder.submitApprovalButton')}
              </Button>
            )}
            {savedDraftId && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={TOUCH_BUTTON}
                onClick={() => onOpenDraft(savedDraftId)}
              >
                {t('campaigns.openDraft')}
              </Button>
            )}
          </div>

          {!canManage && <p className="text-xs text-muted-foreground">{t('campaigns.managersOnly')}</p>}
          {saveDraft.error && <ErrorText>{errorMessage(saveDraft.error)}</ErrorText>}
          {requestApproval.error && <ErrorText>{errorMessage(requestApproval.error)}</ErrorText>}
        </div>
      )}
    </Card>
  );
}
