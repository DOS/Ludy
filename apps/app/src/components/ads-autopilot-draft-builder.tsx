// SPDX-License-Identifier: AGPL-3.0-only
// Uy AI Ads Autopilot Slice 1 (#13370, Epic #13363): interactive brief-to-campaign draft builder and
// multi-variant copy studio inside Marketing Ads. Works with AI on (metered Uy generation) and AI off
// (deterministic fallback builder), shows clear VND daily/total budget caps and deterministic URL/policy/budget
// check badges, lets the member edit 3-5 ad copy variants, save via Runtime.execute(), and submit for 1-tap
// human approval (`ads.campaign.launch` proposal). Follows DESIGN.md 1.1: autonomous coworker drafts only, no chat drawer.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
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
  type AdsCampaignAiField,
  type AdsCampaignPlanDraft,
  type AdsCreativeAssetView,
  type AdsObjective,
  type AdsPolicyLintCode,
  type QuotePreset,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { adProviderName, isSandboxProvider, keyFor, type KeyHolder } from '../lib/ads.ts';
import {
  budgetTextOf,
  callToActionText,
  issueText,
  objectiveText,
  variantCounters,
  type TextCounterSpec,
} from '../lib/ads-campaigns.ts';
import { pictureFields, picturesForBrief, sameAdTexts } from '../lib/ads-autopilot-pictures.ts';
import { adPrice, briefWithProduct, customerPrice, productBrief } from '../lib/ads-autopilot-product.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { tidyMoneyInput } from '../lib/money-input.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { refreshCampaigns, type PageChoice } from './ads-campaign-builder.tsx';
import { CreativeFilePreview } from './ads-creative-studio.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { ErrorText, Field, focusFirstInvalid } from './ui.tsx';

interface EditableAutopilotVariant extends AdsAutopilotVariant {
  selected: boolean;
  pictureId: string | null;
  // Matched to the brief by Ludy, not picked by the person.
  pictureAuto: boolean;
}

interface SavedDraftRef {
  id: string;
  revision: number;
  planSignature: string;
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

function aiStateLabel(state: AdsAutopilotDraftAiState, name: string, t: AdsTranslator): string {
  switch (state) {
    case 'ok':
      return t('autopilotBuilder.aiState.ok', { name });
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

function isWholeDaysInRange(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return parsed >= 1 && parsed <= 30 ? parsed : null;
}

function computeUneditedAiFields(original: AdsCampaignPlanDraft, edited: AdsCampaignPlanDraft): AdsCampaignAiField[] {
  const fields: AdsCampaignAiField[] = [];
  if (original.name === edited.name) fields.push('name');
  if (original.objective === edited.objective) fields.push('objective');
  if (original.dailyBudget === edited.dailyBudget && edited.dailyBudget !== undefined) fields.push('dailyBudget');
  if (original.startOn === edited.startOn && edited.startOn !== undefined) fields.push('startOn');
  if (original.endOn === edited.endOn && edited.endOn !== undefined) fields.push('endOn');
  if (JSON.stringify(original.targeting ?? null) === JSON.stringify(edited.targeting ?? null) && edited.targeting !== undefined) {
    fields.push('targeting');
  }
  if ((original.linkUrl ?? null) === (edited.linkUrl ?? null) && edited.linkUrl !== undefined) {
    fields.push('linkUrl');
  }
  if ((original.pageConnectionId ?? null) === (edited.pageConnectionId ?? null) && edited.pageConnectionId !== undefined) {
    fields.push('pageConnectionId');
  }
  if (sameAdTexts(original.variants, edited.variants)) {
    fields.push('variants');
  }
  return fields;
}

// The picture of one ad text: a Creative Studio picture of the org, or none.
export function AutopilotVariantPicture({
  assets,
  loading,
  picture,
  auto,
  onPick,
}: {
  assets: readonly AdsCreativeAssetView[];
  loading: boolean;
  picture: AdsCreativeAssetView | null;
  auto: boolean;
  onPick: (assetId: string | null) => void;
}) {
  const t = useTranslations('ads');
  return (
    <div className="flex items-start gap-3" data-testid="autopilot-variant-picture">
      {picture && <CreativeFilePreview fileId={picture.fileId} alt={picture.headline} compact />}
      <Field
        label={t('autopilotBuilder.pictureLabel')}
        hint={
          picture && auto
            ? t('autopilotBuilder.pictureAuto')
            : !loading && assets.length === 0
              ? t('autopilotBuilder.pictureEmpty')
              : undefined
        }
        className="min-w-0 flex-1"
      >
        {(control) => (
          <NativeSelect
            {...control}
            className="w-full"
            value={picture?.id ?? ''}
            disabled={assets.length === 0}
            onChange={(e) => onPick(e.target.value === '' ? null : e.target.value)}
          >
            <NativeSelectOption value="">{t('autopilotBuilder.pictureNone')}</NativeSelectOption>
            {assets.map((a) => (
              <NativeSelectOption key={a.id} value={a.id}>
                {a.status === 'approved'
                  ? t('autopilotBuilder.pictureOption', { title: a.headline || a.filename, ratio: a.aspectRatio })
                  : t('autopilotBuilder.pictureOptionDraft', { title: a.headline || a.filename, ratio: a.aspectRatio })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </Field>
    </div>
  );
}

// Starts the brief from a product or service template of the org (CRM). Not shown when there is none, so the builder needs no setup.
export function AutopilotProductPicker({
  products,
  productId,
  full,
  onPick,
}: {
  products: readonly Pick<QuotePreset, 'id' | 'name'>[];
  productId: string;
  // The last choice did not fit in the brief.
  full: boolean;
  onPick: (productId: string) => void;
}) {
  const t = useTranslations('ads');
  if (products.length === 0) return null;
  return (
    <Field
      label={t('autopilotBuilder.productLabel')}
      // Not a field error: it does not stop the form, so it must not take the focus from a field that does.
      hint={
        <span role="status" className={full ? 'text-warning' : undefined}>
          {full ? t('autopilotBuilder.productTooLong') : t('autopilotBuilder.productHint')}
        </span>
      }
      className="md:col-span-2"
    >
      {(control) => (
        <NativeSelect
          {...control}
          className="w-full"
          value={productId}
          onChange={(e) => onPick(e.target.value)}
          data-testid="autopilot-product-select"
        >
          <NativeSelectOption value="">{t('autopilotBuilder.productNone')}</NativeSelectOption>
          {products.map((p) => (
            <NativeSelectOption key={p.id} value={p.id}>
              {p.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
    </Field>
  );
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
  // The product the brief starts from, and the text it wrote there.
  const [product, setProduct] = useState({ id: '', text: '' });
  const [productTooLong, setProductTooLong] = useState(false);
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
  const [saveAttempted, setSaveAttempted] = useState(false);
  const [result, setResult] = useState<AdsAutopilotDraftResult | null>(null);
  const [generatedSignature, setGeneratedSignature] = useState<string | null>(null);
  const [campaignName, setCampaignName] = useState('');
  const [variants, setVariants] = useState<EditableAutopilotVariant[]>([]);
  const [previewEdited, setPreviewEdited] = useState(false);
  const [savedDraft, setSavedDraft] = useState<SavedDraftRef | null>(null);

  const requestSeqRef = useRef(0);
  const saveAttempt = useRef<KeyHolder | null>(null);
  const submitAttempt = useRef<KeyHolder | null>(null);

  const parsedDailyCap = dailyBudgetCap.trim() === '' ? null : budgetTextOf(dailyBudgetCap);
  const parsedTotalCap = totalBudgetCap.trim() === '' ? null : budgetTextOf(totalBudgetCap);
  const dailyCapInvalid = parsedDailyCap !== null && !zAdsBudget.safeParse(parsedDailyCap).success;
  const totalCapInvalid = parsedTotalCap !== null && !zAdsBudget.safeParse(parsedTotalCap).success;
  const parsedDuration = isWholeDaysInRange(durationDays);
  const durationInvalid = parsedDuration === null;
  const urlInvalid = destinationUrl.trim() !== '' && !isSafeAdsHttpsUrl(destinationUrl);
  const briefInvalid = brief.trim() === '';

  const effectiveMode = aiOn ? mode : 'deterministic';
  const currentInputSignature = JSON.stringify({
    accountId: account.id,
    brief: brief.trim(),
    targetAudience: targetAudience.trim(),
    objective: selectedObjective,
    dailyBudgetCap: parsedDailyCap,
    totalBudgetCap: parsedTotalCap,
    durationDays: parsedDuration,
    destinationUrl: destinationUrl.trim(),
    mode: effectiveMode,
  });

  // If the user modifies budget caps, duration, objective, URL, or brief after generating, prevent saving/approving
  // stale budget or plan numbers until they regenerate.
  const inputsChangedSinceGenerate = result !== null && generatedSignature !== null && generatedSignature !== currentInputSignature;

  // The newest 100 pictures, the most the server gives. The Creative Studio on this page refreshes every read of this list, so a picture made there shows up here too.
  const creativeAssetsRead = orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 100 } });
  const creativeAssets = useQuery({ ...creativeAssetsRead, enabled: rules.supportsMedia });
  const pictures = rules.supportsMedia ? (creativeAssets.data ?? []) : [];
  // A picture archived since it was chosen is no longer in the list: the ad text shows, and saves, no picture.
  const pictureOf = (variant: EditableAutopilotVariant) => pictures.find((a) => a.id === variant.pictureId) ?? null;

  useModulesVersion(); // the apps of the org can change while this screen is open
  const crmOn = installedModules().includes('crm');
  const productsRead = useQuery({ ...orpc.crm.quotes.presets.list.queryOptions({ input: { includeArchived: false } }), enabled: crmOn });
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: crmOn });
  // The price is in the org's own currency, so the products wait for it.
  const products = crmOn && org.data ? (productsRead.data ?? []) : [];

  const pickProduct = (productId: string) => {
    const chosen = products.find((p) => p.id === productId);
    let text = '';
    if (chosen && org.data) {
      const price = customerPrice(chosen, org.data.baseCurrency);
      const amount = price && `${adPrice(f.money(price.amount, org.data.baseCurrency), org.data.baseCurrency)}${chosen.unit ? `/${chosen.unit}` : ''}`;
      text = productBrief(
        chosen,
        price && amount ? (price.withVat ? t('autopilotBuilder.productPriceVat', { price: amount }) : t('autopilotBuilder.productPrice', { price: amount })) : null,
      );
    }
    const next = briefWithProduct(brief, product.text, text);
    setProductTooLong(next === null);
    if (next === null) return;
    setBrief(next);
    setProduct({ id: chosen?.id ?? '', text });
  };

  const generate = useMutation(orpc.ads.generateAutopilotDraft.mutationOptions());
  const saveDraft = useMutation(orpc.ads.saveCampaignDraft.mutationOptions());
  const requestApproval = useMutation(orpc.ads.requestChange.mutationOptions());

  const handleGenerate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formEl = event.currentTarget;
    setAttempted(true);
    if (briefInvalid || dailyCapInvalid || totalCapInvalid || durationInvalid || urlInvalid || parsedDuration === null) {
      requestAnimationFrame(() => focusFirstInvalid(formEl));
      return;
    }
    const seq = ++requestSeqRef.current;
    const signatureForCall = currentInputSignature;
    generate.mutate(
      {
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
      },
      {
        onSuccess: (generated) => {
          if (seq !== requestSeqRef.current) return;
          setResult(generated);
          setGeneratedSignature(signatureForCall);
          setCampaignName(generated.plan.name);
          setSavedDraft(null);
          setSaveAttempted(false);
          setPreviewEdited(false);
          if (generated.plan.pageConnectionId && pageConnectionId === '') {
            setPageConnectionId(generated.plan.pageConnectionId);
          }
          // Read now, not when the button was pressed: the list may have arrived in between.
          const available = rules.supportsMedia ? (queryClient.getQueryData(creativeAssetsRead.queryKey) ?? []) : [];
          const matched = picturesForBrief(brief, available, generated.variants.length);
          setVariants(
            generated.variants.map((v, idx) => ({
              ...v,
              selected: idx < ADS_PLAN_LIMITS.variantsMax,
              pictureId: matched[idx] ?? null,
              pictureAuto: true,
            })),
          );
        },
      },
    );
  };

  const selectedVariants = variants.filter((v) => v.selected);
  const selectedCount = selectedVariants.length;

  const hasIncompleteSelectedVariant = selectedVariants.some(
    (v) => v.headline.trim() === '' || v.primaryText.trim() === '',
  );
  const hasHardCopyOverflow = selectedVariants.some((v) => {
    const c = variantCounters(v, account.provider);
    return (c.headline.over && c.headline.hard) || (c.primaryText.over && c.primaryText.hard) || (c.combined?.over && c.combined.hard);
  });
  const hasSoftCopyOverflow = selectedVariants.some((v) => {
    const c = variantCounters(v, account.provider);
    return (c.headline.over && !c.headline.hard) || (c.primaryText.over && !c.primaryText.hard);
  });

  // Live pre-flight check badges updated immediately as the user edits copy, selections, or URL.
  const liveChecks = useMemo<AdsAutopilotCheckItem[]>(() => {
    if (!result) return [];
    const effectiveUrl =
      !rules.requiresLinkUrlAlways && result.plan.objective === 'messenger'
        ? null
        : destinationUrl.trim() !== ''
          ? destinationUrl.trim()
          : result.plan.linkUrl ?? null;

    const urlStatus: AdsAutopilotCheckItem['status'] =
      urlInvalid
        ? 'fail'
        : effectiveUrl !== null
          ? isSafeAdsHttpsUrl(effectiveUrl)
            ? 'pass'
            : 'fail'
          : rules.requiresLinkUrlAlways || result.plan.objective !== 'messenger'
            ? 'warn'
            : 'pass';

    const policyStatus: AdsAutopilotCheckItem['status'] = selectedVariants.some((v) => v.policyWarnings.length > 0)
      ? 'warn'
      : 'pass';

    const copyStatus: AdsAutopilotCheckItem['status'] =
      hasIncompleteSelectedVariant || hasHardCopyOverflow
        ? 'fail'
        : hasSoftCopyOverflow
          ? 'warn'
          : 'pass';

    return result.checks.map((check) => {
      if (check.code === 'url_safety') return { ...check, status: urlStatus };
      if (check.code === 'policy_lint') return { ...check, status: policyStatus };
      if (check.code === 'copy_bounds') return { ...check, status: copyStatus };
      return check;
    });
  }, [
    result,
    rules.requiresLinkUrlAlways,
    destinationUrl,
    urlInvalid,
    selectedVariants,
    hasIncompleteSelectedVariant,
    hasHardCopyOverflow,
    hasSoftCopyOverflow,
  ]);

  const updateVariant = (index: number, patch: Partial<EditableAutopilotVariant>) => {
    setPreviewEdited(true);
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
    setPreviewEdited(true);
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
    if (!result || inputsChangedSinceGenerate || urlInvalid || hasIncompleteSelectedVariant || hasHardCopyOverflow) {
      return null;
    }
    const chosen = selectedVariants.slice(0, ADS_PLAN_LIMITS.variantsMax);
    if (chosen.length === 0) return null;
    const trimmedName = campaignName.trim() || result.plan.name;
    const effectiveUrl =
      !rules.requiresLinkUrlAlways && result.plan.objective === 'messenger'
        ? null
        : destinationUrl.trim() !== ''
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
        ...pictureFields(pictureOf(v)),
      })),
    };
  };

  const handleSave = async (submitAfterSave: boolean) => {
    setSaveAttempted(true);
    const plan = buildPlanForSave();
    if (!plan || !result) return;
    try {
      const planSignature = JSON.stringify(plan);
      let activeDraft = savedDraft;
      let blockingErrorsCount = 0;

      // Reuse already-saved draft when retrying approval submission on identical plan so retries never create duplicate drafts/proposals.
      if (!activeDraft || activeDraft.planSignature !== planSignature) {
        const aiGeneratedFields =
          !activeDraft && result.aiState === 'ok'
            ? computeUneditedAiFields(result.plan, plan)
            : undefined;
        const payload = {
          ...(activeDraft ? { draftId: activeDraft.id, expectedRevision: activeDraft.revision } : {}),
          adAccountId: account.id,
          plan,
          ...(aiGeneratedFields && aiGeneratedFields.length > 0 ? { aiGeneratedFields } : {}),
        };
        saveAttempt.current = keyFor(saveAttempt.current, JSON.stringify(payload));
        const saved = await saveDraft.mutateAsync({ ...payload, idempotencyKey: saveAttempt.current.key });
        saveAttempt.current = null;
        activeDraft = { id: saved.id, revision: saved.revision, planSignature };
        setSavedDraft(activeDraft);
        blockingErrorsCount = saved.issues.filter((i) => i.severity === 'error').length;
        await refreshCampaigns();
      }

      if (!submitAfterSave) {
        toast(t('autopilotBuilder.draftSavedToast'));
        onOpenDraft(activeDraft.id);
        return;
      }

      if (blockingErrorsCount > 0) {
        toast(t('autopilotBuilder.draftSavedFixBeforeSubmit'));
        onOpenDraft(activeDraft.id);
        return;
      }

      submitAttempt.current = keyFor(submitAttempt.current, `launch:${activeDraft.id}:${activeDraft.revision}`);
      await requestApproval.mutateAsync({
        change: 'campaign_launch',
        draftId: activeDraft.id,
        idempotencyKey: submitAttempt.current.key,
      });
      submitAttempt.current = null;
      await refreshCampaigns();
      toast(t('autopilotBuilder.submittedForApprovalToast'));
      onOpenDraft(activeDraft.id);
    } catch {
      // Mutation errors are displayed inline via saveDraft.error and requestApproval.error.
    }
  };

  const busyMutating = saveDraft.isPending || requestApproval.isPending || generate.isPending;
  const saveBlocked =
    busyMutating ||
    selectedCount === 0 ||
    inputsChangedSinceGenerate ||
    urlInvalid ||
    hasIncompleteSelectedVariant ||
    hasHardCopyOverflow;
  const currency = result?.currency ?? account.currency ?? 'VND';

  return (
    <Card className="block space-y-4 p-4 sm:p-5" data-testid="ads-autopilot-draft-builder">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          {aiOn ? (
            <CoworkerAttribution
              coworker="marketing"
              title={t('autopilotBuilder.title')}
              titleAs="h2"
            />
          ) : (
            <h2 className="text-base font-semibold text-foreground">{t('autopilotBuilder.title')}</h2>
          )}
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
            {aiOn ? t('autopilotBuilder.modeBadgeAi', { name: coworkerNames.marketing }) : t('autopilotBuilder.modeBadgeManual')}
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
          <AutopilotProductPicker products={products} productId={product.id} full={productTooLong} onPick={pickProduct} />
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
                onChange={(e) => {
                  setBrief(e.target.value);
                  setProductTooLong(false);
                  // The person deleted the product's text: the same product can be chosen again.
                  if (product.id !== '' && !e.target.value.includes(products.find((p) => p.id === product.id)?.name.replace(/\s+/g, ' ').trim() ?? product.text)) {
                    setProduct({ id: '', text: '' });
                  }
                }}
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
                onBlur={() => setDailyBudgetCap((prev) => tidyMoneyInput(prev))}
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
                onBlur={() => setTotalBudgetCap((prev) => tidyMoneyInput(prev))}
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
                step={1}
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                data-testid="autopilot-duration-input"
              />
            )}
          </Field>

          <Field
            label={t('autopilotBuilder.urlLabel')}
            hint={rules.requiresLinkUrlAlways ? t('campaigns.linkHintRequired') : t('autopilotBuilder.urlHint')}
            error={(attempted || saveAttempted) && urlInvalid ? t('autopilotBuilder.urlInvalid') : undefined}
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
                    {t('autopilotBuilder.modes.auto', { name: coworkerNames.marketing })}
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
          {inputsChangedSinceGenerate && (
            <Alert role="status" data-testid="autopilot-inputs-changed-alert">
              {t('autopilotBuilder.inputsChangedNotice')}
            </Alert>
          )}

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

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2" role="list" aria-label={t('autopilotBuilder.checksTitle')} data-testid="autopilot-checks">
              {liveChecks.map((check) => (
                <Badge key={check.code} variant={checkVariant(check.status)} role="listitem">
                  {checkLabel(check.code, check.status, t)}
                </Badge>
              ))}
            </div>
            {previewEdited && (
              <p className="text-xs text-muted-foreground">{t('autopilotBuilder.checksEditedNote')}</p>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <Field label={t('campaigns.name')}>
              {(control) => (
                <Input
                  {...control}
                  maxLength={ADS_PLAN_LIMITS.nameMax}
                  value={campaignName}
                  onChange={(e) => {
                    setPreviewEdited(true);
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
                      setPreviewEdited(true);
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
                        aria-pressed={variant.selected}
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

                    {rules.supportsMedia && (
                      <AutopilotVariantPicture
                        assets={pictures}
                        loading={creativeAssets.data === undefined}
                        picture={pictureOf(variant)}
                        auto={variant.pictureAuto}
                        onPick={(pictureId) => updateVariant(index, { pictureId, pictureAuto: false })}
                      />
                    )}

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

          {creativeAssets.error && <ErrorText>{errorMessage(creativeAssets.error)}</ErrorText>}
          {hasIncompleteSelectedVariant && (
            <ErrorText>{t('autopilotBuilder.variantIncompleteError')}</ErrorText>
          )}
          {!hasIncompleteSelectedVariant && hasHardCopyOverflow && (
            <ErrorText>{t('autopilotBuilder.variantTooLongError')}</ErrorText>
          )}
          {urlInvalid && (
            <ErrorText>{t('autopilotBuilder.urlUnsafeSaveError')}</ErrorText>
          )}

          {result.issues.length > 0 && !previewEdited && (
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
              disabled={saveBlocked}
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
                disabled={saveBlocked}
                className={TOUCH_BUTTON}
                onClick={() => void handleSave(true)}
                data-testid="autopilot-submit-approval-button"
              >
                {t('autopilotBuilder.submitApprovalButton')}
              </Button>
            )}
            {savedDraft && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={TOUCH_BUTTON}
                onClick={() => onOpenDraft(savedDraft.id)}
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
