// SPDX-License-Identifier: AGPL-3.0-only
// The campaign builder (W1c, issue #2295, plan docs/plan/ads-write.md section 10): one campaign, one ad set and one ad with up to three texts, written by
// a person or drafted by the AI coworker and edited here. A field the AI coworker drafted and nobody has changed since is marked as drafted. Saving checks
// the plan on the server against the dates, the spend caps and the switches of running ads, and the list says what is still to fix; the largest amount the
// plan can spend is one sentence under the form, the same one the approver signs. Owners and admins ask for approval; until it is approved nothing is sent to an ad platform (an approved plan is launched paused and switched on from its first day, #3639).
// The form is the person's own until they save: a draft someone else saved meanwhile never replaces their edits (the save is refused as stale instead).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import {
  ADS_GENDERS,
  ADS_PLAN_LIMITS,
  adProviderCampaignRules,
  adProviderRequiresFacebookPage,
  isSafeAdsHttpsUrl,
  type AdAccountView,
  type AdsCampaignDraftView,
  type AdsCampaignPlanDraft,
  type AdsCapView,
  type AdsLaunchView,
  type AdsObjective,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import type { Translate } from '../i18n/runtime.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { adProviderName, isSandboxProvider, keyFor, type KeyHolder } from '../lib/ads.ts';
import { visibleBidi } from '../lib/ads-change.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { tidyMoneyInput } from '../lib/money-input.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import {
  badLocationIndex,
  blankVariant,
  bundleMaxSpendOf,
  callToActionText,
  defaultCallToAction,
  draftedFields,
  emptyForm,
  formProblems,
  formToPlan,
  genderText,
  isDirty,
  issueText,
  launchObjectLevelText,
  launchObjectStatusText,
  launchObjectStatusVariant,
  launchReasonText,
  maxSpendHint,
  maxSpendOf,
  objectiveText,
  planToForm,
  problemText,
  statesReadNote,
  variantCounters,
  type AdsGender,
  type AiField,
  type CampaignForm,
  type TextCounterSpec,
  budgetTextOf,
} from '../lib/ads-campaigns.ts';
import { toast } from '../lib/toast.ts';
import { ManageSection } from './ads-manage.tsx';
import { AdsProposalCard } from './ads-proposal-card.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CreativeFilePreview } from './ads-creative-studio.tsx';
import { DateInput } from './date-input.tsx';
import { StepUpDialog } from './two-factor.tsx';
import { CardSkeleton, ErrorText, Field, focusFirstInvalid } from './ui.tsx';

const H2 = 'text-base font-semibold text-foreground';
const H3 = 'text-sm font-medium text-foreground';

// A Facebook Page of the org that an ad can run as (a channel connection).
export interface PageChoice {
  id: string;
  name: string;
}

// Drafts, and the requests the AI coworker answers with one, are read again after a save, a discard or a request for approval.
export const refreshCampaigns = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDrafts.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDraft.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.campaignRequests.key() }),
    // A launch cancelled, stopped or retried changes what is committed this month.
    queryClient.invalidateQueries({ queryKey: orpc.ads.committed.key() }),
  ]);

// What the form was loaded from: the revision the next save is made from (a draft saved since is refused as stale), the plan the form is compared with
// to tell edits from none, and the fields the AI coworker drafted at that revision.
interface Loaded {
  revision: number;
  plan: AdsCampaignPlanDraft;
  aiFields: readonly string[];
}
const loadedOf = (draft: AdsCampaignDraftView): Loaded => ({ revision: draft.revision, plan: draft.plan, aiFields: draft.aiFields });

const stableObjectIds = new WeakMap<object, string>();
let nextStableObjectSeq = 0;

function getStableId(item: object): string {
  const existing = stableObjectIds.get(item);
  if (existing) return existing;
  nextStableObjectSeq += 1;
  const created = `row-${nextStableObjectSeq}`;
  stableObjectIds.set(item, created);
  return created;
}

function preserveStableId<T extends object>(prev: T, next: T): T {
  const id = getStableId(prev);
  stableObjectIds.set(next, id);
  return next;
}

// The label of a field, with a chip when the AI coworker drafted it and nobody has changed it since.
function Labelled({ text, ai }: { text: string; ai: boolean }) {
  const t = useTranslations('ads');
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {text}
      {ai && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
    </span>
  );
}

const counterClass = (counter: TextCounterSpec): string => (counter.over ? (counter.hard ? 'font-medium text-destructive' : 'text-warning') : '');

export const ADS_BUNDLE_MAX_ACCOUNTS = 10;

// Validate the form against the union of selected accounts' rules so multi-platform bundles never skip link checks
// (e.g. Meta Messenger primary + Google/TikTok) or validate against the wrong provider when primary is deselected.
export function multiAccountFormProblems(
  form: CampaignForm,
  selectedAccounts: readonly Pick<AdAccountView, 'provider'>[],
): ReturnType<typeof formProblems> {
  const primaryProvider = selectedAccounts[0]?.provider;
  const out = formProblems(form, primaryProvider);
  if (selectedAccounts.length > 1) {
    const anyRequiresLinkAlways = selectedAccounts.some((a) => adProviderCampaignRules(a.provider).requiresLinkUrlAlways);
    if ((anyRequiresLinkAlways || form.objective !== 'messenger') && form.linkUrl.trim() !== '' && !isSafeAdsHttpsUrl(form.linkUrl)) {
      out.linkUrl = 'linkFormat';
    }
  }
  return out;
}

// Build the bundle plan preserving the union of fields needed across selected accounts (Facebook Page if any account
// requires it, destination link if any account requires it); the server's `adaptPlanForProvider` strips what each
// individual platform does not use.
export function buildCampaignBundlePlan(
  form: CampaignForm,
  selectedAccounts: readonly Pick<AdAccountView, 'provider'>[],
): AdsCampaignPlanDraft {
  const primaryProvider = selectedAccounts[0]?.provider;
  const base = formToPlan(form, primaryProvider);
  if (selectedAccounts.length <= 1) return base;
  const anyRequiresFacebookPage = selectedAccounts.some((a) => adProviderRequiresFacebookPage(a.provider));
  const anyRequiresLinkUrlAlways = selectedAccounts.some((a) => adProviderCampaignRules(a.provider).requiresLinkUrlAlways);
  // Preserve each non-blank variant's raw callToAction so Google-first ordering does not strip Meta's send_message before server adaptation.
  const variants = form.variants
    .filter((v) => v.headline.trim() !== '' || v.primaryText.trim() !== '')
    .map((v) => ({
      headline: v.headline.trim(),
      primaryText: v.primaryText.trim(),
      callToAction: v.callToAction,
      ...(v.creativeAssetId ? { creativeAssetId: v.creativeAssetId } : {}),
      ...(v.mediaFileId !== undefined ? { mediaFileId: v.mediaFileId } : {}),
    }));
  return {
    ...base,
    linkUrl: (!anyRequiresLinkUrlAlways && form.objective === 'messenger') || form.linkUrl.trim() === '' ? null : form.linkUrl.trim(),
    pageConnectionId: !anyRequiresFacebookPage || form.pageConnectionId === '' ? null : form.pageConnectionId,
    variants,
  };
}

export function CampaignBuilder({
  slug,
  account,
  accounts,
  draft,
  seed,
  canManage,
  pages,
  onSaved,
  onDiscarded,
  inSheet = false,
}: {
  slug: string;
  account: AdAccountView;
  // Connected ad accounts available for multi-platform bundle creation (Wave K3, #13208).
  accounts?: readonly AdAccountView[] | undefined;
  draft: AdsCampaignDraftView | null;
  // The form of a new draft that starts from a post; a draft that exists starts from its own plan.
  seed: CampaignForm | null;
  canManage: boolean;
  pages: readonly PageChoice[];
  onSaved: (draft: AdsCampaignDraftView) => void;
  onDiscarded: () => void;
  inSheet?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const f = useFormat();
  const headingId = useId();
  const availableAccounts = accounts && accounts.length > 1 ? accounts : [];
  const sameCurrencyAsPrimary = (item: Pick<AdAccountView, 'id' | 'currency'>): boolean =>
    item.id === account.id || (account.currency !== null && item.currency === account.currency);
  const hasDifferentCurrencyAccount = availableAccounts.some((item) => !sameCurrencyAsPrimary(item));
  const [selectedAccountIds, setSelectedAccountIds] = useState<readonly string[]>(() => [account.id]);
  const activeSelectedIds = draft
    ? [draft.adAccountId]
    : selectedAccountIds.filter((id) => availableAccounts.some((a) => a.id === id && sameCurrencyAsPrimary(a)));
  const targetAccountIds = draft ? [draft.adAccountId] : activeSelectedIds.length > 0 ? activeSelectedIds : [account.id];
  const selectedAccounts = availableAccounts.length > 0 ? availableAccounts.filter((a) => targetAccountIds.includes(a.id)) : [account];
  const effectiveProvider = !draft && selectedAccounts.length === 1 ? (selectedAccounts[0]?.provider ?? account.provider) : account.provider;
  const rules = adProviderCampaignRules(effectiveProvider);
  const anyRequiresFacebookPage = selectedAccounts.some((a) => adProviderRequiresFacebookPage(a.provider));
  const anyRequiresLinkUrlAlways = selectedAccounts.some((a) => adProviderCampaignRules(a.provider).requiresLinkUrlAlways);
  const isMultiAccount = !draft && targetAccountIds.length > 1;
  const [form, setForm] = useState<CampaignForm>(() => (draft ? planToForm(draft.plan, account.provider) : (seed ?? emptyForm(undefined, account.provider))));
  const [loaded, setLoaded] = useState<Loaded | null>(() => (draft ? loadedOf(draft) : null));
  const [attempted, setAttempted] = useState(false);
  const saveAttempt = useRef<KeyHolder | null>(null);
  const bundleAttempt = useRef<KeyHolder | null>(null);
  const submitAttempt = useRef<KeyHolder | null>(null);
  const discardAttempt = useRef<KeyHolder | null>(null);
  const set = (patch: Partial<CampaignForm>) => setForm((current) => ({ ...current, ...patch }));
  const currency = draft?.currency ?? account.currency;
  // A draft waiting for approval or already approved is frozen: nothing here changes it (the server refuses an edit too).
  const waiting = draft !== null && draft.pendingProposalId !== null;
  const approved = draft !== null && draft.status === 'approved';
  const frozen = waiting || approved;
  // The draft moved on since the form was loaded (someone saved it, or this save was read back): a form with no edits of its own follows it at once,
  // a form with edits keeps them and says so.
  const moved = draft !== null && loaded !== null && draft.revision !== loaded.revision;
  const dirty = loaded === null || isDirty(form, loaded.plan, effectiveProvider);
  useEffect(() => {
    if (draft && loaded && draft.revision !== loaded.revision && !isDirty(form, loaded.plan, account.provider)) {
      setForm(planToForm(draft.plan, account.provider));
      setLoaded(loadedOf(draft));
    }
  }, [draft, loaded, form, account.provider]);
  const drafted: readonly AiField[] = loaded ? draftedFields(form, loaded, account.provider) : [];
  const ai = (field: AiField) => drafted.includes(field);
  const problems = attempted ? multiAccountFormProblems(form, selectedAccounts) : {};
  const badLocation = problems.locations ? badLocationIndex(form) : -1;
  const spend = maxSpendOf(form);

  const save = useMutation(
    orpc.ads.saveCampaignDraft.mutationOptions({
      onSuccess: async (saved) => {
        saveAttempt.current = null;
        // What was saved is what is read back, at once, so the form, the findings and the page's own copy agree before the lists are asked again.
        queryClient.setQueryData(orpc.ads.campaignDraft.queryOptions({ input: { draftId: saved.id } }).queryKey, saved);
        setForm(planToForm(saved.plan, account.provider));
        setLoaded(loadedOf(saved));
        await refreshCampaigns();
        toast(t('campaigns.saved'));
        onSaved(saved);
      },
    }),
  );
  const saveBundle = useMutation(
    orpc.ads.saveCampaignBundle.mutationOptions({
      onSuccess: async (saved) => {
        bundleAttempt.current = null;
        for (const item of saved.drafts) {
          queryClient.setQueryData(orpc.ads.campaignDraft.queryOptions({ input: { draftId: item.id } }).queryKey, item);
        }
        const primary = saved.drafts.find((d) => d.adAccountId === account.id) ?? saved.drafts[0];
        await refreshCampaigns();
        toast(t('campaigns.bundleSaved', { count: String(saved.drafts.length) }));
        if (primary) {
          setForm(planToForm(primary.plan, account.provider));
          setLoaded(loadedOf(primary));
          onSaved(primary);
        }
      },
    }),
  );
  const submit = useMutation(
    orpc.ads.requestChange.mutationOptions({
      onSuccess: async () => {
        submitAttempt.current = null;
        await refreshCampaigns();
        toast(t('campaigns.submitted'));
      },
    }),
  );
  const discard = useMutation(
    orpc.ads.discardCampaignDraft.mutationOptions({
      onSuccess: async () => {
        discardAttempt.current = null;
        await refreshCampaigns();
        toast(t('campaigns.discardedToast'));
        onDiscarded();
      },
    }),
  );

  const onSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (event.target !== event.currentTarget || frozen) return;
    const target = event.currentTarget;
    flushSync(() => setAttempted(true));
    // A field marked invalid (a format problem of this form, or a half-typed date) holds the save back and takes the focus.
    if (Object.keys(multiAccountFormProblems(form, selectedAccounts)).length > 0 || target.querySelector('[aria-invalid="true"]')) {
      focusFirstInvalid(target);
      return;
    }
    if (isMultiAccount) {
      const bundleInput = { adAccountIds: [...targetAccountIds], plan: buildCampaignBundlePlan(form, selectedAccounts) };
      bundleAttempt.current = keyFor(bundleAttempt.current, JSON.stringify(bundleInput));
      saveBundle.mutate({ ...bundleInput, idempotencyKey: bundleAttempt.current.key });
      return;
    }
    // An edit names the draft's own account, never the one the screen happens to show.
    const singleAccountId = draft?.adAccountId ?? targetAccountIds[0] ?? account.id;
    const input = {
      ...(draft && loaded ? { draftId: draft.id, expectedRevision: loaded.revision } : {}),
      adAccountId: singleAccountId,
      plan: formToPlan(form, effectiveProvider),
    };
    // A retry of the same form after a lost answer is the same request; a changed form is another.
    saveAttempt.current = keyFor(saveAttempt.current, JSON.stringify(input));
    save.mutate({ ...input, idempotencyKey: saveAttempt.current.key });
  };

  const toggleAccount = (accountId: string) => {
    const candidate = availableAccounts.find((item) => item.id === accountId);
    if (!candidate || !sameCurrencyAsPrimary(candidate)) return;
    setSelectedAccountIds((current) => {
      if (current.includes(accountId)) {
        return current.length > 1 ? current.filter((id) => id !== accountId) : current;
      }
      if (current.length >= ADS_BUNDLE_MAX_ACCOUNTS) return current;
      return [...current, accountId];
    });
  };

  const onSubmit = () => {
    if (!draft) return;
    submitAttempt.current = keyFor(submitAttempt.current, `${draft.id}:${draft.revision}`);
    submit.mutate({ change: 'campaign_launch', draftId: draft.id, idempotencyKey: submitAttempt.current.key });
  };

  const checked = draft !== null && !dirty && !moved;
  const errors = checked ? draft.issues.filter((i) => i.severity === 'error') : [];
  const warnings = checked ? draft.issues.filter((i) => i.severity === 'warning') : [];
  // What the checked draft says about its Page, under the Page field itself (the full list of findings is below the form).
  const pageIssue = rules.requiresFacebookPage ? errors.find((i) => i.field === 'pageConnectionId') : undefined;
  const pageError = pageIssue ? (pageIssue.code === 'page_not_found' ? t('campaigns.pageNotFound') : t('campaigns.pageNeeded')) : undefined;
  const canSubmit = canManage && checked && !frozen && errors.length === 0 && currency !== null;
  const objectiveChanged = (next: AdsObjective) =>
    set({
      objective: next,
      // A text still on the button its objective starts with follows the new objective.
      variants: form.variants.map((v) =>
        v.callToAction === defaultCallToAction(form.objective, account.provider)
          ? preserveStableId(v, { ...v, callToAction: defaultCallToAction(next, account.provider) })
          : v,
      ),
    });
  const objectiveChoices = rules.objectives.includes(form.objective) ? rules.objectives : [...rules.objectives, form.objective];
  const objectiveHint =
    rules.platform === 'google_ads'
      ? t('campaigns.objectiveHintGoogle')
      : rules.platform === 'tiktok_ads'
        ? t('campaigns.objectiveHintTikTok')
        : rules.platform === 'x_ads'
          ? t('campaigns.objectiveHintX')
          : t('campaigns.objectiveHint');
  const setVariant = (index: number, patch: Partial<CampaignForm['variants'][number]>) =>
    set({ variants: form.variants.map((v, i) => (i === index ? preserveStableId(v, { ...v, ...patch }) : v)) });
  const setLocation = (index: number, patch: Partial<CampaignForm['locations'][number]>) =>
    set({ locations: form.locations.map((l, i) => (i === index ? preserveStableId(l, { ...l, ...patch }) : l)) });

  const section = (title: string, children: ReactNode) => (
    <div className="space-y-3">
      <h3 className={H3}>{title}</h3>
      {children}
    </div>
  );

  return (
    <div className="space-y-5" data-testid="campaign-builder">
      {!inSheet && (
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={headingId} className={H2}>
            {draft ? t('campaigns.builderTitle') : t('campaigns.builderNew')}
          </h2>
          {!isSandboxProvider(effectiveProvider) && (
            <Badge variant="outline" data-testid="campaign-platform-badge">
              {adProviderName(effectiveProvider)}
            </Badge>
          )}
          {draft && <Badge variant={approved ? 'success' : 'outline'}>{approved ? t('campaigns.status.approved') : t('campaigns.status.draft')}</Badge>}
          {draft?.origin === 'ai' && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
        </div>
      )}
      {waiting && draft && draft.pendingProposalId && (
        <div className="space-y-3">
          <Alert role="status">
            <span>{t('campaigns.waiting')} </span>
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: draft.pendingProposalId }}
              className="inline-flex w-fit max-md:min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('campaigns.openInbox')}
            </Link>
          </Alert>
          {canManage && (
            <InlineCampaignApproval
              slug={slug}
              proposalId={draft.pendingProposalId}
              fallbackTitle={draft.plan.name}
              adAccountId={draft.adAccountId}
            />
          )}
        </div>
      )}
      {approved && draft && <LaunchNote draft={draft} canManage={canManage} slug={slug} />}
      <form className="space-y-5" onSubmit={onSave} aria-labelledby={inSheet ? undefined : headingId} aria-label={inSheet ? (draft ? t('campaigns.builderTitle') : t('campaigns.builderNew')) : undefined}>
      {draft?.origin === 'ai' && !frozen && <p className="text-sm text-muted-foreground">{t('campaigns.draftedHint')}</p>}
      {moved && dirty && !frozen && draft && (
        <Alert role="status" data-testid="campaign-moved">
          <p>{t('campaigns.movedNote')}</p>
          <Button
            type="button"
            variant="outline"
            className={cn('mt-2', TOUCH_BUTTON)}
            onClick={() => {
              setForm(planToForm(draft.plan, account.provider));
              setLoaded(loadedOf(draft));
            }}
          >
            {t('campaigns.movedLoad')}
          </Button>
        </Alert>
      )}

      <fieldset disabled={frozen || save.isPending || saveBundle.isPending} className="m-0 min-w-0 space-y-6 border-0 p-0">
        {!draft && availableAccounts.length > 1 &&
          section(
            t('campaigns.multiPlatformTitle'),
            <div className="space-y-2" data-testid="campaign-multi-platform">
              <p className="text-xs text-muted-foreground">{t('campaigns.multiPlatformHint')}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-label={t('campaigns.multiPlatformTitle')}>
                {availableAccounts.map((item) => {
                  const selected = targetAccountIds.includes(item.id);
                  const onlyOne = selected && targetAccountIds.length === 1;
                  const sameCurrency = sameCurrencyAsPrimary(item);
                  const atMax = !selected && targetAccountIds.length >= ADS_BUNDLE_MAX_ACCOUNTS;
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      variant={selected ? 'default' : 'outline'}
                      className={TOUCH_BUTTON}
                      aria-pressed={selected}
                      disabled={onlyOne || (!selected && (!sameCurrency || atMax))}
                      data-testid={`campaign-account-toggle-${item.id}`}
                      onClick={() => toggleAccount(item.id)}
                    >
                      <span>{item.name}</span>
                      {!isSandboxProvider(item.provider) && (
                        <Badge variant={selected ? 'secondary' : 'outline'}>{adProviderName(item.provider)}</Badge>
                      )}
                      {!sameCurrency && item.currency && <Badge variant="outline">{item.currency}</Badge>}
                    </Button>
                  );
                })}
              </div>
              {hasDifferentCurrencyAccount && (
                <p className="text-xs text-subtle-foreground" data-testid="campaign-multi-platform-currency-note">
                  {t('campaigns.multiPlatformDifferentCurrency')}
                </p>
              )}
              {targetAccountIds.length >= ADS_BUNDLE_MAX_ACCOUNTS && (
                <p className="text-xs text-subtle-foreground" data-testid="campaign-multi-platform-max-note">
                  {t('campaigns.multiPlatformMaxReached', { max: String(ADS_BUNDLE_MAX_ACCOUNTS) })}
                </p>
              )}
            </div>,
          )}
        {draft?.bundleId && (
          <p className="text-xs text-muted-foreground" data-testid="campaign-bundle-badge">
            {t('campaigns.bundleLinked')}
          </p>
        )}
        {section(
          t('campaigns.sectionBasics'),
          <div className="flex flex-wrap items-start gap-3">
            <Field label={<Labelled text={t('campaigns.name')} ai={ai('name')} />} error={problems.name ? problemText(problems.name, root) : undefined} className="min-w-64 flex-1">
              {(control) => <Input {...control} maxLength={ADS_PLAN_LIMITS.nameMax} value={form.name} onChange={(e) => set({ name: e.target.value })} />}
            </Field>
            <Field label={t('campaigns.objectiveLabel')} hint={objectiveHint} className="w-60">
              {(control) => (
                <NativeSelect {...control} className="w-full" value={form.objective} onChange={(e) => objectiveChanged(e.target.value as AdsObjective)}>
                  {objectiveChoices.map((o) => (
                    <NativeSelectOption key={o} value={o}>
                      {objectiveText(o, root)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          </div>,
        )}

        {section(
          t('campaigns.sectionBudget'),
          <div className="flex flex-wrap items-start gap-3">
            <Field
              label={<Labelled text={t('campaigns.dailyBudget')} ai={ai('dailyBudget')} />}
              hint={t('campaigns.budgetHint')}
              error={problems.dailyBudget ? problemText(problems.dailyBudget, root) : undefined}
              className="w-52"
            >
              {(control) => (
                <div className="flex items-center gap-2">
                  <Input {...control} inputMode="decimal" autoComplete="off" value={form.dailyBudget} onChange={(e) => set({ dailyBudget: e.target.value.trim() })} onBlur={() => set({ dailyBudget: tidyMoneyInput(form.dailyBudget) })} />
                  <span className="text-sm text-muted-foreground">{currency ?? ''}</span>
                </div>
              )}
            </Field>
            <Field label={<Labelled text={t('campaigns.startOn')} ai={ai('startOn')} />} className="w-48">
              {(control) => <DateInput {...control} value={form.startOn} onChange={(startOn) => set({ startOn })} />}
            </Field>
            <Field label={<Labelled text={t('campaigns.endOn')} ai={ai('endOn')} />} className="w-48">
              {(control) => <DateInput {...control} value={form.endOn} min={form.startOn} onChange={(endOn) => set({ endOn })} />}
            </Field>
          </div>,
        )}

        {section(
          t('campaigns.sectionAudience'),
          <div className="space-y-3">
            {ai('targeting') && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
            <div className="space-y-2" role="group" aria-label={t('campaigns.locations')}>
              {form.locations.map((location, index) => (
                <div key={getStableId(location)} className="flex flex-wrap items-start gap-3">
                  <Field label={index === 0 ? t('campaigns.country') : undefined} error={index === badLocation && problems.locations ? problemText(problems.locations, root) : undefined} className="w-28">
                    {(control) => (
                      <Input {...control} maxLength={2} aria-label={t('campaigns.country')} value={location.country} onChange={(e) => setLocation(index, { country: e.target.value.toUpperCase() })} />
                    )}
                  </Field>
                  <Field label={index === 0 ? t('campaigns.region') : undefined} className="min-w-48 flex-1">
                    {(control) => <Input {...control} maxLength={100} aria-label={t('campaigns.region')} value={location.region} onChange={(e) => setLocation(index, { region: e.target.value })} />}
                  </Field>
                  {form.locations.length > 1 && (
                    <Button type="button" variant="ghost" size="lg" className={cn(index === 0 ? 'mt-5' : undefined, TOUCH_BUTTON)} onClick={() => set({ locations: form.locations.filter((_, i) => i !== index) })}>
                      {t('campaigns.removeLocation')}
                    </Button>
                  )}
                </div>
              ))}
              {form.locations.length < ADS_PLAN_LIMITS.locationsMax && (
                <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => set({ locations: [...form.locations, { country: '', region: '' }] })}>
                  {t('campaigns.addLocation')}
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-start gap-3">
              <Field label={t('campaigns.ageMin')} error={problems.age ? problemText(problems.age, root) : undefined} className="w-28">
                {(control) => <Input {...control} inputMode="numeric" maxLength={3} value={form.ageMin} onChange={(e) => set({ ageMin: e.target.value.trim() })} />}
              </Field>
              <Field label={t('campaigns.ageMax')} className="w-28">
                {(control) => (
                  <Input {...control} aria-invalid={problems.age ? true : undefined} inputMode="numeric" maxLength={3} value={form.ageMax} onChange={(e) => set({ ageMax: e.target.value.trim() })} />
                )}
              </Field>
              <Field label={t('campaigns.gender')} className="w-40">
                {(control) => (
                  <NativeSelect {...control} className="w-full" value={form.gender} onChange={(e) => set({ gender: e.target.value as AdsGender })}>
                    {ADS_GENDERS.map((g) => (
                      <NativeSelectOption key={g} value={g}>
                        {genderText(g, root)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            {rules.requiresXAgeBucket && (
              <p className="text-xs text-muted-foreground" data-testid="campaign-age-hint-x">
                {t('campaigns.ageHintX')}
              </p>
            )}
            <Field label={t('campaigns.interests')} hint={t('campaigns.interestsHint')} error={problems.interests ? problemText(problems.interests, root) : undefined} className="max-w-xl">
              {(control) => <Input {...control} value={form.interests} onChange={(e) => set({ interests: e.target.value })} />}
            </Field>
          </div>,
        )}

        {/* Meta and sandbox ads run as a Facebook Page; Google Ads, TikTok Ads and X Ads launch directly to linkUrl without a Page. */}
        {anyRequiresFacebookPage &&
          section(
            t('campaigns.sectionPage'),
            <Field label={t('campaigns.page')} hint={t('campaigns.pageHint')} error={pageError} className="max-w-sm">
              {(control) => (
                <NativeSelect {...control} className="w-full" value={form.pageConnectionId} onChange={(e) => set({ pageConnectionId: e.target.value })}>
                  <NativeSelectOption value="">{pages.length === 0 ? t('campaigns.pageNone') : t('campaigns.pageChoose')}</NativeSelectOption>
                  {pages.map((p) => (
                    <NativeSelectOption key={p.id} value={p.id}>
                      {p.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>,
          )}

        {(anyRequiresLinkUrlAlways || form.objective !== 'messenger') &&
          section(
            t('campaigns.sectionLink'),
            // Not a url field: the browser's own check would refuse a link with its own words, and this form words its problems itself.
            <Field
              label={<Labelled text={t('campaigns.link')} ai={ai('linkUrl')} />}
              hint={anyRequiresLinkUrlAlways ? t('campaigns.linkHintRequired') : undefined}
              error={problems.linkUrl ? problemText(problems.linkUrl, root) : undefined}
              className="max-w-xl"
            >
              {(control) => <Input {...control} type="text" inputMode="url" autoComplete="off" placeholder="https://" maxLength={2000} value={form.linkUrl} onChange={(e) => set({ linkUrl: e.target.value })} />}
            </Field>,
          )}

        {section(
          t('campaigns.variantsTitle'),
          <div className="space-y-3">
            {ai('variants') && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
            {form.variants.map((variant, index) => {
              // A text with only one of its two parts: the empty part is the one that is marked.
              const half = attempted && (variant.headline.trim() === '') !== (variant.primaryText.trim() === '');
              const counters = variantCounters(variant, account.provider);
              const ctaChoices = rules.callsToAction.includes(variant.callToAction) ? rules.callsToAction : [...rules.callsToAction, variant.callToAction];
              return (
                <Card key={getStableId(variant)} className="block space-y-3 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium text-foreground">{t('campaigns.variant', { number: String(index + 1) })}</p>
                    {form.variants.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        className={TOUCH_BUTTON}
                        onClick={() => {
                          const nextVariants = form.variants.filter((_, i) => i !== index);
                          const removedMedia = variant.mediaFileId;
                          const keepCampaignMedia =
                            !removedMedia ||
                            removedMedia !== form.mediaFileId ||
                            nextVariants.some((v) => v.mediaFileId === form.mediaFileId || v.mediaFileId === undefined);
                          set({ variants: nextVariants, ...(keepCampaignMedia ? {} : { mediaFileId: '' }) });
                        }}
                      >
                        {t('campaigns.removeVariant')}
                      </Button>
                    )}
                  </div>
                  {(variant.mediaFileId || variant.creativeAssetId) && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 p-2" data-testid={`variant-${index}-creative`}>
                      <div className="flex items-center gap-2.5">
                        {variant.mediaFileId && <CreativeFilePreview fileId={variant.mediaFileId} alt={variant.headline || t('creative.variantAttachedBadge')} compact />}
                        <Badge variant="secondary">{t('creative.variantAttachedBadge')}</Badge>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={TOUCH_BUTTON}
                        onClick={() => {
                          const nextVariants = form.variants.map((v, i) => (i === index ? { ...v, creativeAssetId: undefined, mediaFileId: null } : v));
                          const keepCampaignMedia =
                            !variant.mediaFileId ||
                            variant.mediaFileId !== form.mediaFileId ||
                            nextVariants.some((v) => v.mediaFileId === form.mediaFileId || v.mediaFileId === undefined);
                          set({ variants: nextVariants, ...(keepCampaignMedia ? {} : { mediaFileId: '' }) });
                        }}
                      >
                        {t('creative.variantDetachButton')}
                      </Button>
                    </div>
                  )}
                  <Field
                    label={t('campaigns.headline')}
                    hint={
                      <span className={cn('tabular-nums', counterClass(counters.headline))} data-testid={`variant-${index}-headline-count`}>
                        {t('campaigns.textCount', { count: String(counters.headline.count), max: String(counters.headline.max) })}
                      </span>
                    }
                    error={half && variant.headline.trim() === '' ? problemText('variantIncomplete', root) : undefined}
                  >
                    {(control) => <Input {...control} maxLength={ADS_PLAN_LIMITS.headlineMax} value={variant.headline} onChange={(e) => setVariant(index, { headline: e.target.value })} />}
                  </Field>
                  <Field
                    label={t('campaigns.primaryText')}
                    hint={
                      <span className={cn('tabular-nums', counterClass(counters.primaryText))} data-testid={`variant-${index}-primary-count`}>
                        {t('campaigns.textCount', { count: String(counters.primaryText.count), max: String(counters.primaryText.max) })}
                      </span>
                    }
                    error={half && variant.primaryText.trim() === '' ? problemText('variantIncomplete', root) : undefined}
                  >
                    {(control) => <Textarea {...control} rows={3} maxLength={ADS_PLAN_LIMITS.primaryTextMax} value={variant.primaryText} onChange={(e) => setVariant(index, { primaryText: e.target.value })} />}
                  </Field>
                  {counters.combined !== null && (
                    <p className={cn('text-xs tabular-nums', counterClass(counters.combined) || 'text-muted-foreground')} data-testid={`variant-${index}-combined-count`}>
                      {t('campaigns.xPostCount', { count: String(counters.combined.count), max: String(counters.combined.max) })}
                    </p>
                  )}
                  {rules.supportsCallToAction ? (
                    <Field label={t('campaigns.callToAction')} className="w-56">
                      {(control) => (
                        <NativeSelect {...control} className="w-full" value={variant.callToAction} onChange={(e) => setVariant(index, { callToAction: e.target.value as typeof variant.callToAction })}>
                          {ctaChoices.map((c) => (
                            <NativeSelectOption key={c} value={c}>
                              {callToActionText(c, root)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                    </Field>
                  ) : (
                    <p className="text-xs text-muted-foreground" data-testid={`variant-${index}-cta-unused`}>
                      {t('campaigns.callToActionUnused')}
                    </p>
                  )}
                </Card>
              );
            })}
            {form.variants.length < ADS_PLAN_LIMITS.variantsMax && (
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => set({ variants: [...form.variants, blankVariant(form.objective, account.provider)] })}>
                {t('campaigns.addVariant')}
              </Button>
            )}
          </div>,
        )}
      </fieldset>

      <p className="text-sm font-medium text-foreground tabular-nums" data-testid="campaign-max-spend">
        {spend !== null && currency !== null
          ? isMultiAccount
            ? t('campaigns.maxSpendBundle', {
                total: f.money(bundleMaxSpendOf(spend.amount, targetAccountIds.length), currency),
                count: String(targetAccountIds.length),
                amount: f.money(spend.amount, currency),
                days: spend.days,
                daily: f.money(budgetTextOf(form.dailyBudget), currency),
              })
            : t('campaigns.maxSpend', { amount: f.money(spend.amount, currency), days: spend.days, daily: f.money(budgetTextOf(form.dailyBudget), currency) })
          : maxSpendHint(form) === 'dates'
            ? t('campaigns.maxSpendDates', { max: String(ADS_PLAN_LIMITS.daysMax) })
            : t('campaigns.maxSpendNone')}
      </p>

      {!checked ? (
        <p className="text-sm text-muted-foreground">{t('campaigns.issuesAfterSave')}</p>
      ) : errors.length === 0 && warnings.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('campaigns.issuesNone')}</p>
      ) : (
        <div className="space-y-3">
          {errors.length > 0 && (
            <Alert variant="destructive" className="border-destructive/30 bg-destructive/10" data-testid="campaign-issues">
              <AlertTitle>{t('campaigns.issuesTitle')}</AlertTitle>
              <AlertDescription>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                  {errors.map((issue) => (
                    <li key={`${issue.code}:${issue.field ?? ''}:${JSON.stringify(issue.params)}`}>{issueText(issue, root, f.date)}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {warnings.length > 0 && (
            <Alert data-testid="campaign-warnings">
              <AlertTitle>{t('campaigns.warningsTitle')}</AlertTitle>
              <AlertDescription className="text-foreground">
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
                  {warnings.map((issue) => (
                    <li key={`${issue.code}:${issue.field ?? ''}:${JSON.stringify(issue.params)}`}>{issueText(issue, root, f.date)}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {!frozen && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button loading={save.isPending || saveBundle.isPending} type="submit" size="lg" className={TOUCH_BUTTON}>
              {isMultiAccount ? t('campaigns.saveBundle', { count: String(targetAccountIds.length) }) : t('campaigns.save')}
            </Button>
            {canManage && (
              <Button type="button" size="lg" variant="outline" className={TOUCH_BUTTON} loading={submit.isPending} disabled={!canSubmit} onClick={onSubmit}>
                {t('campaigns.submit')}
              </Button>
            )}
            {draft && (
              <ConfirmDialog
                destructive
                title={t('campaigns.discardTitle')}
                description={t('campaigns.discardBody', { name: draft.plan.name })}
                confirm={t('campaigns.discard')}
                render={<Button loading={discard.isPending} type="button" variant="ghost" size="lg" className={TOUCH_BUTTON} />}
                onConfirm={() => {
                  discardAttempt.current = keyFor(discardAttempt.current, draft.id);
                  discard.mutate({ draftId: draft.id, idempotencyKey: discardAttempt.current.key });
                }}
              >
                {t('campaigns.discard')}
              </ConfirmDialog>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{!canManage ? t('campaigns.managersOnly') : draft !== null && !checked ? t('campaigns.unsaved') : t('campaigns.submitHint')}</p>
        </div>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      {saveBundle.error && <ErrorText>{errorMessage(saveBundle.error)}</ErrorText>}
      {submit.error && <ErrorText>{errorMessage(submit.error)}</ErrorText>}
      {discard.error && <ErrorText>{errorMessage(discard.error)}</ErrorText>}
      </form>
    </div>
  );
}

function relevantCampaignCaps(caps: readonly AdsCapView[], adAccountId: string): AdsCapView[] {
  return caps.filter((c) => c.scope === 'org' || (c.scope === 'account' && c.adAccountId === adAccountId));
}

// 1-tap inline approval inside the Campaign Builder (Wave K3, #13208), reusing the proven BoostPanel (#8207) pattern:
// AdsProposalCard + org/account spend caps + StepUpDialog -> kernel.proposal.approve. Nothing is auto-approved.
function InlineCampaignApproval({
  slug,
  proposalId,
  fallbackTitle,
  adAccountId,
}: {
  slug: string;
  proposalId: string;
  fallbackTitle: string;
  adAccountId: string;
}) {
  const t = useTranslations('ads');
  const tInbox = useTranslations('inboxDetail');
  const coworkerNames = useCoworkerNames();
  const f = useFormat();
  const [approvedInline, setApprovedInline] = useState(false);
  const approveAttempt = useRef<KeyHolder | null>(null);
  const approveRef = useRef<HTMLButtonElement>(null);

  const detail = useQuery(orpc.inbox.get.queryOptions({ input: { id: proposalId } }));
  const adsView = useQuery(orpc.ads.proposal.queryOptions({ input: { id: proposalId } }));
  const writeState = useQuery(orpc.ads.writeState.queryOptions());

  const item = detail.data ?? null;
  const adsLaunch = adsView.data?.change?.change === 'campaign_launch' ? adsView.data.change : null;
  const adsHeldOnly = adsLaunch !== null && adsView.data?.canLaunch === false;
  const pending = item?.status === 'pending' && !approvedInline;
  const eligible = pending && item.canApprove;

  const approve = useMutation(
    orpc.inbox.approve.mutationOptions({
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.inbox.get.key() });
      },
      onSuccess: async () => {
        approveAttempt.current = null;
        setApprovedInline(true);
        await Promise.all([
          refreshCampaigns(),
          queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.inbox.get.key() }),
        ]);
        toast(
          adsLaunch
            ? tInbox(adsHeldOnly ? 'approvedCampaignHeldToast' : 'approvedCampaignToast', {
                name: visibleBidi(adsLaunch.plan.name),
                amount: f.money(adsLaunch.amount, adsLaunch.currency),
                from: f.date(adsLaunch.plan.startOn),
              })
            : tInbox('approvedAdsToast'),
          'success',
        );
      },
    }),
  );

  const stepUp = isStepUpRequired(approve.error);
  const askedStepUp = useRef(false);
  useEffect(() => {
    if (stepUp) askedStepUp.current = true;
    else if (!approve.isPending && askedStepUp.current) {
      askedStepUp.current = false;
      approveRef.current?.focus();
    }
  }, [stepUp, approve.isPending]);

  const submitApproval = () => {
    if (!item || !item.canApprove || item.status !== 'pending' || !adsLaunch) return;
    approveAttempt.current = keyFor(approveAttempt.current, `${proposalId}:${item.revision}`);
    approve.mutate({ id: proposalId, revision: item.revision, idempotencyKey: approveAttempt.current.key });
  };
  const retryApproval = () => {
    if (approve.variables) approve.mutate(approve.variables);
  };

  if (detail.isLoading) return <CardSkeleton />;
  if (detail.error) return <ErrorText>{errorMessage(detail.error)}</ErrorText>;

  const caps = writeState.data ? relevantCampaignCaps(writeState.data.caps, adsLaunch?.adAccountId ?? adAccountId) : [];
  const approveReady = eligible && adsLaunch !== null && !approve.isPending;
  const isApproved = approvedInline || item?.status === 'executed';
  const approveLabel = adsLaunch
    ? t(adsHeldOnly ? 'boost.approveSpendHeldOnly' : 'boost.approveSpend', { amount: f.money(adsLaunch.amount, adsLaunch.currency) })
    : tInbox('approveAds');

  return (
    <>
      <section aria-label={t('campaigns.inlineApproveRegion')} className="space-y-3" data-testid="campaign-inline-approval">
        {(item?.requestedByAgent || item?.requestedByMcp) && (
          <div className="flex flex-wrap items-center gap-2" data-testid="campaign-inline-provenance">
            {item.requestedByAgent && <Badge variant="proposal">{tInbox('agentProposed', { name: item.requestedByAgent.name })}</Badge>}
            {item.requestedByMcp && (
              <Badge variant="proposal">
                {item.requestedByMcp.coworker
                  ? tInbox('mcpCoworkerProposed', { name: coworkerNames[item.requestedByMcp.coworker] })
                  : tInbox('mcpProposed', { client: item.requestedByMcp.client, host: item.requestedByMcp.host })}
              </Badge>
            )}
          </div>
        )}
        {pending && item && !item.canApprove && item.approveReason === 'four_eyes' && (
          <Alert role="status" data-testid="campaign-inline-four-eyes">
            {tInbox('adsFourEyes')}
          </Alert>
        )}
        <AdsProposalCard id={proposalId} title={item?.title ?? fallbackTitle} slug={slug} />
        {writeState.data && (
          <Card className="block space-y-1.5 p-3" data-testid="campaign-spend-caps">
            <p className="text-xs font-medium text-muted-foreground">{t('boost.spendCapTitle')}</p>
            {caps.length === 0 ? (
              <p className="text-xs text-subtle-foreground">{t('boost.spendCapNone')}</p>
            ) : (
              <ul className="space-y-1 text-xs text-foreground">
                {caps.map((cap) => {
                  const period = cap.period === 'daily' ? t('write.capDaily') : t('write.capMonthly');
                  const amount = f.money(cap.amount, cap.currency);
                  return (
                    <li key={`${cap.scope}:${cap.adAccountId ?? 'org'}:${cap.period}`}>
                      {cap.scope === 'org' ? t('boost.spendCapOrg', { period, amount }) : t('boost.spendCapAccount', { period, amount })}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
        {eligible && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={approveRef}
              type="button"
              size="lg"
              className={TOUCH_BUTTON}
              loading={approve.isPending}
              disabled={!approveReady}
              onClick={submitApproval}
              data-testid="campaign-inline-approve"
            >
              {approve.isPending ? t('boost.approving') : approveLabel}
            </Button>
          </div>
        )}
        {isApproved && <Badge variant="success">{tInbox('status.approved')}</Badge>}
        {approve.error && !stepUp && <ErrorText>{errorMessage(approve.error)}</ErrorText>}
      </section>
      <StepUpDialog
        open={stepUp}
        action={tInbox('stepUpApproveAds')}
        onVerified={retryApproval}
        onCancel={() => approve.reset()}
        returnFocus={() => approveRef.current}
      />
    </>
  );
}

// What an approved plan's launch is (W2-2..W2-4c, #2296): its amount is held against the spend caps until it is cancelled or stopped. Owners and admins can cancel one that has
// not started, which releases the amount at once, retry one that needs attention (W2-4b..W2-4c), and stop one that has started (W2-4a): the commitment stays to at least today,
// and the ads it made at the platform are paused.
function LaunchNote({ draft, canManage, slug }: { draft: AdsCampaignDraftView; canManage: boolean; slug: string }) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const f = useFormat();
  const attempt = useRef<KeyHolder | null>(null);
  const cancel = useMutation(
    orpc.ads.cancelLaunch.mutationOptions({
      onSuccess: async () => {
        attempt.current = null;
        await refreshCampaigns();
        toast(t('campaigns.launchCancelledToast'));
      },
    }),
  );
  const stop = useMutation(
    orpc.ads.stopLaunch.mutationOptions({
      onSuccess: async () => {
        attempt.current = null;
        await refreshCampaigns();
        toast(t('campaigns.launchStoppedToast'));
      },
    }),
  );
  const retry = useMutation(
    orpc.ads.retryLaunch.mutationOptions({
      onSuccess: async () => {
        attempt.current = null;
        await refreshCampaigns();
        toast(t('campaigns.launchRetriedToast'));
      },
    }),
  );
  const launch = draft.launch;
  if (!launch) return <Alert role="status">{t('campaigns.approvedNote')}</Alert>;
  if (launch.state === 'cancelled') return <Alert role="status">{t('campaigns.launchCancelled')}</Alert>;
  const held = { amount: f.money(launch.amount, launch.currency), until: f.date(launch.commitUntil ?? launch.endOn) };
  const reason = launchReasonText(launch.stopReason, root);
  if (launch.state === 'failed') return <Alert role="status">{t('campaigns.launchFailed', { reason })}</Alert>;
  if (launch.state === 'stopped') {
    return (
      <Alert role="status" data-testid="campaign-launch">
        <p>{t('campaigns.launchStopped', held)}</p>
        {launch.windDown && <p data-testid="campaign-wind-down">{t(launch.windDown.state === 'done' ? 'campaigns.launchWindDownDone' : launch.windDown.state === 'gave_up' ? 'campaigns.launchWindDownGaveUp' : 'campaigns.launchWindDownPending')}</p>}
        <LaunchObjectsList launch={launch} title={t('campaigns.launchObjectsTitle')} root={root} />
      </Alert>
    );
  }
  if (launch.state === 'launching' || launch.state === 'needs_attention' || launch.state === 'live') {
    const note = (
      <Alert role="status" data-testid="campaign-launch">
        <p>
          {launch.state === 'live'
            ? t('campaigns.launchLive', held)
            : launch.state === 'needs_attention'
              ? t('campaigns.launchNeedsAttention', { ...held, reason })
              : t(launch.step === 'paused' ? 'campaigns.launchCreated' : launch.step === 'activate' ? 'campaigns.launchActivating' : 'campaigns.launchCreating', held)}
        </p>
        {launch.state === 'needs_attention' && launch.retryRequested && (
          <p className="mt-1 text-xs text-muted-foreground" data-testid="campaign-retry-queued">
            {t('campaigns.launchRetryQueued')}
          </p>
        )}
        <LaunchObjectsList launch={launch} title={t('campaigns.launchObjectsTitle')} root={root} />
        {canManage && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {launch.state === 'needs_attention' && !launch.retryRequested && (
              <Button
                type="button"
                variant="outline"
                className={TOUCH_BUTTON}
                loading={retry.isPending}
                data-testid="campaign-retry-launch"
                onClick={() => {
                  attempt.current = keyFor(attempt.current, `retry:${launch.id}:${launch.attempt}`);
                  retry.mutate({ launchId: launch.id, idempotencyKey: attempt.current.key });
                }}
              >
                {t('campaigns.launchRetry')}
              </Button>
            )}
            <ConfirmDialog
              destructive
              title={t('campaigns.launchStopTitle')}
              description={t('campaigns.launchStopBody', { name: draft.plan.name })}
              confirm={t('campaigns.launchStop')}
              render={<Button loading={stop.isPending} type="button" variant="destructive" className={TOUCH_BUTTON} />}
              onConfirm={() => {
                attempt.current = keyFor(attempt.current, `stop:${launch.id}`);
                stop.mutate({ launchId: launch.id, idempotencyKey: attempt.current.key });
              }}
            >
              {t('campaigns.launchStop')}
            </ConfirmDialog>
          </div>
        )}
        {retry.error && <ErrorText>{errorMessage(retry.error)}</ErrorText>}
        {stop.error && <ErrorText>{errorMessage(stop.error)}</ErrorText>}
      </Alert>
    );
    // A live launch is managed under its note (ads W4, #3835): the Manage section sits beside the note, not inside it, since the note is a live region and holds forms and lists.
    return launch.state === 'live' ? (
      <div className="space-y-3">
        {note}
        <ManageSection launch={launch} canManage={canManage} slug={slug} />
      </div>
    ) : (
      note
    );
  }
  return (
    <Alert role="status" data-testid="campaign-launch">
      <p>{t('campaigns.launchQueued', { amount: f.money(launch.amount, launch.currency), from: f.date(launch.startOn), until: f.date(launch.commitUntil ?? launch.endOn) })}</p>
      {canManage && (
        <ConfirmDialog
          destructive
          title={t('campaigns.launchCancelTitle')}
          description={t('campaigns.launchCancelBody', { name: draft.plan.name })}
          confirm={t('campaigns.launchCancel')}
          render={<Button loading={cancel.isPending} type="button" variant="outline" className={cn('mt-2', TOUCH_BUTTON)} />}
          onConfirm={() => {
            attempt.current = keyFor(attempt.current, `cancel:${launch.id}`);
            cancel.mutate({ launchId: launch.id, idempotencyKey: attempt.current.key });
          }}
        >
          {t('campaigns.launchCancel')}
        </ConfirmDialog>
      )}
      {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
    </Alert>
  );
}

function LaunchObjectsList({ launch, title, root }: { launch: AdsLaunchView; title: string; root: Translate }) {
  const f = useFormat();
  const t = useTranslations('ads');
  if (launch.objects.length === 0) return null;
  const read = statesReadNote(launch, root, (value) => f.dateTime(value));
  return (
    <div className="mt-2 space-y-1">
      <p className="text-xs font-medium text-foreground">{title}</p>
      <ul className="space-y-1 text-xs text-muted-foreground" data-testid="campaign-launch-objects">
        {launch.objects.map((o) => (
          <li key={o.slot} className="flex flex-wrap items-center justify-between gap-2">
            <div>
              {launchObjectLevelText(o.level, root)}: <span className="font-medium text-foreground">{o.name}</span>
              {/* The platform's own id is for support and for finding the object in its manager: behind a disclosure, not in the line (AD-11, #3659). */}
              <DisclosureCard
                className="mt-1"
                title={
                  <>
                    <span aria-hidden="true">{t('campaigns.launchObjectDetails')}</span>
                    <span className="sr-only">{t('campaigns.launchObjectDetailsOf', { name: o.name })}</span>
                  </>
                }
              >
                <span className="block font-mono">{t('campaigns.launchObjectId', { id: o.externalId })}</span>
              </DisclosureCard>
            </div>
            <Badge variant={launchObjectStatusVariant(o, launch)}>
              {launchObjectStatusText(o, launch, root)}
            </Badge>
          </li>
        ))}
      </ul>
      {read && (
        <p className={read.failed ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'} data-testid="campaign-launch-read">
          {read.text}
        </p>
      )}
    </div>
  );
}
