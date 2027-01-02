// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EMAIL_AUDIENCE_KINDS,
  EMAIL_BEHAVIOUR_DEFAULT_DAYS,
  EMAIL_BEHAVIOUR_MAX_DAYS,
  EMAIL_BEHAVIOUR_MIN_DAYS,
  EMAIL_BEHAVIOUR_PRESETS,
  EMAIL_SEGMENT_DEAL_STATUSES,
  EMAIL_SEGMENT_MATCH_MODES,
  EMAIL_SEGMENT_MAX_DAYS,
  EMAIL_SEGMENT_MIN_DAYS,
  PARTY_SEARCH_LIMIT,
  type EmailAudience,
  type EmailAudienceKind,
  type EmailBehaviourPreset,
  type EmailSegmentDealStatus,
  type EmailSegmentFilter,
  type EmailSegmentMatchMode,
  type EmailTopic,
  type LoyaltyCampaignSuggestInput,
  type LoyaltyCampaignSuggestOutput,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from './ai-action-button.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { installedModules } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export type EmailSegmentPresetKey =
  | 'b2bTaxCode'
  | 'newLeadsNeverEmailed'
  | 'openDeals'
  | 'clickedLinks60d'
  | 'goldVip'
  | 'birthdayThisMonth'
  | 'reorderDue';

export interface EmailSegmentPresetDefinition {
  key: EmailSegmentPresetKey;
  filter: EmailSegmentFilter;
}

export const EMAIL_SEGMENT_PRESETS: readonly EmailSegmentPresetDefinition[] = [
  {
    key: 'goldVip',
    filter: {
      matchMode: 'all',
      loyaltyTiers: ['gold', 'vip'],
    },
  },
  {
    key: 'birthdayThisMonth',
    filter: {
      matchMode: 'all',
      birthdayMonth: 'current',
    },
  },
  {
    key: 'reorderDue',
    filter: {
      matchMode: 'all',
      reorderDue: true,
    },
  },
  {
    key: 'b2bTaxCode',
    filter: {
      matchMode: 'all',
      partyKind: 'organization',
      hasTaxCode: true,
    },
  },
  {
    key: 'newLeadsNeverEmailed',
    filter: {
      matchMode: 'all',
      createdWithinDays: 30,
      neverEmailed: true,
    },
  },
  {
    key: 'openDeals',
    filter: {
      matchMode: 'all',
      dealStatus: 'open',
    },
  },
  {
    key: 'clickedLinks60d',
    filter: {
      matchMode: 'all',
      clickedWithinDays: 60,
    },
  },
];

export function resolveGoldVipPresetFilter(
  presetFilter: EmailSegmentFilter,
  tiers: readonly { code: string }[] | undefined,
  tiersLoaded: boolean,
): EmailSegmentFilter | null {
  if (!tiersLoaded || !tiers || tiers.length === 0) return null;
  const nonBase = tiers.length > 1 ? tiers.slice(1) : tiers;
  const topCodes = nonBase.slice(-2).map((tier) => tier.code);
  return { ...presetFilter, loyaltyTiers: topCodes };
}

export function buildLoyaltyCampaignSuggestInput(args: {
  matchMode: EmailSegmentMatchMode;
  loyaltyTiers: readonly string[];
  minLtv: string | undefined;
  repeatBuyer: '' | 'yes' | 'no';
  locale: string;
}): LoyaltyCampaignSuggestInput {
  return {
    ...(args.matchMode === 'any' ? { matchMode: 'any' } : {}),
    ...(args.loyaltyTiers.length > 0 ? { loyaltyTiers: [...args.loyaltyTiers] } : {}),
    ...(args.minLtv !== undefined ? { minLtv: args.minLtv } : {}),
    ...(args.repeatBuyer === 'yes'
      ? { repeatBuyer: true }
      : args.repeatBuyer === 'no'
        ? { repeatBuyer: false }
        : {}),
    locale: args.locale.startsWith('en') ? 'en' : 'vi',
  };
}

type TaxCodeChoice = '' | 'yes' | 'no';

const PREVIEW_DEBOUNCE_MS = 300;

const isCrmInstalled = (): boolean => {
  try {
    return installedModules().includes('crm');
  } catch {
    return false;
  }
};

const refreshAudiences = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.email.audiences.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.audience.key() });
};

const MIN_LTV_RE = /^(0|[1-9]\d{0,15})(\.\d{1,4})?$/;

function parseOptionalMinLtv(raw: string): { ok: true; value: string | undefined } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!MIN_LTV_RE.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed };
}

function parseOptionalBoundedDays(
  raw: string,
  min: number,
  max: number,
): { ok: true; value: number | undefined } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

export interface EmailAudiencesPanelProps {
  topics: readonly EmailTopic[];
  initialEditorOpen?: boolean;
  initialKind?: EmailAudienceKind;
  initialFilter?: EmailSegmentFilter;
  active?: boolean;
}

export function EmailAudiencesPanel({
  topics,
  initialEditorOpen = false,
  initialKind = 'list',
  initialFilter,
  active = true,
}: EmailAudiencesPanelProps) {
  const t = useTranslations('email.audiences');
  const tCommon = useTranslations('common');
  const locale = useLocale();

  const [editorOpen, setEditorOpen] = useState(initialEditorOpen);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    if (!active) {
      setEditorOpen(false);
      setSelectedId(null);
    }
  }, [active]);

  const [kind, setKind] = useState<EmailAudienceKind>(initialKind);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  const [matchMode, setMatchMode] = useState<EmailSegmentMatchMode>(initialFilter?.matchMode ?? 'all');
  const [filterTopicId, setFilterTopicId] = useState(initialFilter?.topicId ?? '');
  const [filterVerifiedOnly, setFilterVerifiedOnly] = useState(initialFilter?.verifiedOnly ?? false);
  const [filterPartyKind, setFilterPartyKind] = useState<'' | 'person' | 'organization'>(initialFilter?.partyKind ?? '');
  const [filterQuery, setFilterQuery] = useState(initialFilter?.query ?? '');
  const [filterBehaviourPreset, setFilterBehaviourPreset] = useState<'' | EmailBehaviourPreset>(
    initialFilter?.behaviour?.preset ?? '',
  );
  const [filterBehaviourDays, setFilterBehaviourDays] = useState(
    String(initialFilter?.behaviour?.withinDays ?? EMAIL_BEHAVIOUR_DEFAULT_DAYS),
  );
  const [filterDealStatus, setFilterDealStatus] = useState<'' | EmailSegmentDealStatus>(
    initialFilter?.dealStatus ?? '',
  );
  const [filterDealStageIds, setFilterDealStageIds] = useState<string[]>(initialFilter?.dealStageIds ?? []);
  const [filterCompanyIds, setFilterCompanyIds] = useState<string[]>(initialFilter?.companyIds ?? []);
  const [filterAddressQuery, setFilterAddressQuery] = useState(initialFilter?.addressQuery ?? '');
  const [filterHasTaxCode, setFilterHasTaxCode] = useState<TaxCodeChoice>(
    initialFilter?.hasTaxCode === true ? 'yes' : initialFilter?.hasTaxCode === false ? 'no' : '',
  );
  const [filterCreatedWithinDays, setFilterCreatedWithinDays] = useState(
    initialFilter?.createdWithinDays !== undefined ? String(initialFilter.createdWithinDays) : '',
  );
  const [filterReceivedWithinDays, setFilterReceivedWithinDays] = useState(
    initialFilter?.receivedWithinDays !== undefined ? String(initialFilter.receivedWithinDays) : '',
  );
  const [filterClickedWithinDays, setFilterClickedWithinDays] = useState(
    initialFilter?.clickedWithinDays !== undefined ? String(initialFilter.clickedWithinDays) : '',
  );
  const [filterNeverEmailed, setFilterNeverEmailed] = useState(initialFilter?.neverEmailed ?? false);
  const [filterLoyaltyTiers, setFilterLoyaltyTiers] = useState<string[]>(initialFilter?.loyaltyTiers ?? []);
  const [filterMinLtv, setFilterMinLtv] = useState(initialFilter?.minLtv ?? '');
  const [filterRepeatBuyer, setFilterRepeatBuyer] = useState<TaxCodeChoice>(
    initialFilter?.repeatBuyer === true ? 'yes' : initialFilter?.repeatBuyer === false ? 'no' : '',
  );
  const [filterBirthdayMonth, setFilterBirthdayMonth] = useState<string>(
    initialFilter?.birthdayMonth !== undefined ? String(initialFilter.birthdayMonth) : '',
  );
  const [filterReorderDue, setFilterReorderDue] = useState<boolean>(initialFilter?.reorderDue === true);
  const [minLtvError, setMinLtvError] = useState<string | null>(null);
  const [loyaltyCampaignDraft, setLoyaltyCampaignDraft] = useState<LoyaltyCampaignSuggestOutput | null>(null);
  const [loyaltyDraftSubject, setLoyaltyDraftSubject] = useState('');
  const [loyaltyDraftPreheader, setLoyaltyDraftPreheader] = useState('');
  const [loyaltyDraftBody, setLoyaltyDraftBody] = useState('');

  const [aiDescription, setAiDescription] = useState('');
  const [aiDraftApplied, setAiDraftApplied] = useState(false);

  const [previewTopicId, setPreviewTopicId] = useState('');
  const [contactSearch, setContactSearch] = useState('');
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [behaviourDaysError, setBehaviourDaysError] = useState<string | null>(null);
  const [createdDaysError, setCreatedDaysError] = useState<string | null>(null);
  const [receivedDaysError, setReceivedDaysError] = useState<string | null>(null);
  const [clickedDaysError, setClickedDaysError] = useState<string | null>(null);

  const selectAudience = (nextId: string | null) => {
    setSelectedId(nextId);
    setSelectedContactIds([]);
  };

  const applyFilterState = (next: EmailSegmentFilter, syncPreviewNow = false) => {
    setMatchMode(next.matchMode ?? 'all');
    setFilterTopicId(next.topicId ?? '');
    setFilterVerifiedOnly(next.verifiedOnly === true);
    setFilterPartyKind(next.partyKind ?? '');
    setFilterQuery(next.query ?? '');
    setFilterBehaviourPreset(next.behaviour?.preset ?? '');
    setFilterBehaviourDays(String(next.behaviour?.withinDays ?? EMAIL_BEHAVIOUR_DEFAULT_DAYS));
    setFilterDealStatus(next.dealStatus ?? '');
    setFilterDealStageIds(next.dealStageIds ? [...next.dealStageIds] : []);
    setFilterCompanyIds(next.companyIds ? [...next.companyIds] : []);
    setFilterAddressQuery(next.addressQuery ?? '');
    setFilterHasTaxCode(next.hasTaxCode === true ? 'yes' : next.hasTaxCode === false ? 'no' : '');
    setFilterCreatedWithinDays(next.createdWithinDays !== undefined ? String(next.createdWithinDays) : '');
    setFilterReceivedWithinDays(next.receivedWithinDays !== undefined ? String(next.receivedWithinDays) : '');
    setFilterClickedWithinDays(next.clickedWithinDays !== undefined ? String(next.clickedWithinDays) : '');
    setFilterNeverEmailed(next.neverEmailed === true);
    setFilterLoyaltyTiers(next.loyaltyTiers ? [...next.loyaltyTiers] : []);
    setFilterMinLtv(next.minLtv ?? '');
    setFilterRepeatBuyer(next.repeatBuyer === true ? 'yes' : next.repeatBuyer === false ? 'no' : '');
    setFilterBirthdayMonth(next.birthdayMonth !== undefined ? String(next.birthdayMonth) : '');
    setFilterReorderDue(next.reorderDue === true);
    setMinLtvError(null);
    setLoyaltyCampaignDraft(null);
    setBehaviourDaysError(null);
    setCreatedDaysError(null);
    setReceivedDaysError(null);
    setClickedDaysError(null);
    if (syncPreviewNow) {
      setDebouncedPreviewInput({ filter: next });
    }
  };

  const resetEditor = () => {
    setEditingId(null);
    setKind('list');
    setName('');
    setDescription('');
    applyFilterState({});
    setAiDescription('');
    setAiDraftApplied(false);
    setLocalError(null);
    createMutation.reset();
    updateMutation.reset();
    aiDraftMutation.reset();
  };

  const openCreateSheet = () => {
    resetEditor();
    setEditorOpen(true);
  };

  const openEditSegment = (aud: EmailAudience) => {
    resetEditor();
    setEditingId(aud.id);
    setKind('segment');
    setName(aud.name);
    setDescription(aud.description ?? '');
    applyFilterState(aud.filter, true);
    setEditorOpen(true);
  };

  const draftFilterResult = useMemo(() => {
    const behaviourDays = filterBehaviourPreset
      ? parseOptionalBoundedDays(filterBehaviourDays, EMAIL_BEHAVIOUR_MIN_DAYS, EMAIL_BEHAVIOUR_MAX_DAYS)
      : { ok: true as const, value: undefined };
    const createdDays = parseOptionalBoundedDays(
      filterCreatedWithinDays,
      EMAIL_SEGMENT_MIN_DAYS,
      EMAIL_SEGMENT_MAX_DAYS,
    );
    const receivedDays = parseOptionalBoundedDays(
      filterReceivedWithinDays,
      EMAIL_SEGMENT_MIN_DAYS,
      EMAIL_SEGMENT_MAX_DAYS,
    );
    const clickedDays = parseOptionalBoundedDays(
      filterClickedWithinDays,
      EMAIL_SEGMENT_MIN_DAYS,
      EMAIL_SEGMENT_MAX_DAYS,
    );
    const minLtvParsed = parseOptionalMinLtv(filterMinLtv);

    const valid =
      (!filterBehaviourPreset || (behaviourDays.ok && behaviourDays.value !== undefined)) &&
      createdDays.ok &&
      receivedDays.ok &&
      clickedDays.ok &&
      minLtvParsed.ok;

    const filter: EmailSegmentFilter = {
      ...(matchMode === 'any' ? { matchMode: 'any' } : {}),
      ...(filterTopicId ? { topicId: filterTopicId } : {}),
      ...(filterVerifiedOnly ? { verifiedOnly: true } : {}),
      ...(filterPartyKind ? { partyKind: filterPartyKind } : {}),
      ...(filterQuery.trim() ? { query: filterQuery.trim() } : {}),
      ...(filterBehaviourPreset && behaviourDays.ok && behaviourDays.value !== undefined
        ? {
            behaviour: {
              preset: filterBehaviourPreset,
              withinDays: behaviourDays.value,
            },
          }
        : {}),
      ...(filterDealStageIds.length > 0 ? { dealStageIds: filterDealStageIds } : {}),
      ...(filterDealStatus ? { dealStatus: filterDealStatus } : {}),
      ...(filterCompanyIds.length > 0 ? { companyIds: filterCompanyIds } : {}),
      ...(filterAddressQuery.trim() ? { addressQuery: filterAddressQuery.trim() } : {}),
      ...(filterHasTaxCode === 'yes' ? { hasTaxCode: true } : filterHasTaxCode === 'no' ? { hasTaxCode: false } : {}),
      ...(createdDays.ok && createdDays.value !== undefined ? { createdWithinDays: createdDays.value } : {}),
      ...(receivedDays.ok && receivedDays.value !== undefined ? { receivedWithinDays: receivedDays.value } : {}),
      ...(clickedDays.ok && clickedDays.value !== undefined ? { clickedWithinDays: clickedDays.value } : {}),
      ...(filterNeverEmailed ? { neverEmailed: true } : {}),
      ...(filterLoyaltyTiers.length > 0 ? { loyaltyTiers: filterLoyaltyTiers } : {}),
      ...(minLtvParsed.ok && minLtvParsed.value !== undefined ? { minLtv: minLtvParsed.value } : {}),
      ...(filterRepeatBuyer === 'yes' ? { repeatBuyer: true } : filterRepeatBuyer === 'no' ? { repeatBuyer: false } : {}),
      ...(filterBirthdayMonth === 'current'
        ? { birthdayMonth: 'current' as const }
        : filterBirthdayMonth !== '' && Number.isInteger(Number(filterBirthdayMonth))
          ? { birthdayMonth: Number(filterBirthdayMonth) }
          : {}),
      ...(filterReorderDue ? { reorderDue: true } : {}),
    };

    return { valid, filter, behaviourDays, createdDays, receivedDays, clickedDays, minLtvParsed };
  }, [
    matchMode,
    filterTopicId,
    filterVerifiedOnly,
    filterPartyKind,
    filterQuery,
    filterBehaviourPreset,
    filterBehaviourDays,
    filterDealStageIds,
    filterDealStatus,
    filterCompanyIds,
    filterAddressQuery,
    filterHasTaxCode,
    filterCreatedWithinDays,
    filterReceivedWithinDays,
    filterClickedWithinDays,
    filterNeverEmailed,
    filterLoyaltyTiers,
    filterMinLtv,
    filterRepeatBuyer,
    filterBirthdayMonth,
    filterReorderDue,
  ]);

  const draftPreviewKey = useMemo(() => JSON.stringify(draftFilterResult.filter), [draftFilterResult.filter]);
  const [debouncedPreviewInput, setDebouncedPreviewInput] = useState<{
    filter: EmailSegmentFilter;
  }>(() => ({
    filter: draftFilterResult.filter,
  }));

  useEffect(() => {
    if (!editorOpen || kind !== 'segment' || !draftFilterResult.valid) return;
    const handle = setTimeout(() => {
      setDebouncedPreviewInput({ filter: draftFilterResult.filter });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [draftPreviewKey, editorOpen, kind, draftFilterResult.valid, draftFilterResult.filter]);

  const audiencesQuery = useQuery(orpc.email.audiences.queryOptions({ input: { includeArchived: false } }));
  const detailQuery = useQuery({
    ...orpc.email.audience.queryOptions({
      input: {
        id: selectedId ?? '',
        ...(previewTopicId ? { topicId: previewTopicId } : {}),
        limit: 100,
      },
    }),
    enabled: Boolean(selectedId),
  });
  const contactsQuery = useQuery({
    ...orpc.email.contacts.queryOptions({
      input: {
        ...(contactSearch.trim() ? { query: contactSearch.trim() } : {}),
        limit: 100,
      },
    }),
    enabled: Boolean(selectedId && detailQuery.data?.audience.kind === 'list'),
  });
  const previewCountQuery = useQuery({
    ...orpc.email.previewAudienceCount.queryOptions({
      input: debouncedPreviewInput,
    }),
    enabled: editorOpen && kind === 'segment' && draftFilterResult.valid,
  });
  const crmAvailable = isCrmInstalled();
  const crmStagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: editorOpen && kind === 'segment' && crmAvailable,
    retry: false,
  });
  const crmPartiesQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({ input: { q: '', limit: PARTY_SEARCH_LIMIT } }),
    enabled: editorOpen && kind === 'segment' && crmAvailable,
    retry: false,
  });
  const crmLoyaltyTiersQuery = useQuery({
    ...orpc.crm.loyalty.tiers.queryOptions({ input: {} }),
    enabled: editorOpen && kind === 'segment' && crmAvailable,
    retry: false,
  });
  const loyaltyCampaignSuggestMutation = useMutation(
    orpc.crm.loyalty.suggestCampaign.mutationOptions({
      onSuccess: (res) => {
        setLoyaltyCampaignDraft(res);
        setLoyaltyDraftSubject(res.subject);
        setLoyaltyDraftPreheader(res.preheader);
        setLoyaltyDraftBody(res.body);
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const createMutation = useMutation(
    orpc.email.createAudience.mutationOptions({
      onSuccess: () => {
        setEditorOpen(false);
        resetEditor();
        refreshAudiences();
        toast(t('createdToast'));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.email.updateAudience.mutationOptions({
      onSuccess: () => {
        setEditorOpen(false);
        resetEditor();
        refreshAudiences();
        toast(t('updatedToast'));
      },
    }),
  );

  const archiveMutation = useMutation(
    orpc.email.updateAudience.mutationOptions({
      onSuccess: (_res, vars) => {
        if (vars.archived && vars.id === selectedId) selectAudience(null);
        refreshAudiences();
        toast(t('archivedToast'));
      },
    }),
  );

  const addMembersMutation = useMutation(
    orpc.email.addAudienceMembers.mutationOptions({
      onSuccess: () => {
        setSelectedContactIds([]);
        refreshAudiences();
        toast(t('membersUpdatedToast'));
      },
    }),
  );

  const removeMembersMutation = useMutation(
    orpc.email.removeAudienceMembers.mutationOptions({
      onSuccess: () => {
        refreshAudiences();
        toast(t('membersUpdatedToast'));
      },
    }),
  );

  const aiDraftMutation = useMutation(orpc.email.draftSegmentFilterWithAi.mutationOptions());

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setLocalError(t('nameNeeded'));
      return;
    }
    setLocalError(null);

    if (kind === 'segment') {
      let hasFieldError = false;
      if (filterBehaviourPreset && (!draftFilterResult.behaviourDays.ok || draftFilterResult.behaviourDays.value === undefined)) {
        setBehaviourDaysError(
          t('behaviourDaysInvalid', {
            min: String(EMAIL_BEHAVIOUR_MIN_DAYS),
            max: String(EMAIL_BEHAVIOUR_MAX_DAYS),
          }),
        );
        hasFieldError = true;
      } else {
        setBehaviourDaysError(null);
      }
      const segmentDaysMsg = t('segmentDaysInvalid', {
        min: String(EMAIL_SEGMENT_MIN_DAYS),
        max: String(EMAIL_SEGMENT_MAX_DAYS),
      });
      if (!draftFilterResult.createdDays.ok) {
        setCreatedDaysError(segmentDaysMsg);
        hasFieldError = true;
      } else {
        setCreatedDaysError(null);
      }
      if (!draftFilterResult.minLtvParsed.ok) {
        setMinLtvError(t('loyaltyMinLtvInvalid'));
        hasFieldError = true;
      } else {
        setMinLtvError(null);
      }
      if (!draftFilterResult.receivedDays.ok) {
        setReceivedDaysError(segmentDaysMsg);
        hasFieldError = true;
      } else {
        setReceivedDaysError(null);
      }
      if (!draftFilterResult.clickedDays.ok) {
        setClickedDaysError(segmentDaysMsg);
        hasFieldError = true;
      } else {
        setClickedDaysError(null);
      }
      if (hasFieldError) return;
    }

    if (editingId) {
      updateMutation.mutate({
        id: editingId,
        name: trimmed,
        description: description.trim() || null,
        filter: draftFilterResult.filter,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    createMutation.mutate({
      kind,
      name: trimmed,
      description: description.trim() || null,
      ...(kind === 'segment' ? { filter: draftFilterResult.filter } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const toggleIdInList = (id: string, list: string[], setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);
  };

  const audiences = audiencesQuery.data?.audiences ?? [];
  const detail = detailQuery.data;
  const currentMemberSet = new Set(detail?.contacts.map((c) => c.contactPointId) ?? []);
  const addableContacts = (contactsQuery.data?.contacts ?? []).filter(
    (c) => c.erasedAt === null && Boolean(c.valueNorm) && !currentMemberSet.has(c.id),
  );
  const crmStages = crmStagesQuery.data ?? [];
  const crmCompanies = (crmPartiesQuery.data ?? []).filter((p) => p.kind === 'organization');
  const submitPending = createMutation.isPending || updateMutation.isPending;
  const submitError = editingId ? updateMutation.error : createMutation.error;

  const togglePickContact = (id: string) => {
    setSelectedContactIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-medium text-foreground">{t('listTitle')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button type="button" className={TOUCH_BUTTON} onClick={openCreateSheet}>
          {t('newButton')}
        </Button>
      </div>

      {audiencesQuery.isLoading ? (
        <CardSkeleton />
      ) : audiencesQuery.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : audiences.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <div className="space-y-2">
          {audiences.map((aud) => (
            <Card
              key={aud.id}
              className="flex flex-wrap items-center justify-between gap-3 p-3"
              data-testid="email-audience-card"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{aud.name}</span>
                  <Badge variant="outline">{t(`kinds.${aud.kind}`)}</Badge>
                  {aud.filter.matchMode === 'any' && <Badge variant="outline">{t('matchAnyBadge')}</Badge>}
                  {aud.filter.dealStatus && (
                    <Badge variant="outline">
                      {t('dealStatusBadge', { status: t(`dealStatuses.${aud.filter.dealStatus}`) })}
                    </Badge>
                  )}
                  {aud.filter.hasTaxCode === true && <Badge variant="outline">{t('hasTaxCodeBadge')}</Badge>}
                  {aud.filter.hasTaxCode === false && <Badge variant="outline">{t('noTaxCodeBadge')}</Badge>}
                  {aud.filter.addressQuery && (
                    <Badge variant="outline">{t('addressBadge', { query: aud.filter.addressQuery })}</Badge>
                  )}
                  {aud.filter.createdWithinDays !== undefined && (
                    <Badge variant="outline">
                      {t('createdWithinBadge', { days: String(aud.filter.createdWithinDays) })}
                    </Badge>
                  )}
                  {aud.filter.receivedWithinDays !== undefined && (
                    <Badge variant="outline">
                      {t('receivedWithinBadge', { days: String(aud.filter.receivedWithinDays) })}
                    </Badge>
                  )}
                  {aud.filter.clickedWithinDays !== undefined && (
                    <Badge variant="outline">
                      {t('clickedWithinBadge', { days: String(aud.filter.clickedWithinDays) })}
                    </Badge>
                  )}
                  {aud.filter.neverEmailed && <Badge variant="outline">{t('neverEmailedBadge')}</Badge>}
                  {aud.filter.behaviour && (
                    <Badge variant="outline">
                      {t('behaviourBadge', {
                        preset: t(`behaviourPresets.${aud.filter.behaviour.preset}`),
                        days: String(aud.filter.behaviour.withinDays),
                      })}
                    </Badge>
                  )}
                  <Badge variant="secondary" className="tabular-nums">{t('memberCount', { count: String(aud.memberCount) })}</Badge>
                </div>
                {aud.description && <p className="text-sm text-muted-foreground">{aud.description}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                {aud.kind === 'segment' && (
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    onClick={() => openEditSegment(aud)}
                  >
                    {t('editButton')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant={selectedId === aud.id ? 'default' : 'outline'}
                  className={TOUCH_BUTTON}
                  onClick={() => selectAudience(aud.id)}
                >
                  {t('inspectButton')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  disabled={archiveMutation.isPending}
                  onClick={() =>
                    archiveMutation.mutate({ id: aud.id, archived: true, idempotencyKey: crypto.randomUUID() })
                  }
                >
                  {t('archiveButton')}
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Sheet
        open={active && editorOpen}
        onOpenChange={(open) => {
          setEditorOpen(open);
          if (!open) resetEditor();
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-audience-create-sheet">
          <SheetHeader>
            <SheetTitle>{editingId ? t('editTitle') : t('createTitle')}</SheetTitle>
            <SheetDescription>{t('subtitle')}</SheetDescription>
          </SheetHeader>
          <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSubmit} noValidate>
            <SheetBody className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('kindLabel')} id="email-audience-kind">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={kind}
                      disabled={Boolean(editingId)}
                      onChange={(e) => setKind(e.target.value as EmailAudienceKind)}
                    >
                      {EMAIL_AUDIENCE_KINDS.map((k) => (
                        <NativeSelectOption key={k} value={k}>
                          {t(`kinds.${k}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                <Field label={t('nameLabel')} id="email-audience-name" error={localError ?? undefined}>
                  {(control) => (
                    <Input
                      {...control}
                      className="min-h-11"
                      value={name}
                      placeholder={t('namePlaceholder')}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>
              </div>

              <Field label={t('descriptionLabel')} id="email-audience-desc">
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    value={description}
                    placeholder={t('descriptionPlaceholder')}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                )}
              </Field>

              {kind === 'segment' && (
                <div className="space-y-4 rounded-md border border-border p-3" data-testid="email-segment-builder">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-medium text-foreground">{t('segmentRulesTitle')}</p>
                      {aiDraftApplied && <Badge variant="secondary">{t('aiDraftBadge')}</Badge>}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground">{t('matchModeLabel')}</span>
                      <SegmentedControl
                        value={matchMode}
                        onValueChange={(next) => setMatchMode(next)}
                        aria-label={t('matchModeLabel')}
                        data-testid="email-segment-match-mode"
                      >
                        {EMAIL_SEGMENT_MATCH_MODES.map((mode) => (
                          <SegmentedControlItem
                            key={mode}
                            value={mode}
                            data-testid={`email-segment-match-${mode}`}
                          >
                            {t(`matchModes.${mode}`)}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                    </div>
                  </div>

                  {/* Live pre-save recipient count preview */}
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
                    data-testid="email-segment-live-preview"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{t('previewTitle')}</span>
                      <InfoPopover label={t('previewInfoLabel')} title={t('previewTitle')}>
                        {t('previewInfo')}
                      </InfoPopover>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {!draftFilterResult.valid ? null : previewCountQuery.isLoading ? (
                        <Badge variant="outline">{t('previewLoading')}</Badge>
                      ) : previewCountQuery.isError ? (
                        <span className="text-xs text-destructive">{t('previewError')}</span>
                      ) : previewCountQuery.data ? (
                        <>
                          <Badge
                            variant="outline"
                            className={cn('tabular-nums', previewCountQuery.isFetching && 'opacity-60')}
                            data-testid="email-segment-preview-total"
                          >
                            {t('previewTotalBadge', { count: String(previewCountQuery.data.totalMatched) })}
                          </Badge>
                          <Badge
                            variant="secondary"
                            className={cn('tabular-nums', previewCountQuery.isFetching && 'opacity-60')}
                            data-testid="email-segment-preview-mailable"
                          >
                            {t('previewMailableBadge', { count: String(previewCountQuery.data.subscribedMailable) })}
                          </Badge>
                        </>
                      ) : null}
                    </div>
                  </div>

                  {/* 1-click SME presets */}
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-muted-foreground">{t('presetsLabel')}</p>
                    <div className="flex flex-wrap gap-2" data-testid="email-segment-presets">
                      {EMAIL_SEGMENT_PRESETS.filter(
                        (preset) =>
                          (preset.key !== 'goldVip' &&
                            preset.key !== 'birthdayThisMonth' &&
                            preset.key !== 'reorderDue') ||
                          crmAvailable,
                      ).map((preset) => {
                        const isGoldVip = preset.key === 'goldVip';
                        const isGoldVipLoading = isGoldVip && crmAvailable && crmLoyaltyTiersQuery.isPending;
                        const isGoldVipUnavailable =
                          isGoldVip && crmAvailable && !crmLoyaltyTiersQuery.isPending && !crmLoyaltyTiersQuery.isSuccess;
                        return (
                          <Button
                            key={preset.key}
                            type="button"
                            variant="outline"
                            size="sm"
                            className={TOUCH_BUTTON}
                            disabled={isGoldVipLoading}
                            aria-busy={isGoldVipLoading || undefined}
                            data-testid={`email-segment-preset-${preset.key}`}
                            onClick={() => {
                              let resolvedFilter: EmailSegmentFilter = preset.filter;
                              if (isGoldVip) {
                                const next = resolveGoldVipPresetFilter(
                                  preset.filter,
                                  crmLoyaltyTiersQuery.data?.tiers,
                                  crmLoyaltyTiersQuery.isSuccess,
                                );
                                if (!next) {
                                  if (isGoldVipUnavailable) {
                                    toast(t('loadError'), 'error');
                                  }
                                  return;
                                }
                                resolvedFilter = next;
                              }
                              applyFilterState(resolvedFilter, true);
                              setAiDraftApplied(false);
                              if (!name.trim()) {
                                setName(t(`presets.${preset.key}`));
                              }
                            }}
                          >
                            {t(`presets.${preset.key}`)}
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Optional AI coworker suggestion */}
                  <div className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5">
                    <label htmlFor="email-segment-ai-input" className="block text-xs font-medium text-foreground">
                      {t('aiSuggestLabel')}
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <Input
                        id="email-segment-ai-input"
                        maxLength={1000}
                        className="min-h-11 flex-1"
                        value={aiDescription}
                        placeholder={t('aiSuggestPlaceholder')}
                        onChange={(e) => setAiDescription(e.target.value)}
                        data-testid="email-segment-ai-input"
                      />
                      <AiActionButton
                        aiModule="email"
                        type="button"
                        variant="outline"
                        className={`${TOUCH_BUTTON} shrink-0`}
                        disabled={aiDraftMutation.isPending || !aiDescription.trim()}
                        data-testid="email-segment-ai-button"
                        onClick={() => {
                          aiDraftMutation.mutate(
                            {
                              description: aiDescription.trim(),
                              language: locale === 'en' ? 'en' : 'vi',
                            },
                            {
                              onSuccess: (res) => {
                                applyFilterState(res.filter, true);
                                if (!name.trim() && res.suggestedName) {
                                  setName(res.suggestedName);
                                }
                                setAiDraftApplied(true);
                                toast(t('aiDraftAppliedToast'), 'success');
                              },
                            },
                          );
                        }}
                      >
                        {aiDraftMutation.isPending ? t('aiSuggestingButton') : t('aiSuggestButton')}
                      </AiActionButton>
                    </div>
                    {aiDraftMutation.error && <ErrorText>{errorMessage(aiDraftMutation.error)}</ErrorText>}
                  </div>

                  {/* Contact & CRM rules */}
                  <DisclosureCard title={t('crmRulesTitle')} defaultOpen keepMounted>
                    <div className="space-y-3">
                      <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('filterTopic')} id="email-segment-topic">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={filterTopicId}
                            onChange={(e) => setFilterTopicId(e.target.value)}
                          >
                            <NativeSelectOption value="">{t('anyTopic')}</NativeSelectOption>
                            {topics
                              .filter((tp) => !tp.archivedAt)
                              .map((tp) => (
                                <NativeSelectOption key={tp.id} value={tp.id}>
                                  {tp.name}
                                </NativeSelectOption>
                              ))}
                          </NativeSelect>
                        )}
                      </Field>
                      <Field label={t('filterPartyKind')} id="email-segment-party-kind">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={filterPartyKind}
                            onChange={(e) => setFilterPartyKind(e.target.value as '' | 'person' | 'organization')}
                          >
                            <NativeSelectOption value="">{t('anyPartyKind')}</NativeSelectOption>
                            <NativeSelectOption value="person">{t('partyKinds.person')}</NativeSelectOption>
                            <NativeSelectOption value="organization">{t('partyKinds.organization')}</NativeSelectOption>
                          </NativeSelect>
                        )}
                      </Field>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('filterHasTaxCode')} id="email-segment-tax-code">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={filterHasTaxCode}
                            onChange={(e) => setFilterHasTaxCode(e.target.value as TaxCodeChoice)}
                          >
                            <NativeSelectOption value="">{t('taxCodeOptions.any')}</NativeSelectOption>
                            <NativeSelectOption value="yes">{t('taxCodeOptions.yes')}</NativeSelectOption>
                            <NativeSelectOption value="no">{t('taxCodeOptions.no')}</NativeSelectOption>
                          </NativeSelect>
                        )}
                      </Field>
                      <Field label={t('filterDealStatus')} id="email-segment-deal-status">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={filterDealStatus}
                            onChange={(e) => setFilterDealStatus(e.target.value as '' | EmailSegmentDealStatus)}
                          >
                            <NativeSelectOption value="">{t('anyDealStatus')}</NativeSelectOption>
                            {EMAIL_SEGMENT_DEAL_STATUSES.map((status) => (
                              <NativeSelectOption key={status} value={status}>
                                {t(`dealStatuses.${status}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('filterAddressQuery')} id="email-segment-address">
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            maxLength={120}
                            value={filterAddressQuery}
                            placeholder={t('filterAddressPlaceholder')}
                            onChange={(e) => setFilterAddressQuery(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field
                        label={t('filterCreatedWithinDays')}
                        id="email-segment-created-days"
                        error={createdDaysError ?? undefined}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            inputMode="numeric"
                            min={EMAIL_SEGMENT_MIN_DAYS}
                            max={EMAIL_SEGMENT_MAX_DAYS}
                            className="min-h-11"
                            value={filterCreatedWithinDays}
                            onChange={(e) => {
                              setFilterCreatedWithinDays(e.target.value);
                              setCreatedDaysError(null);
                            }}
                          />
                        )}
                      </Field>
                    </div>

                    <Field label={t('filterQuery')} id="email-segment-query">
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          maxLength={120}
                          value={filterQuery}
                          placeholder={t('filterQueryPlaceholder')}
                          onChange={(e) => setFilterQuery(e.target.value)}
                        />
                      )}
                    </Field>

                    {crmStages.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-foreground">{t('filterDealStages')}</p>
                        <div className="flex flex-wrap gap-2" role="group" aria-label={t('filterDealStages')}>
                          {crmStages.map((stage) => {
                            const selected = filterDealStageIds.includes(stage.id);
                            return (
                              <Button
                                key={stage.id}
                                type="button"
                                size="sm"
                                variant={selected ? 'default' : 'outline'}
                                className={TOUCH_BUTTON}
                                aria-pressed={selected}
                                onClick={() => toggleIdInList(stage.id, filterDealStageIds, setFilterDealStageIds)}
                              >
                                {stage.name}
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {crmCompanies.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-foreground">{t('filterCompanies')}</p>
                        <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto" role="group" aria-label={t('filterCompanies')}>
                          {crmCompanies.map((company) => {
                            const selected = filterCompanyIds.includes(company.id);
                            return (
                              <Button
                                key={company.id}
                                type="button"
                                size="sm"
                                variant={selected ? 'default' : 'outline'}
                                className={TOUCH_BUTTON}
                                aria-pressed={selected}
                                onClick={() => toggleIdInList(company.id, filterCompanyIds, setFilterCompanyIds)}
                              >
                                {company.name}
                              </Button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('filterBehaviourPreset')} id="email-segment-behaviour-preset">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={filterBehaviourPreset}
                            onChange={(e) => {
                              const nextPreset = e.target.value as '' | EmailBehaviourPreset;
                              setFilterBehaviourPreset(nextPreset);
                              if (!nextPreset) setBehaviourDaysError(null);
                            }}
                          >
                            <NativeSelectOption value="">{t('anyBehaviourPreset')}</NativeSelectOption>
                            {EMAIL_BEHAVIOUR_PRESETS.map((preset) => (
                              <NativeSelectOption key={preset} value={preset}>
                                {t(`behaviourPresets.${preset}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                      {filterBehaviourPreset && (
                        <Field
                          label={t('filterBehaviourDays')}
                          id="email-segment-behaviour-days"
                          error={behaviourDaysError ?? undefined}
                        >
                          {(control) => (
                            <Input
                              {...control}
                              type="number"
                              inputMode="numeric"
                              min={EMAIL_BEHAVIOUR_MIN_DAYS}
                              max={EMAIL_BEHAVIOUR_MAX_DAYS}
                              className="min-h-11"
                              value={filterBehaviourDays}
                              onChange={(e) => {
                                setFilterBehaviourDays(e.target.value);
                                setBehaviourDaysError(null);
                              }}
                            />
                          )}
                        </Field>
                      )}
                      </div>
                    </div>
                  </DisclosureCard>

                  {/* Customer Loyalty & Repeat-Buyer LTV filters (#12391, Wave F5) */}
                  {crmAvailable && (
                    <DisclosureCard title={t('loyaltyRulesTitle')} keepMounted>
                      <div className="space-y-3" data-testid="email-segment-loyalty-rules">
                        {(crmLoyaltyTiersQuery.data?.tiers ?? []).length > 0 && (
                          <div className="space-y-1.5">
                            <p className="text-xs font-medium text-foreground">{t('loyaltyTiersLabel')}</p>
                            <div className="flex flex-wrap gap-2" role="group" aria-label={t('loyaltyTiersLabel')}>
                              {(crmLoyaltyTiersQuery.data?.tiers ?? []).map((tier) => {
                                const selected = filterLoyaltyTiers.includes(tier.code);
                                return (
                                  <Button
                                    key={tier.code}
                                    type="button"
                                    size="sm"
                                    variant={selected ? 'default' : 'outline'}
                                    className={TOUCH_BUTTON}
                                    aria-pressed={selected}
                                    data-testid={`email-segment-loyalty-tier-${tier.code}`}
                                    onClick={() => toggleIdInList(tier.code, filterLoyaltyTiers, setFilterLoyaltyTiers)}
                                  >
                                    {tier.name}
                                  </Button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Field
                            label={t('loyaltyMinLtvLabel', { currency: crmLoyaltyTiersQuery.data?.currency ?? 'VND' })}
                            id="email-segment-min-ltv"
                            error={minLtvError ?? undefined}
                          >
                            {(control) => (
                              <Input
                                {...control}
                                type="text"
                                inputMode="decimal"
                                className="min-h-11 tabular-nums"
                                placeholder={t('loyaltyMinLtvPlaceholder')}
                                value={filterMinLtv}
                                data-testid="email-segment-min-ltv-input"
                                onChange={(e) => {
                                  setFilterMinLtv(e.target.value);
                                  setMinLtvError(null);
                                }}
                              />
                            )}
                          </Field>
                          <Field label={t('loyaltyRepeatBuyerLabel')} id="email-segment-repeat-buyer">
                            {(control) => (
                              <NativeSelect
                                {...control}
                                className="min-h-11 w-full"
                                value={filterRepeatBuyer}
                                data-testid="email-segment-repeat-buyer-select"
                                onChange={(e) => setFilterRepeatBuyer(e.target.value as TaxCodeChoice)}
                              >
                                <NativeSelectOption value="">{t('loyaltyRepeatAny')}</NativeSelectOption>
                                <NativeSelectOption value="yes">{t('loyaltyRepeatYes')}</NativeSelectOption>
                                <NativeSelectOption value="no">{t('loyaltyRepeatNo')}</NativeSelectOption>
                              </NativeSelect>
                            )}
                          </Field>
                        </div>

                        <div className="grid gap-3 border-t border-border/60 pt-2.5 sm:grid-cols-2">
                          <Field label={t('lifecycleBirthdayMonthLabel')} id="email-segment-birthday-month">
                            {(control) => (
                              <NativeSelect
                                {...control}
                                className="min-h-11 w-full"
                                value={filterBirthdayMonth}
                                data-testid="email-segment-birthday-month-select"
                                onChange={(e) => setFilterBirthdayMonth(e.target.value)}
                              >
                                <NativeSelectOption value="">{t('lifecycleBirthdayAny')}</NativeSelectOption>
                                <NativeSelectOption value="current">{t('lifecycleBirthdayCurrent')}</NativeSelectOption>
                                {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((m) => (
                                  <NativeSelectOption key={m} value={String(m)}>
                                    {t('lifecycleBirthdayMonthOption', { month: String(m) })}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            )}
                          </Field>
                          <div className="flex items-end pb-1">
                            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                              <Checkbox
                                checked={filterReorderDue}
                                onCheckedChange={(checked) => setFilterReorderDue(checked === true)}
                                data-testid="email-segment-reorder-due-checkbox"
                              />
                              <span>{t('lifecycleReorderDueLabel')}</span>
                            </label>
                          </div>
                        </div>

                        <div className="space-y-2 border-t border-border/60 pt-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs text-muted-foreground">{t('loyaltyCampaignSuggestHint')}</span>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={TOUCH_BUTTON}
                              disabled={loyaltyCampaignSuggestMutation.isPending || !draftFilterResult.minLtvParsed.ok}
                              data-testid="email-segment-loyalty-campaign-btn"
                              onClick={() =>
                                loyaltyCampaignSuggestMutation.mutate(
                                  buildLoyaltyCampaignSuggestInput({
                                    matchMode,
                                    loyaltyTiers: filterLoyaltyTiers,
                                    minLtv: draftFilterResult.minLtvParsed.ok
                                      ? draftFilterResult.minLtvParsed.value
                                      : undefined,
                                    repeatBuyer: filterRepeatBuyer,
                                    locale,
                                  }),
                                )
                              }
                            >
                              {t('loyaltyCampaignSuggestAction')}
                            </Button>
                          </div>
                          {loyaltyCampaignDraft && (
                            <div
                              className="space-y-2 rounded-md border border-border bg-muted/30 p-3"
                              data-testid="email-segment-loyalty-campaign-draft"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-medium text-foreground">
                                  {t('loyaltyCampaignDraftTitle', { count: String(loyaltyCampaignDraft.matchedCount) })}
                                </span>
                                <Badge variant={loyaltyCampaignDraft.tainted ? 'proposal' : 'outline'}>
                                  {loyaltyCampaignDraft.ai === 'used' ? t('loyaltyDraftStateAi') : t('loyaltyDraftStateTemplate')}
                                </Badge>
                              </div>
                              <Field label={t('loyaltyCampaignSubjectLabel')} id="loyalty-campaign-subject">
                                {(control) => (
                                  <Input
                                    {...control}
                                    className="min-h-11"
                                    value={loyaltyDraftSubject}
                                    onChange={(e) => setLoyaltyDraftSubject(e.target.value)}
                                  />
                                )}
                              </Field>
                              <Field label={t('loyaltyCampaignPreheaderLabel')} id="loyalty-campaign-preheader">
                                {(control) => (
                                  <Input
                                    {...control}
                                    className="min-h-11"
                                    value={loyaltyDraftPreheader}
                                    onChange={(e) => setLoyaltyDraftPreheader(e.target.value)}
                                  />
                                )}
                              </Field>
                              <Field label={t('loyaltyCampaignBodyLabel')} id="loyalty-campaign-body">
                                {(control) => (
                                  <Textarea
                                    {...control}
                                    rows={4}
                                    className="text-xs"
                                    value={loyaltyDraftBody}
                                    onChange={(e) => setLoyaltyDraftBody(e.target.value)}
                                  />
                                )}
                              </Field>
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs text-muted-foreground">{t('loyaltyCampaignReviewHint')}</span>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={TOUCH_BUTTON}
                                  onClick={() => {
                                    const fullText = `${loyaltyDraftSubject}\n\n${loyaltyDraftBody}`;
                                    void navigator.clipboard
                                      .writeText(fullText)
                                      .then(() => toast(t('loyaltyCampaignCopiedToast'), 'success'))
                                      .catch(() => toast(t('loyaltyCampaignCopyFailedToast'), 'error'));
                                  }}
                                >
                                  {t('loyaltyCampaignCopyButton')}
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </DisclosureCard>
                  )}

                  {/* Opt-in email activity rules */}
                  <DisclosureCard title={t('activityRulesTitle')} keepMounted>
                    <div className="space-y-3">
                      <div className="flex items-center justify-end">
                        <InfoPopover label={t('activityInfoLabel')} title={t('activityRulesTitle')}>
                          {t('activityInfo')}
                        </InfoPopover>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                      <Field
                        label={t('filterReceivedWithinDays')}
                        id="email-segment-received-days"
                        error={receivedDaysError ?? undefined}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            inputMode="numeric"
                            min={EMAIL_SEGMENT_MIN_DAYS}
                            max={EMAIL_SEGMENT_MAX_DAYS}
                            className="min-h-11"
                            value={filterReceivedWithinDays}
                            onChange={(e) => {
                              setFilterReceivedWithinDays(e.target.value);
                              setReceivedDaysError(null);
                            }}
                          />
                        )}
                      </Field>
                      <Field
                        label={t('filterClickedWithinDays')}
                        id="email-segment-clicked-days"
                        error={clickedDaysError ?? undefined}
                      >
                        {(control) => (
                          <Input
                            {...control}
                            type="number"
                            inputMode="numeric"
                            min={EMAIL_SEGMENT_MIN_DAYS}
                            max={EMAIL_SEGMENT_MAX_DAYS}
                            className="min-h-11"
                            value={filterClickedWithinDays}
                            onChange={(e) => {
                              setFilterClickedWithinDays(e.target.value);
                              setClickedDaysError(null);
                            }}
                          />
                        )}
                      </Field>
                    </div>

                    <div className="space-y-2">
                      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm text-foreground">
                        <span>{t('filterNeverEmailed')}</span>
                        <Switch
                          checked={filterNeverEmailed}
                          onCheckedChange={(checked) => setFilterNeverEmailed(checked === true)}
                        />
                      </label>
                      <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm text-foreground">
                        <span>{t('filterVerifiedOnly')}</span>
                        <Switch
                          checked={filterVerifiedOnly}
                          onCheckedChange={(checked) => setFilterVerifiedOnly(checked === true)}
                        />
                      </label>
                    </div>
                    </div>
                  </DisclosureCard>
                </div>
              )}

              {submitError && <ErrorText>{errorMessage(submitError)}</ErrorText>}
            </SheetBody>
            <SheetFooter>
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setEditorOpen(false)}>
                {tCommon('cancel')}
              </Button>
              <Button type="submit" className={TOUCH_BUTTON} disabled={submitPending}>
                {editingId ? t('saveButton') : t('createButton')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={active && selectedId !== null} onOpenChange={(nextOpen) => { if (!nextOpen) selectAudience(null); }}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-xl" data-testid="email-audience-detail">
          {detailQuery.isLoading ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <CardSkeleton />
              </SheetBody>
            </>
          ) : detailQuery.isError ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <ErrorText>{t('loadError')}</ErrorText>
              </SheetBody>
            </>
          ) : detail ? (
            <>
              <SheetHeader>
                <SheetTitle>{detail.audience.name}</SheetTitle>
                <SheetDescription className="tabular-nums">{t('eligibleSummary', { count: String(detail.eligibleCount) })}</SheetDescription>
              </SheetHeader>
              <SheetBody className="space-y-4">
                <Field label={t('narrowByTopic')} id="email-audience-preview-topic">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={previewTopicId}
                      onChange={(e) => setPreviewTopicId(e.target.value)}
                    >
                      <NativeSelectOption value="">{t('anyTopic')}</NativeSelectOption>
                      {topics
                        .filter((tp) => !tp.archivedAt)
                        .map((tp) => (
                          <NativeSelectOption key={tp.id} value={tp.id}>
                            {tp.name}
                          </NativeSelectOption>
                        ))}
                    </NativeSelect>
                  )}
                </Field>

                {detail.audience.kind === 'list' && (
                  <div className="space-y-3 rounded-md border border-border p-3">
                    <p className="text-sm font-medium text-foreground">{t('addMembersTitle')}</p>
                    <Field label={t('searchContactsLabel')} id="email-audience-contact-search">
                      {(control) => (
                        <Input
                          {...control}
                          type="search"
                          className="min-h-11"
                          value={contactSearch}
                          placeholder={t('searchContactsPlaceholder')}
                          onChange={(e) => setContactSearch(e.target.value)}
                        />
                      )}
                    </Field>
                    {contactsQuery.isLoading ? (
                      <p className="text-sm text-muted-foreground">{t('loadingContacts')}</p>
                    ) : addableContacts.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t('noMoreContacts')}</p>
                    ) : (
                      <>
                        <div className="max-h-48 space-y-1 overflow-y-auto">
                          {addableContacts.map((c) => (
                            <label key={c.id} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                              <Checkbox
                                checked={selectedContactIds.includes(c.id)}
                                onCheckedChange={() => togglePickContact(c.id)}
                              />
                              <span>
                                {c.partyName} ({c.valueNorm})
                              </span>
                            </label>
                          ))}
                        </div>
                        <Button
                          type="button"
                          className={TOUCH_BUTTON}
                          disabled={selectedContactIds.length === 0 || addMembersMutation.isPending}
                          onClick={() =>
                            addMembersMutation.mutate({
                              audienceId: detail.audience.id,
                              contactPointIds: selectedContactIds,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {t('addSelectedButton')}
                        </Button>
                      </>
                    )}
                  </div>
                )}

                {detail.contacts.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('emptyMembers')}</p>
                ) : (
                  <Table>
                    <TableCaption className="sr-only">{detail.audience.name}</TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">{t('colName')}</TableHead>
                        <TableHead scope="col">{t('colEmail')}</TableHead>
                        <TableHead scope="col">{t('colTopicStatus')}</TableHead>
                        {detail.audience.kind === 'list' && (
                          <TableHead scope="col">{t('colActions')}</TableHead>
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.contacts.map((c) => (
                        <TableRow key={c.contactPointId}>
                          <TableCell className="text-foreground">{c.partyName}</TableCell>
                          <TableCell className="font-mono text-xs text-foreground">{c.email ?? '-'}</TableCell>
                          <TableCell>
                            <div className="flex flex-wrap gap-1">
                              {c.subscribedToTopic === true && <Badge variant="secondary">{t('subscribedBadge')}</Badge>}
                              {c.subscribedToTopic === false && <Badge variant="outline">{t('notSubscribedBadge')}</Badge>}
                              {c.suppressed && <Badge variant="destructive">{t('suppressedBadge')}</Badge>}
                            </div>
                          </TableCell>
                          {detail.audience.kind === 'list' && (
                            <TableCell>
                              <Button
                                type="button"
                                variant="outline"
                                className={TOUCH_BUTTON}
                                disabled={removeMembersMutation.isPending}
                                onClick={() =>
                                  removeMembersMutation.mutate({
                                    audienceId: detail.audience.id,
                                    contactPointIds: [c.contactPointId],
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                              >
                                {t('removeMemberButton')}
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
