// SPDX-License-Identifier: AGPL-3.0-only
// Unified Multi-Channel Campaign Workspace and Combined ROI Board (#12848, Wave I4).
// - Groups Social posts, Email campaigns, Ads campaigns, Landing Pages, Campaign QRs, and Promo Codes
//   under one canonical sanitized utm_campaign with 1-click Vietnamese monthly occasion presets.
// - Surfaces deterministic pre-launch readiness checks and currency-safe combined ROI metrics.
// - Optional Uy starter campaign kit (strictly draft-only, never auto-publishes/sends/spends) and
//   zero-PII post-campaign ROI brief render via ProposalSurface + CoworkerAttribution with 100% AI-off
//   deterministic parity and zero coworker chat buttons (#1210 / DESIGN.md 1.1).
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  MARKETING_CAMPAIGN_ASSET_KINDS,
  MARKETING_CAMPAIGN_LONG_DIGIT_RUN_RE,
  MARKETING_CAMPAIGN_MAX_ACTIVE,
  MARKETING_CAMPAIGN_OCCASION_PRESETS,
  MARKETING_CAMPAIGN_STATUSES,
  MARKETING_CAMPAIGN_UTM_RE,
  buildDeterministicCampaignKit,
  getMarketingCampaignPresetMeta,
  normalizeMarketingCampaignUtm,
  resolveScopedCampaignOutput,
  vietnamDayOf,
  type MarketingCampaignAiState,
  type MarketingCampaignAssetKind,
  type MarketingCampaignDetail,
  type MarketingCampaignKitDraftContent,
  type MarketingCampaignLinkedItem,
  type MarketingCampaignPreset,
  type MarketingCampaignRoiBriefOutput,
  type MarketingCampaignSaveKitOutput,
  type MarketingCampaignStatus,
  type MarketingCampaignSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import { ErrorText, MoneyText, ScreenTitle, Spinner } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const QUICK_PRESET_KEYS: readonly MarketingCampaignPreset[] = [
  'sale_10_10',
  'sale_11_11',
  'sale_12_12',
  'women_day',
  'reunification',
  'tet',
  'product_launch',
];

const BUDGET_CURRENCIES = ['VND', 'USD', 'EUR', 'SGD'] as const;
const ACTIVE_STATUS_OPTIONS = ['draft', 'ready', 'active', 'completed'] as const;

export interface CampaignFormDraft {
  id: string | null;
  name: string;
  occasionPreset: MarketingCampaignPreset | '';
  utmCampaign: string;
  status: 'draft' | 'ready' | 'active' | 'completed';
  startsOn: string;
  endsOn: string;
  goalSummary: string;
  budgetAmount: string;
  currency: string;
}

export type CampaignWorkspaceView =
  | 'loading'
  | 'error'
  | 'unfiltered-empty'
  | 'filtered-empty'
  | 'workspace';

export function resolveCampaignWorkspaceView(input: {
  isPending: boolean;
  isError: boolean;
  itemCount: number;
  hasActiveFilters: boolean;
  hasSelection: boolean;
}): CampaignWorkspaceView {
  if (input.isPending && input.itemCount === 0) return 'loading';
  if (input.isError && input.itemCount === 0) return 'error';
  if (input.itemCount === 0 && !input.hasActiveFilters && !input.hasSelection) {
    return 'unfiltered-empty';
  }
  if (input.itemCount === 0 && input.hasActiveFilters && !input.hasSelection) {
    return 'filtered-empty';
  }
  return 'workspace';
}

export function emptyCampaignForm(): CampaignFormDraft {
  return {
    id: null,
    name: '',
    occasionPreset: '',
    utmCampaign: '',
    status: 'draft',
    startsOn: '',
    endsOn: '',
    goalSummary: '',
    budgetAmount: '',
    currency: 'VND',
  };
}

function presetDefaults(preset: MarketingCampaignPreset, lang: 'vi' | 'en', year: number) {
  const meta = getMarketingCampaignPresetMeta(preset);
  return {
    name: lang === 'en' ? `${meta.labelEn} ${year}` : `${meta.labelVi} ${year}`,
    utmCampaign: `${meta.utmPrefix}-${year}`,
    goalSummary: lang === 'en' ? meta.defaultGoalEn : meta.defaultGoalVi,
  };
}

export function applyPresetToForm(
  prev: CampaignFormDraft,
  preset: MarketingCampaignPreset | '',
  lang: 'vi' | 'en',
  year = new Date().getFullYear(),
): CampaignFormDraft {
  if (!preset) {
    return { ...prev, occasionPreset: '' };
  }
  const prevDefaults = prev.occasionPreset ? presetDefaults(prev.occasionPreset, lang, year) : null;
  const nextDefaults = presetDefaults(preset, lang, year);
  const canReplaceName =
    !prev.name.trim() || (prevDefaults !== null && prev.name.trim() === prevDefaults.name);
  const canReplaceUtm =
    !prev.utmCampaign.trim() ||
    (prevDefaults !== null && prev.utmCampaign.trim() === prevDefaults.utmCampaign);
  const canReplaceGoal =
    !prev.goalSummary.trim() ||
    (prevDefaults !== null && prev.goalSummary.trim() === prevDefaults.goalSummary);
  return {
    ...prev,
    occasionPreset: preset,
    name: canReplaceName ? nextDefaults.name : prev.name,
    utmCampaign: canReplaceUtm ? nextDefaults.utmCampaign : prev.utmCampaign,
    goalSummary: canReplaceGoal ? nextDefaults.goalSummary : prev.goalSummary,
  };
}

function isoToDayInput(iso: string | null | undefined): string {
  if (!iso) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '';
  return vietnamDayOf(parsed);
}

function dayToStartIso(day: string): string | null {
  const trimmed = day.trim();
  if (!trimmed) return null;
  return `${trimmed}T00:00:00+07:00`;
}

function dayToEndIso(day: string): string | null {
  const trimmed = day.trim();
  if (!trimmed) return null;
  return `${trimmed}T23:59:59+07:00`;
}

function statusBadgeVariant(status: MarketingCampaignStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  switch (status) {
    case 'active':
      return 'default';
    case 'ready':
    case 'completed':
      return 'secondary';
    case 'archived':
      return 'outline';
    default:
      return 'outline';
  }
}

function assetHref(slug: string, item: MarketingCampaignLinkedItem): string {
  switch (item.assetKind) {
    case 'social_post':
      return `/${slug}/social/${item.assetId}`;
    case 'email_campaign':
      return `/${slug}/email?tab=campaigns`;
    case 'ads_campaign':
      return `/${slug}/ads/campaigns`;
    case 'landing_page':
      return `/${slug}/social/landing-pages`;
    case 'campaign_qr':
      return `/${slug}/social/qr-studio`;
    case 'promo_code':
      return `/${slug}/deals?tab=promos`;
  }
}

export function SocialCampaignsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social.campaigns');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const lang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const [statusFilter, setStatusFilter] = useState<'all' | MarketingCampaignStatus>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [assetKindFilter, setAssetKindFilter] = useState<'all' | MarketingCampaignAssetKind>('all');

  // Create / Edit campaign dialog state
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<CampaignFormDraft>(emptyCampaignForm());
  const [formError, setFormError] = useState<string | null>(null);

  // Link asset dialog state
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkKind, setLinkKind] = useState<MarketingCampaignAssetKind>('social_post');
  const [linkAssetId, setLinkAssetId] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  // Uy starter kit state (strictly campaign-scoped, draft-only, zero auto-publish/send/spend)
  const [kitOfferHint, setKitOfferHint] = useState('');
  const [kitResult, setKitResult] = useState<{
    campaignId: string;
    offerHint: string | null;
    language: 'vi' | 'en';
    state: MarketingCampaignAiState;
    kit: Omit<MarketingCampaignKitDraftContent, 'tainted'>;
    tainted: boolean;
  } | null>(null);
  const [saveKitOpen, setSaveKitOpen] = useState(false);
  const [saveKitRequestId, setSaveKitRequestId] = useState<string>(() => crypto.randomUUID());
  const [saveLandingPage, setSaveLandingPage] = useState(true);
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [selectedEmailTopicId, setSelectedEmailTopicId] = useState('');
  const [selectedEmailAudienceId, setSelectedEmailAudienceId] = useState('');
  const [saveKitOutcome, setSaveKitOutcome] = useState<
    (MarketingCampaignSaveKitOutput & { campaignId: string }) | null
  >(null);
  const [saveKitError, setSaveKitError] = useState<string | null>(null);

  // Uy post-campaign ROI brief state (strictly campaign-scoped, zero-PII aggregates, 100% AI-off fallback)
  const [roiBriefResult, setRoiBriefResult] = useState<
    (MarketingCampaignRoiBriefOutput & { campaignId: string }) | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const org = useQuery(orpc.org.get.queryOptions());
  const canEdit = org.data !== undefined && org.data.role !== 'viewer';
  const canCreateLandingPage = org.data?.role === 'owner' || org.data?.role === 'admin';

  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const listInput = {
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(debouncedSearch ? { search: debouncedSearch } : {}),
    limit: 100,
    offset: 0,
  };
  const listQuery = useQuery({
    ...orpc.social.campaigns.list.queryOptions({ input: listInput }),
    placeholderData: keepPreviousData,
  });
  const items = listQuery.data?.items ?? [];
  const activeCount = listQuery.data?.activeCount ?? 0;

  // Preserve explicit user selection across search/filter edits and newly created campaigns so
  // typing in the filter never drops the open detail pane or wipes unsaved AI kit/ROI brief state.
  const activeSelectedId = useMemo<string | null>(() => {
    if (selectedId) return selectedId;
    return items[0]?.id ?? null;
  }, [items, selectedId]);

  const detailQuery = useQuery({
    ...orpc.social.campaigns.get.queryOptions({ input: { id: activeSelectedId ?? '' } }),
    enabled: Boolean(activeSelectedId),
  });
  const detail: MarketingCampaignDetail | null = detailQuery.data?.item ?? null;
  const activeSelectedIdRef = useRef<string | null>(activeSelectedId);
  activeSelectedIdRef.current = activeSelectedId;

  const activeKitResult = resolveScopedCampaignOutput(detail?.id, kitResult);
  const activeSaveKitOutcome = resolveScopedCampaignOutput(detail?.id, saveKitOutcome);
  const activeRoiBriefResult = resolveScopedCampaignOutput(detail?.id, roiBriefResult);

  const assetOptionsQuery = useQuery({
    ...orpc.social.campaigns.assetOptions.queryOptions({ input: {} }),
    enabled: canEdit && (linkOpen || saveKitOpen),
  });
  const assetOptions = assetOptionsQuery.data;

  const invalidateCampaigns = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.social.campaigns.key() });
  };

  const resetCampaignScopedOutputs = () => {
    setKitOfferHint('');
    setSelectedChannelIds([]);
    setSelectedEmailTopicId('');
    setSelectedEmailAudienceId('');
    setKitResult(null);
    setSaveKitOutcome(null);
    setRoiBriefResult(null);
    setActionError(null);
  };

  useEffect(() => {
    resetCampaignScopedOutputs();
    setSaveKitOpen(false);
    setLinkOpen(false);
    setSaveKitError(null);
    setLinkError(null);
  }, [activeSelectedId]);

  const openCreateDialog = (preset?: MarketingCampaignPreset) => {
    const base = preset
      ? applyPresetToForm(emptyCampaignForm(), preset, lang)
      : emptyCampaignForm();
    setForm(base);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditDialog = (campaign: MarketingCampaignDetail) => {
    setForm({
      id: campaign.id,
      name: campaign.name,
      occasionPreset: campaign.occasionPreset ?? '',
      utmCampaign: campaign.utmCampaign,
      status: campaign.status === 'archived' ? 'draft' : campaign.status,
      startsOn: isoToDayInput(campaign.startsAt),
      endsOn: isoToDayInput(campaign.endsAt),
      goalSummary: campaign.goalSummary ?? '',
      budgetAmount: campaign.budgetAmount ?? '',
      currency: campaign.currency ?? 'VND',
    });
    setFormError(null);
    setFormOpen(true);
  };

  const effectiveUtmPreview = useMemo(() => {
    const explicit = form.utmCampaign.trim().toLowerCase();
    if (explicit) return explicit;
    return normalizeMarketingCampaignUtm(form.name.trim()) ?? 'campaign';
  }, [form.utmCampaign, form.name]);

  const saveCampaignMutation = useMutation({
    mutationFn: async () => {
      const name = form.name.trim();
      if (!name) throw new Error(t('validation.nameRequired'));
      const budgetTrim = form.budgetAmount.trim();
      const explicitUtm = form.utmCampaign.trim().toLowerCase();
      if (
        explicitUtm &&
        (!MARKETING_CAMPAIGN_UTM_RE.test(explicitUtm) ||
          MARKETING_CAMPAIGN_LONG_DIGIT_RUN_RE.test(explicitUtm))
      ) {
        throw new Error(t('validation.utmInvalid'));
      }
      const payloadCommon = {
        name,
        occasionPreset: form.occasionPreset || null,
        utmCampaign: explicitUtm || undefined,
        status: form.status,
        startsAt: dayToStartIso(form.startsOn),
        endsAt: dayToEndIso(form.endsOn),
        goalSummary: form.goalSummary.trim() || null,
        budgetAmount: budgetTrim ? budgetTrim : null,
        currency: form.currency || 'VND',
      };
      if (form.id) {
        return client.social.campaigns.update({ id: form.id, ...payloadCommon });
      }
      return client.social.campaigns.create(payloadCommon);
    },
    onSuccess: (res) => {
      setFormOpen(false);
      setFormError(null);
      setSelectedId(res.item.id);
      resetCampaignScopedOutputs();
      invalidateCampaigns();
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const quickStatusMutation = useMutation({
    mutationFn: (vars: { id: string; status: 'draft' | 'ready' | 'active' | 'completed' }) =>
      client.social.campaigns.update({ id: vars.id, status: vars.status }),
    onSuccess: () => {
      setActionError(null);
      invalidateCampaigns();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const archiveMutation = useMutation({
    mutationFn: (vars: { id: string; archived: boolean }) =>
      client.social.campaigns.archive({ id: vars.id, archived: vars.archived }),
    onSuccess: () => {
      setActionError(null);
      invalidateCampaigns();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const linkMutation = useMutation({
    mutationFn: () => {
      if (!detail || !linkAssetId) throw new Error(t('validation.assetRequired'));
      return client.social.campaigns.linkItem({
        campaignId: detail.id,
        assetKind: linkKind,
        assetId: linkAssetId,
      });
    },
    onSuccess: () => {
      setLinkOpen(false);
      setLinkAssetId('');
      setLinkError(null);
      invalidateCampaigns();
    },
    onError: (err) => setLinkError(errorMessage(err)),
  });

  const unlinkMutation = useMutation({
    mutationFn: (vars: { campaignId: string; itemId: string }) =>
      client.social.campaigns.unlinkItem(vars),
    onSuccess: () => {
      setActionError(null);
      invalidateCampaigns();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const draftKitMutation = useMutation({
    mutationFn: async (vars: {
      campaign: MarketingCampaignDetail;
      offerHint: string | null;
      language: 'vi' | 'en';
    }) => {
      return client.social.campaigns.draftKit({
        campaignId: vars.campaign.id,
        offerHint: vars.offerHint ?? undefined,
        language: vars.language,
      });
    },
    onSuccess: (res, vars) => {
      if (vars.campaign.id !== activeSelectedIdRef.current) return;
      setActionError(null);
      setSaveKitOutcome(null);
      if (res.state === 'ok' && res.draft) {
        const { tainted: _tainted, ...rest } = res.draft;
        setKitResult({
          campaignId: vars.campaign.id,
          offerHint: vars.offerHint,
          language: vars.language,
          state: res.state,
          kit: rest,
          tainted: true,
        });
      } else {
        setKitResult({
          campaignId: vars.campaign.id,
          offerHint: vars.offerHint,
          language: vars.language,
          state: res.state,
          kit: res.fallback,
          tainted: false,
        });
      }
    },
    onError: (err, vars) => {
      if (vars.campaign.id !== activeSelectedIdRef.current) return;
      setActionError(errorMessage(err));
      setKitResult({
        campaignId: vars.campaign.id,
        offerHint: vars.offerHint,
        language: vars.language,
        state: 'failed',
        kit: buildDeterministicCampaignKit({
          campaignName: vars.campaign.name,
          utmCampaign: vars.campaign.utmCampaign,
          occasionPreset: vars.campaign.occasionPreset,
          goalSummary: vars.campaign.goalSummary,
          offerHint: vars.offerHint,
          language: vars.language,
        }),
        tainted: false,
      });
    },
  });

  const saveKitMutation = useMutation({
    mutationFn: async () => {
      if (!detail || !activeKitResult || activeKitResult.campaignId !== detail.id) {
        throw new Error(t('validation.kitRequired'));
      }
      const res = await client.social.campaigns.saveKitDrafts({
        campaignId: activeKitResult.campaignId,
        requestId: saveKitRequestId,
        kit: activeKitResult.kit,
        createLandingPage: canCreateLandingPage && saveLandingPage,
        socialChannelIds: selectedChannelIds,
        ...(selectedEmailTopicId && selectedEmailAudienceId
          ? { emailTopicId: selectedEmailTopicId, emailAudienceId: selectedEmailAudienceId }
          : {}),
        offerHint: activeKitResult.offerHint,
        language: activeKitResult.language,
        originAi: activeKitResult.tainted,
      });
      return { ...res, campaignId: activeKitResult.campaignId };
    },
    onSuccess: (res) => {
      setSaveKitOpen(false);
      setSaveKitError(null);
      if (res.campaignId === activeSelectedIdRef.current) {
        setSaveKitOutcome(res);
      }
      setSaveKitRequestId(crypto.randomUUID());
      invalidateCampaigns();
    },
    onError: (err) => setSaveKitError(errorMessage(err)),
  });

  const roiBriefMutation = useMutation({
    mutationFn: async (vars: { campaignId: string; language: 'vi' | 'en' }) => {
      return client.social.campaigns.roiBrief({
        campaignId: vars.campaignId,
        language: vars.language,
      });
    },
    onSuccess: (res, vars) => {
      if (vars.campaignId !== activeSelectedIdRef.current) return;
      setActionError(null);
      setRoiBriefResult({ ...res, campaignId: vars.campaignId });
    },
    onError: (err, vars) => {
      if (vars.campaignId !== activeSelectedIdRef.current) return;
      setActionError(errorMessage(err));
    },
  });

  const linkedAssetKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of detail?.items ?? []) {
      set.add(`${item.assetKind}:${item.assetId}`);
    }
    return set;
  }, [detail?.items]);

  const availableLinkCandidates = useMemo(() => {
    if (!assetOptions) return [];
    const list = (() => {
      switch (linkKind) {
        case 'social_post':
          return assetOptions.socialPosts;
        case 'email_campaign':
          return assetOptions.emailCampaigns;
        case 'ads_campaign':
          return assetOptions.adsCampaigns;
        case 'landing_page':
          return assetOptions.landingPages;
        case 'campaign_qr':
          return assetOptions.campaignQrs;
        case 'promo_code':
          return assetOptions.promoCodes;
      }
    })();
    return list.filter((opt) => !linkedAssetKeys.has(`${linkKind}:${opt.assetId}`));
  }, [assetOptions, linkKind, linkedAssetKeys]);

  const filteredLinkedItems = useMemo(() => {
    const list = detail?.items ?? [];
    if (assetKindFilter === 'all') return list;
    return list.filter((item) => item.assetKind === assetKindFilter);
  }, [detail?.items, assetKindFilter]);

  // Build currency-grouped financial rows strictly without mixing distinct currencies.
  const roiCurrencyRows = useMemo(() => {
    if (!detail) return [];
    const byCurrency = new Map<
      string,
      { currency: string; spend: string | null; revenue: string | null; roas: string | null }
    >();
    for (const sp of detail.roi.adSpendByCurrency) {
      byCurrency.set(sp.currency, { currency: sp.currency, spend: sp.amount, revenue: null, roas: null });
    }
    for (const rev of detail.roi.revenueByCurrency) {
      const existing = byCurrency.get(rev.currency) ?? {
        currency: rev.currency,
        spend: null,
        revenue: null,
        roas: null,
      };
      existing.revenue = rev.amount;
      byCurrency.set(rev.currency, existing);
    }
    for (const r of detail.roi.roasByCurrency) {
      const existing = byCurrency.get(r.currency) ?? {
        currency: r.currency,
        spend: r.spend,
        revenue: r.revenue,
        roas: r.roas,
      };
      existing.roas = r.roas;
      byCurrency.set(r.currency, existing);
    }
    return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  }, [detail]);

  const toggleChannelId = (channelId: string) => {
    setSelectedChannelIds((prev) =>
      prev.includes(channelId) ? prev.filter((id) => id !== channelId) : [...prev, channelId],
    );
  };

  const hasActiveFilters =
    statusFilter !== 'all' || searchQuery.trim().length > 0 || debouncedSearch.length > 0;
  const viewMode = resolveCampaignWorkspaceView({
    isPending: listQuery.isPending,
    isError: listQuery.isError,
    itemCount: items.length,
    hasActiveFilters,
    hasSelection: Boolean(activeSelectedId),
  });
  const isUnfilteredEmpty = viewMode === 'unfiltered-empty';

  const clearFilters = () => {
    setSearchQuery('');
    setDebouncedSearch('');
    setStatusFilter('all');
  };

  const renderFilterBar = (className?: string) => (
    <div
      className={className ? `flex items-center gap-2 ${className}` : 'flex items-center gap-2'}
      data-testid="campaigns-filter-bar"
    >
      <div className="relative min-w-0 flex-1">
        <NavIcon
          name="search"
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          id="campaigns-search"
          aria-label={t('filters.searchLabel')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('filters.searchPlaceholder')}
          maxLength={120}
          className="pl-8"
          data-testid="campaigns-search-input"
        />
      </div>
      <NativeSelect
        id="campaigns-status-filter"
        aria-label={t('filters.statusLabel')}
        value={statusFilter}
        onChange={(e) => setStatusFilter(e.target.value as 'all' | MarketingCampaignStatus)}
        className="w-36 shrink-0 lg:w-32 xl:w-36"
        data-testid="campaigns-status-filter"
      >
        <NativeSelectOption value="all">{t('filters.statusAll')}</NativeSelectOption>
        {MARKETING_CAMPAIGN_STATUSES.map((st) => (
          <NativeSelectOption key={st} value={st}>
            {t(`statuses.${st}`)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );

  return (
    <div className="space-y-4" data-testid="social-campaigns-page">
      <ScreenTitle name={t('pageTitle')} />

      {/* Compact single-row top toolbar (~40-48px on desktop, wraps cleanly on 375px mobile) */}
      <header
        className="flex flex-wrap items-center justify-between gap-2"
        data-testid="campaigns-toolbar"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold tracking-tight text-foreground sm:text-xl">
            {t('pageTitle')}
          </h1>
          <Badge
            variant="outline"
            className="tabular-nums text-xs"
            data-testid="campaigns-active-quota"
          >
            {t('activeQuotaShort', {
              count: f.number(activeCount),
              limit: f.number(MARKETING_CAMPAIGN_MAX_ACTIVE),
            })}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/$slug/reports"
            params={{ slug }}
            search={{ area: 'attribution' }}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: 'min-h-11 gap-1.5 md:min-h-9',
            })}
            data-testid="campaigns-attribution-link"
          >
            <NavIcon name="reports" className="size-3.5" />
            <span>{t('openAttributionShort')}</span>
          </Link>
          {canEdit && !isUnfilteredEmpty && (
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE}
                className={buttonVariants({
                  variant: 'outline',
                  size: 'sm',
                  className: 'min-h-11 gap-1.5 md:min-h-9',
                })}
                data-testid="campaigns-preset-menu-trigger"
              >
                <NavIcon name="calendar" className="size-3.5" />
                <span>{t('presets.menuButton')}</span>
                <NavIcon name="expand" className="size-3.5 opacity-60" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-auto min-w-52"
                data-testid="campaigns-preset-menu"
              >
                {QUICK_PRESET_KEYS.map((preset) => {
                  const meta = getMarketingCampaignPresetMeta(preset);
                  return (
                    <DropdownMenuItem
                      key={preset}
                      onClick={() => openCreateDialog(preset)}
                      data-testid={`campaign-preset-menu-${preset}`}
                    >
                      {lang === 'en' ? meta.labelEn : meta.labelVi}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {canEdit && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 gap-1.5 md:min-h-9"
              disabled={activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE}
              onClick={() => openCreateDialog()}
              data-testid="campaigns-create-button"
            >
              <NavIcon name="add" className="size-3.5" />
              <span>{t('newButtonShort')}</span>
            </Button>
          )}
        </div>
      </header>

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {viewMode === 'loading' && !hasActiveFilters ? (
        <div className="flex justify-center py-12" data-testid="campaigns-loading">
          <Spinner />
        </div>
      ) : viewMode === 'error' && !hasActiveFilters ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : viewMode === 'unfiltered-empty' ? (
        /* Unified zero-campaign empty state: single focused card with primary CTA + 1-click occasion presets */
        <Card
          className="flex w-full flex-col items-center px-4 py-8 text-center sm:px-6 sm:py-10"
          data-testid="campaigns-empty-state"
        >
          <div className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted text-foreground">
            <NavIcon name="social" className="size-5" />
          </div>
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {t('empty.title')}
          </h2>
          <p className="mt-1 max-w-lg text-sm text-muted-foreground">
            {t('empty.description')}
          </p>
          {canEdit && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11 gap-1.5 md:min-h-9"
                disabled={activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE}
                onClick={() => openCreateDialog()}
                data-testid="campaigns-empty-create-button"
              >
                <NavIcon name="add" className="size-3.5" />
                <span>{t('newButton')}</span>
              </Button>
            </div>
          )}
          {canEdit && (
            <div
              className="mt-6 w-full max-w-2xl border-t border-border pt-5"
              data-testid="campaigns-preset-bar"
            >
              <p className="mb-2.5 text-xs font-medium text-muted-foreground">
                {t('presets.emptyHint')}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {QUICK_PRESET_KEYS.map((preset) => {
                  const meta = getMarketingCampaignPresetMeta(preset);
                  return (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 rounded-full px-3 md:min-h-8"
                      disabled={activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE}
                      onClick={() => openCreateDialog(preset)}
                      data-testid={`campaign-preset-${preset}`}
                    >
                      {lang === 'en' ? meta.labelEn : meta.labelVi}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="mt-4">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 text-xs text-muted-foreground hover:text-foreground md:min-h-8"
              onClick={() => setStatusFilter('archived')}
              data-testid="campaigns-view-archived-button"
            >
              {t('empty.viewArchived')}
            </Button>
          </div>
        </Card>
      ) : (
        /* Stable workspace tree: keeps the filter bar mounted across list, empty-filter, and filtered-error states so search never loses focus. */
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12" data-testid="campaigns-workspace">
          {/* Left rail (or full-width panel when no detail pane is open): Compact single-row filter bar + Campaign list */}
          <section
            className={
              viewMode === 'workspace' ? 'space-y-3 lg:col-span-4' : 'space-y-3 lg:col-span-12'
            }
            aria-label={t('listSectionLabel')}
          >
            {renderFilterBar(viewMode === 'workspace' ? undefined : 'max-w-lg')}

            {listQuery.isError && items.length === 0 ? (
              <div className="space-y-3" data-testid="campaigns-filtered-error">
                <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
                {hasActiveFilters && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 md:min-h-9"
                    onClick={clearFilters}
                    data-testid="campaigns-clear-filters-button"
                  >
                    {t('filters.clearFilters')}
                  </Button>
                )}
              </div>
            ) : (listQuery.isPending || (listQuery.isPlaceholderData && listQuery.isFetching)) &&
              items.length === 0 ? (
              <div className="flex justify-center py-8" data-testid="campaigns-loading">
                <Spinner />
              </div>
            ) : items.length === 0 ? (
              <Empty
                className="border border-border bg-card py-6"
                data-testid={
                  viewMode === 'filtered-empty'
                    ? 'campaigns-filtered-empty'
                    : 'campaigns-list-empty'
                }
              >
                <EmptyHeader>
                  <EmptyTitle>
                    {hasActiveFilters ? t('filters.noMatchTitle') : t('empty.title')}
                  </EmptyTitle>
                  <EmptyDescription>
                    {hasActiveFilters ? t('filters.noMatchDescription') : t('empty.description')}
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  {hasActiveFilters ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-9"
                      onClick={clearFilters}
                      data-testid="campaigns-clear-filters-button"
                    >
                      {t('filters.clearFilters')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-xs text-muted-foreground hover:text-foreground md:min-h-8"
                      onClick={() => setStatusFilter('archived')}
                      data-testid="campaigns-view-archived-button"
                    >
                      {t('empty.viewArchived')}
                    </Button>
                  )}
                </EmptyContent>
              </Empty>
            ) : (
              <ul className="space-y-2" data-testid="campaigns-list">
                {items.map((campaign: MarketingCampaignSummary) => {
                  const selected = campaign.id === activeSelectedId;
                  return (
                    <li key={campaign.id}>
                      <button
                        type="button"
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => {
                          setSelectedId(campaign.id);
                          resetCampaignScopedOutputs();
                        }}
                        className={`w-full rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                          selected
                            ? 'border-primary bg-accent/40'
                            : 'border-border bg-card hover:bg-muted/50'
                        }`}
                        data-testid={`campaign-card-${campaign.id}`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-foreground">{campaign.name}</div>
                            <div className="mt-1 font-mono text-xs text-muted-foreground">
                              utm_campaign={campaign.utmCampaign}
                            </div>
                          </div>
                          <Badge variant={statusBadgeVariant(campaign.status)}>
                            {t(`statuses.${campaign.status}`)}
                          </Badge>
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span>{t('card.assetsCount', { count: f.number(campaign.assetCounts.total) })}</span>
                          {campaign.startsAt && (
                            <span>
                              {isoToDayInput(campaign.startsAt)}
                              {campaign.endsAt ? ` -> ${isoToDayInput(campaign.endsAt)}` : ''}
                            </span>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Right pane: Selected campaign detail workspace (rendered only in workspace view) */}
          {viewMode === 'workspace' && (
          <section className="space-y-4 lg:col-span-8" aria-label={t('detailSectionLabel')}>
          {!activeSelectedId ? (
            <Empty className="border border-border bg-card">
              <EmptyHeader>
                <EmptyTitle>{t('selectPrompt.title')}</EmptyTitle>
                <EmptyDescription>{t('selectPrompt.description')}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : detailQuery.isPending ? (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : detailQuery.isError ? (
            <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
          ) : detail ? (
            <>
              {/* 1. Campaign Summary Header Card */}
              <Card className="space-y-4 p-5" data-testid="campaign-detail-header">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-semibold text-foreground">{detail.name}</h2>
                      <Badge variant={statusBadgeVariant(detail.status)}>
                        {t(`statuses.${detail.status}`)}
                      </Badge>
                      {detail.occasionPreset && (
                        <Badge variant="outline">
                          {lang === 'en'
                            ? getMarketingCampaignPresetMeta(detail.occasionPreset).labelEn
                            : getMarketingCampaignPresetMeta(detail.occasionPreset).labelVi}
                        </Badge>
                      )}
                    </div>
                    {detail.goalSummary && (
                      <p className="text-sm text-muted-foreground">{detail.goalSummary}</p>
                    )}
                  </div>
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-2">
                      {detail.status !== 'archived' && (
                        <NativeSelect
                          aria-label={t('detail.changeStatusLabel')}
                          value={detail.status}
                          onChange={(e) =>
                            quickStatusMutation.mutate({
                              id: detail.id,
                              status: e.target.value as 'draft' | 'ready' | 'active' | 'completed',
                            })
                          }
                          disabled={quickStatusMutation.isPending}
                          className="min-h-11 md:min-h-9"
                          data-testid="campaign-status-select"
                        >
                          {ACTIVE_STATUS_OPTIONS.map((st) => (
                            <NativeSelectOption key={st} value={st}>
                              {t(`statuses.${st}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                      {detail.status !== 'archived' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 md:min-h-9"
                          onClick={() => openEditDialog(detail)}
                          data-testid="campaign-edit-button"
                        >
                          {t('detail.editButton')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 md:min-h-9"
                        disabled={archiveMutation.isPending}
                        onClick={() =>
                          archiveMutation.mutate({
                            id: detail.id,
                            archived: detail.status !== 'archived',
                          })
                        }
                        data-testid="campaign-archive-button"
                      >
                        {detail.status === 'archived' ? t('detail.restoreButton') : t('detail.archiveButton')}
                      </Button>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="text-xs font-medium text-muted-foreground">{t('detail.canonicalUtm')}</span>
                    <CopyField
                      value={detail.utmCampaign}
                      copyLabel={t('copy')}
                      copiedLabel={t('copied')}
                    />
                  </div>
                  <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-2.5">
                    <span className="text-xs font-medium text-muted-foreground">{t('detail.window')}</span>
                    <div className="text-sm font-medium text-foreground">
                      {detail.startsAt || detail.endsAt
                        ? `${isoToDayInput(detail.startsAt) || '...'} -> ${isoToDayInput(detail.endsAt) || '...'}`
                        : t('detail.windowNotSet')}
                    </div>
                  </div>
                  <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-2.5">
                    <span className="text-xs font-medium text-muted-foreground">{t('detail.budget')}</span>
                    <div className="text-sm font-medium text-foreground">
                      {detail.budgetAmount && detail.currency ? (
                        <MoneyText>{f.money(detail.budgetAmount, detail.currency)}</MoneyText>
                      ) : (
                        t('dash')
                      )}
                    </div>
                  </div>
                </div>
              </Card>

              {/* 2. Pre-Launch Readiness Checklist */}
              <Card className="space-y-3 p-5" data-testid="campaign-readiness-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-semibold text-foreground">{t('checklist.title')}</h3>
                    <p className="text-xs text-muted-foreground">{t('checklist.subtitle')}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {detail.unapprovedCount > 0 && (
                      <Badge variant="destructive" data-testid="campaign-unapproved-badge">
                        {t('checklist.unapprovedBadge', { count: f.number(detail.unapprovedCount) })}
                      </Badge>
                    )}
                    <Badge
                      variant={detail.warningCount === 0 ? 'default' : 'secondary'}
                      data-testid="campaign-readiness-badge"
                    >
                      {detail.warningCount === 0
                        ? t('checklist.readyBadge')
                        : t('checklist.warningsBadge', { count: f.number(detail.warningCount) })}
                    </Badge>
                  </div>
                </div>
                {detail.checklist.length === 0 ? (
                  <p className="rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                    {t('checklist.allPassed')}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {detail.checklist.map((item) => (
                      <li
                        key={item.key}
                        className="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3 sm:flex-row sm:items-center sm:justify-between"
                        data-testid={`checklist-item-${item.key}`}
                      >
                        <div className="space-y-0.5">
                          <div className="text-sm font-medium text-foreground">{item.label}</div>
                          <div className="text-xs text-muted-foreground">{item.detail}</div>
                        </div>
                        <Badge
                          variant={
                            item.severity === 'ok'
                              ? 'default'
                              : item.severity === 'warning'
                                ? 'destructive'
                                : 'outline'
                          }
                        >
                          {t(`checklist.status.${item.severity}`)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              {/* 3. Combined Multi-Channel ROI Board (Strictly Grouped by Currency) */}
              <Card className="space-y-4 p-5" data-testid="campaign-roi-board">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-semibold text-foreground">{t('roi.title')}</h3>
                    <p className="text-xs text-muted-foreground">
                      {t('roi.windowHint', { from: detail.roi.fromDay, to: detail.roi.toDay })}
                    </p>
                  </div>
                  <Badge variant="outline" className="font-mono text-xs">
                    {detail.utmCampaign}
                  </Badge>
                </div>

                <StatStrip columns={4}>
                  <StatCard label={t('roi.stats.qrScans')} value={f.number(detail.roi.qrScans)} />
                  <StatCard
                    label={t('roi.stats.leads')}
                    value={f.number(detail.roi.leads)}
                    hint={t('roi.stats.bookingsHint', { count: f.number(detail.roi.bookings) })}
                  />
                  <StatCard
                    label={t('roi.stats.confirmedOrders')}
                    value={f.number(detail.roi.confirmedOrders)}
                    hint={t('roi.stats.wonDealsHint', { count: f.number(detail.roi.wonDeals) })}
                  />
                  <StatCard
                    label={t('roi.stats.emailRecipients')}
                    value={f.number(detail.roi.emailRecipients)}
                    hint={t('roi.stats.emailOpensPromoHint', {
                      opens: f.number(detail.roi.emailOpens),
                      promos: f.number(detail.roi.promoRedemptions),
                    })}
                  />
                </StatStrip>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h4 className="text-sm font-medium text-foreground">{t('roi.currencyTableTitle')}</h4>
                    <span className="text-xs text-muted-foreground">{t('roi.currencySafetyNote')}</span>
                  </div>
                  {roiCurrencyRows.length === 0 ? (
                    <p className="rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                      {t('roi.noCurrencyRows')}
                    </p>
                  ) : (
                    <div className="rounded-lg border border-border">
                      <Table data-testid="campaign-roi-currency-table">
                        <TableHeader>
                          <TableRow className="bg-muted/40">
                            <TableHead>{t('roi.columns.currency')}</TableHead>
                            <TableHead className="text-right">{t('roi.columns.adSpend')}</TableHead>
                            <TableHead className="text-right">{t('roi.columns.revenue')}</TableHead>
                            <TableHead className="text-right">{t('roi.columns.roas')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {roiCurrencyRows.map((row) => (
                            <TableRow
                              key={row.currency}
                              data-testid={`roi-currency-row-${row.currency}`}
                            >
                              <TableCell className="font-mono font-medium">{row.currency}</TableCell>
                              <TableCell className="text-right">
                                {row.spend ? (
                                  <MoneyText>{f.money(row.spend, row.currency)}</MoneyText>
                                ) : (
                                  t('dash')
                                )}
                              </TableCell>
                              <TableCell className="text-right">
                                {row.revenue ? (
                                  <MoneyText>{f.money(row.revenue, row.currency)}</MoneyText>
                                ) : (
                                  t('dash')
                                )}
                              </TableCell>
                              <TableCell className="text-right tabular-nums">
                                {row.roas ? `${row.roas}x` : t('dash')}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </div>
              </Card>

              {/* 4. Linked Multi-Channel Assets */}
              <Card className="space-y-4 p-5" data-testid="campaign-assets-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-semibold text-foreground">{t('assets.title')}</h3>
                    <p className="text-xs text-muted-foreground">{t('assets.subtitle')}</p>
                  </div>
                  {canEdit && detail.status !== 'archived' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-9"
                      onClick={() => {
                        setLinkError(null);
                        setLinkAssetId('');
                        setLinkOpen(true);
                      }}
                      data-testid="campaign-link-asset-button"
                    >
                      {t('assets.linkButton')}
                    </Button>
                  )}
                </div>

                <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('assets.filterLabel')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={assetKindFilter === 'all' ? 'secondary' : 'ghost'}
                    aria-pressed={assetKindFilter === 'all'}
                    className="min-h-11 md:min-h-8"
                    onClick={() => setAssetKindFilter('all')}
                  >
                    {t('assets.allKinds')} ({f.number(detail.assetCounts.total)})
                  </Button>
                  {MARKETING_CAMPAIGN_ASSET_KINDS.map((kind) => (
                    <Button
                      key={kind}
                      type="button"
                      size="sm"
                      variant={assetKindFilter === kind ? 'secondary' : 'ghost'}
                      aria-pressed={assetKindFilter === kind}
                      className="min-h-11 md:min-h-8"
                      onClick={() => setAssetKindFilter(kind)}
                    >
                      {t(`assetKinds.${kind}`)}
                    </Button>
                  ))}
                </div>

                {filteredLinkedItems.length === 0 ? (
                  <p className="rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground">
                    {t('assets.empty')}
                  </p>
                ) : (
                  <ul className="space-y-2" data-testid="campaign-linked-items-list">
                    {filteredLinkedItems.map((item) => (
                      <li
                        key={item.id}
                        className="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3 sm:flex-row sm:items-center sm:justify-between"
                        data-testid={`campaign-linked-item-${item.id}`}
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline">{t(`assetKinds.${item.assetKind}`)}</Badge>
                            {item.status === 'restricted' ? (
                              <span className="truncate font-medium text-muted-foreground">
                                {item.title}
                              </span>
                            ) : (
                              <a
                                href={assetHref(slug, item)}
                                className="truncate font-medium text-foreground hover:underline"
                              >
                                {item.title}
                              </a>
                            )}
                            {item.status && <Badge variant="secondary">{item.status}</Badge>}
                            {item.needsApproval && (
                              <Badge variant="destructive">{t('assets.needsApproval')}</Badge>
                            )}
                            {!item.utmMatches && (
                              <Badge variant="destructive">{t('assets.utmMismatch')}</Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                            {item.scheduledAt && (
                              <span>{t('assets.scheduled', { day: isoToDayInput(item.scheduledAt) })}</span>
                            )}
                            {item.utmCampaign && <span className="font-mono">utm={item.utmCampaign}</span>}
                            {item.slugOrCode && <span className="font-mono">{item.slugOrCode}</span>}
                            {item.metricSummary && <span>{item.metricSummary}</span>}
                          </div>
                        </div>
                        {canEdit && detail.status !== 'archived' && item.status !== 'restricted' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 shrink-0 md:min-h-8"
                            disabled={unlinkMutation.isPending}
                            onClick={() =>
                              unlinkMutation.mutate({ campaignId: detail.id, itemId: item.id })
                            }
                            data-testid={`campaign-unlink-item-${item.id}`}
                          >
                            {t('assets.unlinkButton')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              {/* 5. Uy Operational Coworker: Multi-Channel Starter Kit (Draft-Only, Zero Chat UI) */}
              {canEdit && detail.status !== 'archived' && (
                <ProposalSurface
                  proposed={activeKitResult?.tainted ?? true}
                  className="space-y-4"
                  data-testid="campaign-uy-kit-card"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="space-y-1">
                      <CoworkerAttribution
                        coworker="marketing"
                        badgeLabel={t('kit.badge')}
                        tag={activeKitResult ? (activeKitResult.tainted ? 'ai' : 'rule') : undefined}
                      />
                      <h3 className="text-base font-semibold text-foreground">{t('kit.title')}</h3>
                      <p className="text-xs text-muted-foreground">{t('kit.subtitle')}</p>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex-1 space-y-1">
                      <Label htmlFor="campaign-kit-offer-hint">{t('kit.offerHintLabel')}</Label>
                      <Input
                        id="campaign-kit-offer-hint"
                        value={kitOfferHint}
                        onChange={(e) => setKitOfferHint(e.target.value)}
                        placeholder={t('kit.offerHintPlaceholder')}
                        className="min-h-11 md:min-h-9"
                        data-testid="campaign-kit-offer-input"
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11 md:min-h-9"
                      disabled={draftKitMutation.isPending}
                      onClick={() =>
                        draftKitMutation.mutate({
                          campaign: detail,
                          offerHint: kitOfferHint.trim() || null,
                          language: lang,
                        })
                      }
                      data-testid="campaign-kit-draft-button"
                    >
                      {draftKitMutation.isPending ? t('kit.drafting') : t('kit.draftButton')}
                    </Button>
                  </div>

                  {activeKitResult && (
                    <div className="space-y-3" data-testid="campaign-kit-preview">
                      <Alert>
                        <AlertDescription>
                          {t(`aiStates.${activeKitResult.state}`)}
                        </AlertDescription>
                      </Alert>

                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div className="space-y-1 rounded-lg border border-border bg-card p-3">
                          <div className="text-xs font-semibold text-muted-foreground">
                            {t('kit.preview.landingPage')}
                          </div>
                          <div className="font-medium text-foreground">{activeKitResult.kit.landingPage.title}</div>
                          <div className="text-xs text-muted-foreground">{activeKitResult.kit.landingPage.headline}</div>
                          <div className="text-xs text-muted-foreground">{activeKitResult.kit.landingPage.offerHighlight}</div>
                        </div>

                        <div className="space-y-1 rounded-lg border border-border bg-card p-3">
                          <div className="text-xs font-semibold text-muted-foreground">
                            {t('kit.preview.email')}
                          </div>
                          <div className="font-medium text-foreground">{activeKitResult.kit.email.subject}</div>
                          <div className="text-xs text-muted-foreground">{activeKitResult.kit.email.preheader}</div>
                        </div>

                        <div className="space-y-1.5 rounded-lg border border-border bg-card p-3 md:col-span-2">
                          <div className="text-xs font-semibold text-muted-foreground">
                            {t('kit.preview.socialPosts', { count: f.number(activeKitResult.kit.socialPosts.length) })}
                          </div>
                          <ul className="space-y-2">
                            {activeKitResult.kit.socialPosts.map((post, idx) => (
                              <li key={`${post.angle}-${idx}`} className="rounded-md bg-muted/40 p-2 text-xs">
                                <span className="font-semibold text-foreground">
                                  [{post.angle}] {post.title}:
                                </span>{' '}
                                <span className="text-muted-foreground">{post.body}</span>
                              </li>
                            ))}
                          </ul>
                        </div>

                        <div className="space-y-1 rounded-lg border border-border bg-card p-3 md:col-span-2">
                          <div className="text-xs font-semibold text-muted-foreground">
                            {t('kit.preview.promoSuggestion')}
                          </div>
                          <div className="font-mono text-sm font-semibold text-foreground">
                            {activeKitResult.kit.promoSuggestion.suggestedCode}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {activeKitResult.kit.promoSuggestion.discountSummary}
                          </div>
                          <div className="text-xs text-muted-foreground">{activeKitResult.kit.promoSuggestion.note}</div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          onClick={() => {
                            setSaveKitError(null);
                            setSaveKitRequestId(crypto.randomUUID());
                            setSaveKitOpen(true);
                          }}
                          data-testid="campaign-kit-save-open-button"
                        >
                          {t('kit.saveDraftsButton')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {activeSaveKitOutcome && (
                    <Alert data-testid="campaign-kit-saved-alert">
                      <AlertDescription className="space-y-1">
                        <div className="font-medium text-foreground">
                          {t('kit.savedSummary', {
                            landing: activeSaveKitOutcome.createdLandingPageId ? '1' : '0',
                            posts: f.number(activeSaveKitOutcome.createdSocialPostIds.length),
                            email: activeSaveKitOutcome.createdEmailCampaignId ? '1' : '0',
                          })}
                        </div>
                        {activeSaveKitOutcome.skippedReasons.length > 0 && (
                          <ul className="list-disc pl-4 text-xs text-muted-foreground">
                            {activeSaveKitOutcome.skippedReasons.map((reason, idx) => (
                              <li key={idx}>{reason}</li>
                            ))}
                          </ul>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}
                </ProposalSurface>
              )}

              {/* 6. Uy Operational Coworker: Zero-PII Post-Campaign ROI Brief (Zero Chat UI) */}
              {canEdit && (
                <ProposalSurface
                  proposed={activeRoiBriefResult?.tainted ?? false}
                  className="space-y-3"
                  data-testid="campaign-uy-roi-brief-card"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="space-y-1">
                      <CoworkerAttribution
                        coworker="marketing"
                        badgeLabel={t('roiBrief.badge')}
                        tag={activeRoiBriefResult ? (activeRoiBriefResult.tainted ? 'ai' : 'rule') : undefined}
                      />
                      <h3 className="text-base font-semibold text-foreground">{t('roiBrief.title')}</h3>
                      <p className="text-xs text-muted-foreground">{t('roiBrief.subtitle')}</p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 shrink-0 md:min-h-9"
                      disabled={roiBriefMutation.isPending}
                      onClick={() =>
                        roiBriefMutation.mutate({ campaignId: detail.id, language: lang })
                      }
                      data-testid="campaign-roi-brief-button"
                    >
                      {roiBriefMutation.isPending ? t('roiBrief.generating') : t('roiBrief.generateButton')}
                    </Button>
                  </div>

                  {activeRoiBriefResult && (
                    <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="campaign-roi-brief-output">
                      <p className="text-xs text-muted-foreground">
                        {t(`aiStates.${activeRoiBriefResult.state}`)}
                      </p>
                      <p className="text-sm text-foreground">{activeRoiBriefResult.summary}</p>
                      {activeRoiBriefResult.takeaways.length > 0 && (
                        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                          {activeRoiBriefResult.takeaways.map((line, idx) => (
                            <li key={idx}>{line}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </ProposalSurface>
              )}
            </>
          ) : null}
          </section>
          )}
        </div>
      )}

      {/* Create / Edit Campaign Dialog */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-w-lg" closeLabel={tCommon('close')}>
          <DialogHeader>
            <DialogTitle>{form.id ? t('form.editTitle') : t('form.createTitle')}</DialogTitle>
            <DialogDescription>{t('form.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {formError && <ErrorText>{formError}</ErrorText>}
            {!form.id && (
              <div className="space-y-1.5" data-testid="campaign-form-preset-chips">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('presets.quickPickLabel')}
                </span>
                <div
                  className="flex flex-wrap gap-1.5"
                  role="group"
                  aria-label={t('presets.quickPickLabel')}
                >
                  {QUICK_PRESET_KEYS.map((preset) => {
                    const meta = getMarketingCampaignPresetMeta(preset);
                    const active = form.occasionPreset === preset;
                    return (
                      <Button
                        key={preset}
                        type="button"
                        size="xs"
                        variant={active ? 'secondary' : 'outline'}
                        aria-pressed={active}
                        className="min-h-11 rounded-full px-2.5 md:min-h-7"
                        onClick={() => setForm((prev) => applyPresetToForm(prev, preset, lang))}
                        data-testid={`campaign-form-preset-${preset}`}
                      >
                        {lang === 'en' ? meta.labelEn : meta.labelVi}
                      </Button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="campaign-form-preset">{t('form.presetLabel')}</Label>
              <NativeSelect
                id="campaign-form-preset"
                value={form.occasionPreset}
                onChange={(e) => {
                  const preset = e.target.value as MarketingCampaignPreset | '';
                  setForm((prev) => applyPresetToForm(prev, preset, lang));
                }}
                className="min-h-11 w-full md:min-h-9"
              >
                <NativeSelectOption value="">{t('form.presetNone')}</NativeSelectOption>
                {MARKETING_CAMPAIGN_OCCASION_PRESETS.map((preset) => (
                  <NativeSelectOption key={preset.id} value={preset.id}>
                    {lang === 'en' ? preset.labelEn : preset.labelVi}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="campaign-form-name">{t('form.nameLabel')}</Label>
              <Input
                id="campaign-form-name"
                value={form.name}
                onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                placeholder={t('form.namePlaceholder')}
                className="min-h-11 md:min-h-9"
                data-testid="campaign-form-name"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="campaign-form-utm">{t('form.utmLabel')}</Label>
              <Input
                id="campaign-form-utm"
                value={form.utmCampaign}
                onChange={(e) => setForm((prev) => ({ ...prev, utmCampaign: e.target.value }))}
                placeholder="sale_10_10_2027"
                className="min-h-11 font-mono md:min-h-9"
                data-testid="campaign-form-utm"
              />
              <p className="text-xs text-muted-foreground">
                {t('form.utmPreview', { utm: effectiveUtmPreview })}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="campaign-form-start">{t('form.startsOnLabel')}</Label>
                <Input
                  id="campaign-form-start"
                  type="date"
                  value={form.startsOn}
                  onChange={(e) => setForm((prev) => ({ ...prev, startsOn: e.target.value }))}
                  className="min-h-11 md:min-h-9"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="campaign-form-end">{t('form.endsOnLabel')}</Label>
                <Input
                  id="campaign-form-end"
                  type="date"
                  value={form.endsOn}
                  onChange={(e) => setForm((prev) => ({ ...prev, endsOn: e.target.value }))}
                  className="min-h-11 md:min-h-9"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="campaign-form-budget">{t('form.budgetLabel')}</Label>
                <Input
                  id="campaign-form-budget"
                  inputMode="decimal"
                  value={form.budgetAmount}
                  onChange={(e) => setForm((prev) => ({ ...prev, budgetAmount: e.target.value }))}
                  placeholder="5000000"
                  className="min-h-11 md:min-h-9"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="campaign-form-currency">{t('form.currencyLabel')}</Label>
                <NativeSelect
                  id="campaign-form-currency"
                  value={form.currency}
                  onChange={(e) => setForm((prev) => ({ ...prev, currency: e.target.value }))}
                  className="min-h-11 w-full md:min-h-9"
                >
                  {BUDGET_CURRENCIES.map((cur) => (
                    <NativeSelectOption key={cur} value={cur}>
                      {cur}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="campaign-form-goal">{t('form.goalLabel')}</Label>
              <Textarea
                id="campaign-form-goal"
                rows={3}
                maxLength={500}
                value={form.goalSummary}
                onChange={(e) => setForm((prev) => ({ ...prev, goalSummary: e.target.value }))}
                placeholder={t('form.goalPlaceholder')}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              onClick={() => setFormOpen(false)}
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11 md:min-h-9"
              disabled={saveCampaignMutation.isPending}
              onClick={() => saveCampaignMutation.mutate()}
              data-testid="campaign-form-submit"
            >
              {saveCampaignMutation.isPending ? t('form.saving') : t('form.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Link Existing Multi-Channel Asset Dialog */}
      <Dialog open={linkOpen} onOpenChange={setLinkOpen}>
        <DialogContent className="max-w-md" closeLabel={tCommon('close')}>
          <DialogHeader>
            <DialogTitle>{t('linkDialog.title')}</DialogTitle>
            <DialogDescription>{t('linkDialog.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {linkError && <ErrorText>{linkError}</ErrorText>}
            <div className="space-y-1">
              <Label htmlFor="campaign-link-kind">{t('linkDialog.kindLabel')}</Label>
              <NativeSelect
                id="campaign-link-kind"
                value={linkKind}
                onChange={(e) => {
                  setLinkKind(e.target.value as MarketingCampaignAssetKind);
                  setLinkAssetId('');
                }}
                className="min-h-11 w-full md:min-h-9"
              >
                {MARKETING_CAMPAIGN_ASSET_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`assetKinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="campaign-link-asset">{t('linkDialog.assetLabel')}</Label>
              {assetOptionsQuery.isPending ? (
                <Spinner />
              ) : availableLinkCandidates.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('linkDialog.noOptions')}</p>
              ) : (
                <NativeSelect
                  id="campaign-link-asset"
                  value={linkAssetId}
                  onChange={(e) => setLinkAssetId(e.target.value)}
                  className="min-h-11 w-full md:min-h-9"
                  data-testid="campaign-link-asset-select"
                >
                  <NativeSelectOption value="">{t('linkDialog.selectPlaceholder')}</NativeSelectOption>
                  {availableLinkCandidates.map((opt) => (
                    <NativeSelectOption key={opt.assetId} value={opt.assetId}>
                      {opt.title}
                      {opt.status ? ` (${opt.status})` : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              onClick={() => setLinkOpen(false)}
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11 md:min-h-9"
              disabled={!linkAssetId || linkMutation.isPending}
              onClick={() => linkMutation.mutate()}
              data-testid="campaign-link-confirm"
            >
              {t('linkDialog.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Save Starter Kit Drafts Dialog (Strictly Draft-Only) */}
      <Dialog
        open={saveKitOpen}
        onOpenChange={(open) => {
          setSaveKitOpen(open);
          if (open) setSaveKitRequestId(crypto.randomUUID());
        }}
      >
        <DialogContent className="max-w-lg" closeLabel={tCommon('close')}>
          <DialogHeader>
            <DialogTitle>{t('saveKitDialog.title')}</DialogTitle>
            <DialogDescription>{t('saveKitDialog.description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {saveKitError && <ErrorText>{saveKitError}</ErrorText>}
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox
                checked={canCreateLandingPage && saveLandingPage}
                disabled={!canCreateLandingPage}
                onCheckedChange={(checked) => {
                  setSaveLandingPage(Boolean(checked));
                  setSaveKitRequestId(crypto.randomUUID());
                }}
              />
              <span>
                {t('saveKitDialog.createLandingPage')}
                {!canCreateLandingPage ? ` (${t('saveKitDialog.adminOnly')})` : ''}
              </span>
            </label>

            <div className="space-y-1.5">
              <div className="text-sm font-medium text-foreground">{t('saveKitDialog.socialChannelsLabel')}</div>
              {assetOptionsQuery.isPending ? (
                <Spinner />
              ) : (assetOptions?.socialChannels.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground">{t('saveKitDialog.noChannels')}</p>
              ) : (
                <div className="space-y-1 rounded-lg border border-border p-2">
                  {assetOptions?.socialChannels.map((ch) => (
                    <label key={ch.id} className="flex min-h-11 items-center gap-2 px-1 text-sm md:min-h-8">
                      <Checkbox
                        checked={selectedChannelIds.includes(ch.id)}
                        onCheckedChange={() => {
                          toggleChannelId(ch.id);
                          setSaveKitRequestId(crypto.randomUUID());
                        }}
                      />
                      <span>
                        {ch.displayName} ({ch.provider})
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="save-kit-email-topic">{t('saveKitDialog.emailTopicLabel')}</Label>
                <NativeSelect
                  id="save-kit-email-topic"
                  value={selectedEmailTopicId}
                  onChange={(e) => {
                    setSelectedEmailTopicId(e.target.value);
                    setSaveKitRequestId(crypto.randomUUID());
                  }}
                  className="min-h-11 w-full md:min-h-9"
                >
                  <NativeSelectOption value="">{t('saveKitDialog.skipEmailOption')}</NativeSelectOption>
                  {(assetOptions?.emailTopics ?? []).map((topic) => (
                    <NativeSelectOption key={topic.id} value={topic.id}>
                      {topic.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="save-kit-email-audience">{t('saveKitDialog.emailAudienceLabel')}</Label>
                <NativeSelect
                  id="save-kit-email-audience"
                  value={selectedEmailAudienceId}
                  onChange={(e) => {
                    setSelectedEmailAudienceId(e.target.value);
                    setSaveKitRequestId(crypto.randomUUID());
                  }}
                  className="min-h-11 w-full md:min-h-9"
                >
                  <NativeSelectOption value="">{t('saveKitDialog.skipEmailOption')}</NativeSelectOption>
                  {(assetOptions?.emailAudiences ?? []).map((aud) => (
                    <NativeSelectOption key={aud.id} value={aud.id}>
                      {aud.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <p className="text-xs text-muted-foreground">{t('saveKitDialog.draftSafetyNote')}</p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              onClick={() => setSaveKitOpen(false)}
            >
              {tCommon('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11 md:min-h-9"
              disabled={
                saveKitMutation.isPending ||
                (!(canCreateLandingPage && saveLandingPage) &&
                  selectedChannelIds.length === 0 &&
                  !(selectedEmailTopicId && selectedEmailAudienceId))
              }
              onClick={() => saveKitMutation.mutate()}
              data-testid="campaign-kit-save-confirm"
            >
              {saveKitMutation.isPending ? t('form.saving') : t('saveKitDialog.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
