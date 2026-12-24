// SPDX-License-Identifier: AGPL-3.0-only
// Marketing campaign landing pages & lead forms (/p/<slug>) feeding CRM pipelines with optional Uy copy draft (#12123).
// Works 100% with AI off and default CRM pipeline wiring; Uy drafts tainted copy inside the editor and a human approves Publish.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  COWORKER_ROSTER,
  LANDING_PAGE_ACCENTS,
  LANDING_PAGE_BENEFITS_MAX,
  LANDING_PAGE_CATALOG_ITEMS_MAX,
  LANDING_PAGE_CATALOG_MAX_QTY_MAX,
  LANDING_PAGE_CATALOG_VAT_RATES,
  LANDING_PAGE_DEFAULT_FORM_FIELDS,
  LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI,
  LANDING_PAGE_FAQS_MAX,
  LANDING_PAGE_FIELD_MODES,
  LANDING_PAGE_SLUG,
  type LandingPageAccent,
  type LandingPageCatalogSourceKind,
  type LandingPageCatalogVatRate,
  type LandingPageDetail,
  type LandingPageFaq,
  type LandingPageFieldMode,
  type LandingPageFormFields,
  type LandingPageStatus,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { MediaField, Thumb, type MediaItem } from '../components/social-media.tsx';
import { ErrorText, PageHeader, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { buildUtmUrl, landingPageUrl, slugFromTitle } from '../lib/social-landing-pages.ts';

type EditorTab = 'content' | 'catalog' | 'form' | 'share';

interface CatalogItemDraft {
  id?: string;
  sourceKind: LandingPageCatalogSourceKind;
  sourceId: string | null;
  displayTitle: string;
  description: string;
  unit: string;
  unitPrice: string;
  currency: string;
  vatRate: LandingPageCatalogVatRate;
  maxQty: number;
  media: MediaItem[];
  active: boolean;
}

interface FormDraft {
  slug: string;
  title: string;
  headline: string;
  subheadline: string;
  hero: MediaItem[];
  accent: LandingPageAccent;
  benefits: string[];
  offerTitle: string;
  offerHighlight: string;
  offerNote: string;
  faqs: LandingPageFaq[];
  ctaLabel: string;
  thankYouMessage: string;
  formFields: LandingPageFormFields;
  crmPipelineId: string;
  crmStageId: string;
  sourceTag: string;
  emailSequenceId: string;
  emailConsentLabel: string;
  allowPromoCode: boolean;
  webChatEnabled: boolean;
  catalogEnabled: boolean;
  checkoutCtaLabel: string;
  catalogItems: CatalogItemDraft[];
  showTestimonials: boolean;
  testimonialIds: string[];
}

const STATUS_TONE: Record<LandingPageStatus, 'secondary' | 'success' | 'outline'> = {
  draft: 'secondary',
  published: 'success',
  archived: 'outline',
};

function draftFromDetail(page: LandingPageDetail): FormDraft {
  return {
    slug: page.slug,
    title: page.title,
    headline: page.headline,
    subheadline: page.subheadline ?? '',
    hero: page.heroFileId ? [{ fileId: page.heroFileId, altText: '', mime: 'image/jpeg', sizeBytes: 0 }] : [],
    accent: page.accent,
    benefits: page.benefits.length > 0 ? [...page.benefits] : [''],
    offerTitle: page.offerTitle ?? '',
    offerHighlight: page.offerHighlight ?? '',
    offerNote: page.offerNote ?? '',
    faqs: page.faqs.length > 0 ? page.faqs.map((f) => ({ ...f })) : [],
    ctaLabel: page.ctaLabel,
    thankYouMessage: page.thankYouMessage ?? '',
    formFields: { ...page.formFields },
    crmPipelineId: page.pipelineId ?? '',
    crmStageId: page.stageId ?? '',
    sourceTag: page.sourceTag ?? '',
    emailSequenceId: page.emailSequenceId ?? '',
    emailConsentLabel: page.emailConsentLabel ?? LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI,
    allowPromoCode: page.allowPromoCode ?? false,
    webChatEnabled: page.webChatEnabled,
    catalogEnabled: page.catalogEnabled ?? false,
    checkoutCtaLabel: page.checkoutCtaLabel ?? 'Đặt hàng ngay',
    catalogItems: (page.catalogItems ?? []).map((item) => ({
      id: item.id,
      sourceKind: item.sourceKind,
      sourceId: item.sourceId,
      displayTitle: item.displayTitle,
      description: item.description ?? '',
      unit: item.unit ?? '',
      unitPrice: item.unitPrice,
      currency: item.currency,
      vatRate: item.vatRate,
      maxQty: item.maxQty,
      media: item.mediaFileId ? [{ fileId: item.mediaFileId, altText: '', mime: 'image/jpeg', sizeBytes: 0 }] : [],
      active: item.active,
    })),
    showTestimonials: page.showTestimonials ?? false,
    testimonialIds: page.testimonialIds ? [...page.testimonialIds] : [],
  };
}

function emptyDraft(orgName: string): FormDraft {
  const defaultTitle = orgName ? `${orgName}` : 'Trang đích mới';
  return {
    slug: slugFromTitle(defaultTitle),
    title: defaultTitle,
    headline: '',
    subheadline: '',
    hero: [],
    accent: 'brand',
    benefits: [''],
    offerTitle: '',
    offerHighlight: '',
    offerNote: '',
    faqs: [],
    ctaLabel: 'Đăng ký tư vấn ngay',
    thankYouMessage: '',
    formFields: { ...LANDING_PAGE_DEFAULT_FORM_FIELDS },
    crmPipelineId: '',
    crmStageId: '',
    sourceTag: '',
    emailSequenceId: '',
    emailConsentLabel: LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI,
    allowPromoCode: false,
    webChatEnabled: true,
    catalogEnabled: false,
    checkoutCtaLabel: 'Đặt hàng ngay',
    catalogItems: [],
    showTestimonials: false,
    testimonialIds: [],
  };
}

function LivePreview({ draft }: { draft: FormDraft }) {
  const t = useTranslations('social.landingPages');
  const f = useFormat();
  const visibleBenefits = draft.benefits.map((b) => b.trim()).filter(Boolean);
  const visibleFaqs = draft.faqs.filter((item) => item.question.trim() && item.answer.trim());
  const visibleCatalog = draft.catalogEnabled ? draft.catalogItems.filter((item) => item.active && item.displayTitle.trim()) : [];
  const visibleFields = (['name', 'phone', 'email', 'company', 'note'] as const).filter(
    (k) => draft.formFields[k] !== 'hidden',
  );
  return (
    <Card className="block space-y-3 p-4" aria-label={t('previewLabel')} data-testid="landing-page-preview">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{t('previewLabel')}</span>
        <Badge variant="outline">/p/{draft.slug || '...'}</Badge>
      </div>
      <div className="space-y-3 rounded-xl border border-border bg-background p-4">
        {draft.title.trim() && (
          <Badge variant="secondary">{draft.title.trim()}</Badge>
        )}
        <h3 className="text-lg font-semibold leading-snug text-foreground">
          {draft.headline.trim() || t('headlinePlaceholder')}
        </h3>
        {draft.subheadline.trim() && (
          <p className="text-sm whitespace-pre-line text-muted-foreground">{draft.subheadline.trim()}</p>
        )}
        {draft.hero[0] && (
          <Thumb fileId={draft.hero[0].fileId} alt="" className="h-36 w-full rounded-lg object-cover" />
        )}
        {visibleBenefits.length > 0 && (
          <ul className="list-disc space-y-1 pl-5 text-sm text-foreground">
            {visibleBenefits.map((b, i) => (
              <li key={i}>{b}</li>
            ))}
          </ul>
        )}
        {(draft.offerTitle.trim() || draft.offerHighlight.trim() || draft.offerNote.trim()) && (
          <div className="space-y-1 rounded-lg border border-border bg-muted/40 p-3">
            {draft.offerTitle.trim() && <p className="text-xs font-semibold text-foreground">{draft.offerTitle.trim()}</p>}
            {draft.offerHighlight.trim() && <p className="text-base font-bold text-primary">{draft.offerHighlight.trim()}</p>}
            {draft.offerNote.trim() && <p className="text-xs text-muted-foreground">{draft.offerNote.trim()}</p>}
          </div>
        )}
        {visibleCatalog.length > 0 && (
          <div className="space-y-2 border-t border-border pt-2" data-testid="landing-page-preview-catalog">
            <p className="text-xs font-semibold text-foreground">{t('catalogPreviewHeading')}</p>
            <ul className="space-y-1.5">
              {visibleCatalog.map((item, i) => (
                <li key={i} className="flex items-center gap-2 rounded-lg border border-border p-2 text-xs">
                  {item.media[0] && (
                    <Thumb fileId={item.media[0].fileId} alt="" className="size-10 shrink-0 rounded object-cover" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{item.displayTitle.trim()}</p>
                    <p className="text-muted-foreground tabular-nums">
                      {/^\d+(?:\.\d+)?$/.test(item.unitPrice.trim())
                        ? f.money(item.unitPrice.trim(), item.currency || 'VND')
                        : item.unitPrice}
                      {item.unit.trim() ? ` / ${item.unit.trim()}` : ''}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
            <div className="rounded-lg bg-primary px-3 py-2 text-center text-sm font-medium text-primary-foreground">
              {draft.checkoutCtaLabel.trim() || t('checkoutCtaPlaceholder')}
            </div>
          </div>
        )}
        {visibleFaqs.length > 0 && (
          <div className="space-y-1.5 border-t border-border pt-2">
            <p className="text-xs font-semibold text-foreground">{t('faqHeading')}</p>
            {visibleFaqs.map((faq, i) => (
              <div key={i} className="rounded-md border border-border px-2.5 py-2 text-xs">
                <p className="font-medium text-foreground">{faq.question.trim()}</p>
                <p className="mt-0.5 text-muted-foreground">{faq.answer.trim()}</p>
              </div>
            ))}
          </div>
        )}
        {draft.showTestimonials && (
          <div className="space-y-1 border-t border-border pt-2">
            <p className="text-xs font-semibold text-foreground">{t('testimonialsPreviewTitle')}</p>
            <p className="text-xs text-muted-foreground">
              {draft.testimonialIds.length > 0
                ? t('testimonialsPreviewPinned', { count: String(draft.testimonialIds.length) })
                : t('testimonialsPreviewAuto')}
            </p>
          </div>
        )}
        <div className="space-y-2 border-t border-border pt-3">
          {visibleFields.map((key) => (
            <div key={key} className="rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
              {t(`field.${key}`)}
              {draft.formFields[key] === 'required' ? ' *' : ''}
            </div>
          ))}
          {draft.allowPromoCode && (
            <div className="rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground">
              {t('promoFieldPreview')}
            </div>
          )}
          {draft.emailSequenceId && (
            <p className="text-xs text-muted-foreground">
              [ ] {draft.emailConsentLabel.trim() || LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI}
            </p>
          )}
          <div className="rounded-lg bg-primary px-3 py-2 text-center text-sm font-medium text-primary-foreground">
            {draft.ctaLabel.trim() || t('ctaPlaceholder')}
          </div>
        </div>
      </div>
    </Card>
  );
}

function LandingPageEditor({
  orgSlug,
  orgName,
  orgMatchesSlug,
  page,
  aiStopped,
  aiBudgetSpent,
  canManage,
  onCreated,
  onDeleted,
}: {
  orgSlug: string;
  orgName: string;
  orgMatchesSlug: boolean;
  page: LandingPageDetail | null;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  canManage: boolean;
  onCreated: (id: string) => void;
  onDeleted: () => void;
}) {
  const t = useTranslations('social.landingPages');
  const f = useFormat();
  const coworker = COWORKER_ROSTER.marketing;
  const [tab, setTab] = useState<EditorTab>('content');
  const [draft, setDraft] = useState<FormDraft>(() => (page ? draftFromDetail(page) : emptyDraft(orgName)));
  const [slugTouched, setSlugTouched] = useState<boolean>(Boolean(page));
  const [taintedByAi, setTaintedByAi] = useState<boolean>(Boolean(page?.tainted));
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const createdDraftIdRef = useRef<string | null>(null);

  // Uy draft brief state
  const [aiBrief, setAiBrief] = useState('');
  const [aiOffer, setAiOffer] = useState('');
  const [aiAudience, setAiAudience] = useState('');
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [testimonialSuggestNote, setTestimonialSuggestNote] = useState<string | null>(null);

  // Uy catalog copy draft state
  const [catalogAiMessage, setCatalogAiMessage] = useState<string | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [selectedStockId, setSelectedStockId] = useState('');

  // UTM builder state
  const [utmSource, setUtmSource] = useState('');
  const [utmMedium, setUtmMedium] = useState('');
  const [utmCampaign, setUtmCampaign] = useState('');
  const [utmContent, setUtmContent] = useState('');
  const [utmTerm, setUtmTerm] = useState('');

  // CRM pipelines, stages, and active Email V2 sequences (optional; fail silently if module not enabled)
  const pipelinesQuery = useQuery({
    ...orpc.crm.pipeline.list.queryOptions({ input: {} }),
    retry: false,
  });
  const selectedPipelineId = draft.crmPipelineId || null;
  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: { pipelineId: selectedPipelineId } }),
    retry: false,
  });
  const sequencesQuery = useQuery({
    ...orpc.email.sequences.queryOptions({ input: { status: 'active' } }),
    retry: false,
  });
  const catalogSourcesQuery = useQuery({
    ...orpc.social.landingPages.catalogSources.queryOptions({ input: {} }),
    enabled: canManage && orgMatchesSlug,
    retry: false,
  });
  const submissionsQuery = useQuery({
    ...orpc.social.landingPages.submissions.queryOptions({ input: { pageId: page?.id ?? '', limit: 25 } }),
    enabled: Boolean(page?.id),
  });
  const approvedTestimonialsQuery = useQuery({
    ...orpc.crm.feedback.testimonialsList.queryOptions({
      input: {
        limit: 30,
        ...(draft.testimonialIds.length > 0 ? { includeIds: draft.testimonialIds } : {}),
      },
    }),
    retry: false,
  });
  const approvedTestimonials = approvedTestimonialsQuery.data?.items ?? [];
  const unavailablePinnedIds = useMemo(() => {
    if (!approvedTestimonialsQuery.isSuccess) return [];
    const loadedIds = new Set(approvedTestimonials.map((item) => item.id));
    return draft.testimonialIds.filter((id) => !loadedIds.has(id));
  }, [approvedTestimonialsQuery.isSuccess, approvedTestimonials, draft.testimonialIds]);

  const openStages = useMemo(
    () => (stagesQuery.data ?? []).filter((s) => s.kind === 'open'),
    [stagesQuery.data],
  );
  const activeSequences = sequencesQuery.data?.sequences ?? [];

  const invalidateAll = () => void queryClient.invalidateQueries({ queryKey: orpc.social.landingPages.key() });

  const buildPayload = () => ({
    slug: draft.slug.trim().toLowerCase(),
    title: draft.title.trim(),
    headline: draft.headline.trim(),
    subheadline: draft.subheadline.trim() || null,
    heroFileId: draft.hero[0]?.fileId ?? null,
    accent: draft.accent,
    benefits: draft.benefits.map((b) => b.trim()).filter(Boolean),
    offerTitle: draft.offerTitle.trim() || null,
    offerHighlight: draft.offerHighlight.trim() || null,
    offerNote: draft.offerNote.trim() || null,
    faqs: draft.faqs
      .map((item) => ({ question: item.question.trim(), answer: item.answer.trim() }))
      .filter((item) => item.question.length > 0 && item.answer.length > 0),
    ctaLabel: draft.ctaLabel.trim(),
    thankYouMessage: draft.thankYouMessage.trim() || null,
    formFields: draft.formFields,
    pipelineId: draft.crmPipelineId || null,
    stageId: draft.crmStageId || null,
    sourceTag: draft.sourceTag.trim() || null,
    emailSequenceId: draft.emailSequenceId || null,
    emailConsentLabel: draft.emailSequenceId ? draft.emailConsentLabel.trim() || null : null,
    allowPromoCode: draft.allowPromoCode,
    webChatEnabled: draft.webChatEnabled,
    catalogEnabled: draft.catalogEnabled,
    checkoutCtaLabel: draft.checkoutCtaLabel.trim() || null,
    showTestimonials: draft.showTestimonials,
    testimonialIds: draft.showTestimonials ? draft.testimonialIds : [],
    tainted: taintedByAi,
  });

  const buildCatalogItemsPayload = () =>
    draft.catalogItems
      .map((item) => ({
        ...(item.id ? { id: item.id } : {}),
        sourceKind: item.sourceKind,
        sourceId: item.sourceKind === 'custom' ? null : item.sourceId,
        displayTitle: item.displayTitle.trim(),
        description: item.description.trim() || null,
        unit: item.unit.trim() || null,
        unitPrice: item.unitPrice.trim(),
        currency: item.currency.trim().toUpperCase() || 'VND',
        vatRate: item.vatRate,
        maxQty: Math.min(LANDING_PAGE_CATALOG_MAX_QTY_MAX, Math.max(1, Math.trunc(item.maxQty || 10))),
        mediaFileId: item.media[0]?.fileId ?? null,
        active: item.active,
      }))
      .filter((item) => item.displayTitle.length > 0);

  const catalogValid = draft.catalogItems.every((item) => {
    const price = item.unitPrice.trim();
    return (
      item.displayTitle.trim().length > 0 &&
      /^\d{1,16}(?:\.\d{1,4})?$/.test(price) &&
      /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/.test(price)
    );
  });

  const catalogDirty = useMemo(() => {
    const saved = page?.catalogItems ?? [];
    const current = buildCatalogItemsPayload();
    if (saved.length !== current.length) return true;
    return current.some((item, idx) => {
      const s = saved[idx];
      if (!s) return true;
      return (
        s.sourceKind !== item.sourceKind ||
        (s.sourceId ?? null) !== item.sourceId ||
        s.displayTitle !== item.displayTitle ||
        (s.description ?? null) !== item.description ||
        (s.unit ?? null) !== item.unit ||
        s.unitPrice !== item.unitPrice ||
        s.currency !== item.currency ||
        s.vatRate !== item.vatRate ||
        s.maxQty !== item.maxQty ||
        (s.mediaFileId ?? null) !== item.mediaFileId ||
        s.active !== item.active
      );
    });
  }, [page?.catalogItems, draft.catalogItems]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = buildPayload();
      let targetId = page?.id ?? createdDraftIdRef.current;
      let res;
      if (targetId) {
        res = await client.social.landingPages.update({ id: targetId, ...payload });
      } else {
        res = await client.social.landingPages.create(payload);
        targetId = res.page.id;
        createdDraftIdRef.current = targetId;
      }
      if (targetId && catalogDirty) {
        await client.social.landingPages.catalogSave({
          pageId: targetId,
          items: buildCatalogItemsPayload(),
        });
      }
      return res;
    },
    onSuccess: (res) => {
      createdDraftIdRef.current = null;
      invalidateAll();
      if (!page) onCreated(res.page.id);
    },
  });

  const publishMutation = useMutation({
    mutationFn: async () => {
      const payload = { ...buildPayload(), tainted: false };
      let targetId = page?.id ?? createdDraftIdRef.current;
      if (targetId) {
        await client.social.landingPages.update({ id: targetId, ...payload });
      } else {
        const created = await client.social.landingPages.create(payload);
        targetId = created.page.id;
        createdDraftIdRef.current = targetId;
        invalidateAll();
      }
      if (targetId && catalogDirty) {
        await client.social.landingPages.catalogSave({
          pageId: targetId,
          items: buildCatalogItemsPayload(),
        });
      }
      return client.social.landingPages.publish({ id: targetId, publish: true });
    },
    onSuccess: (res) => {
      createdDraftIdRef.current = null;
      setTaintedByAi(false);
      invalidateAll();
      if (!page) onCreated(res.page.id);
    },
  });

  const catalogSaveMutation = useMutation({
    mutationFn: async () => {
      const targetId = page?.id ?? createdDraftIdRef.current;
      if (!targetId) {
        const created = await client.social.landingPages.create(buildPayload());
        createdDraftIdRef.current = created.page.id;
        await client.social.landingPages.catalogSave({
          pageId: created.page.id,
          items: buildCatalogItemsPayload(),
        });
        return { pageId: created.page.id, created: true };
      }
      await client.social.landingPages.update({ id: targetId, ...buildPayload() });
      await client.social.landingPages.catalogSave({
        pageId: targetId,
        items: buildCatalogItemsPayload(),
      });
      return { pageId: targetId, created: false };
    },
    onSuccess: (res) => {
      createdDraftIdRef.current = null;
      invalidateAll();
      if (res.created && !page) onCreated(res.pageId);
    },
  });

  const catalogCopyDraftMutation = useMutation({
    mutationFn: async () => {
      const targetId = page?.id ?? createdDraftIdRef.current;
      if (!targetId) throw new Error('Save page first');
      return client.social.landingPages.catalogCopyDraft({
        pageId: targetId,
        language: 'vi',
      });
    },
    onSuccess: (res) => {
      if (res.state === 'ok' && res.draft) {
        setDraft((prev) => ({
          ...prev,
          offerTitle: res.draft!.offerTitle,
          offerHighlight: res.draft!.offerHighlight,
          offerNote: res.draft!.offerNote,
          checkoutCtaLabel: res.draft!.checkoutCtaLabel,
          faqs: res.draft!.faqs.map((item) => ({ ...item })),
        }));
        setTaintedByAi(true);
        setCatalogAiMessage(t('catalogAiApplied', { coworker }));
      } else {
        setCatalogAiMessage(t(`aiState.${res.state}`, { coworker }));
      }
    },
  });

  const archiveMutation = useMutation({
    mutationFn: () => client.social.landingPages.archive({ id: page!.id }),
    onSuccess: invalidateAll,
  });

  const deleteMutation = useMutation({
    mutationFn: () => client.social.landingPages.remove({ id: page!.id }),
    onSuccess: () => {
      setConfirmDeleteOpen(false);
      invalidateAll();
      onDeleted();
    },
  });

  const aiDraftMutation = useMutation({
    mutationFn: () =>
      client.social.landingPages.draft({
        brief: aiBrief.trim(),
        ...(aiOffer.trim() ? { offer: aiOffer.trim() } : {}),
        ...(aiAudience.trim() ? { audience: aiAudience.trim() } : {}),
        language: 'vi',
      }),
    onSuccess: (res) => {
      if (res.state === 'ok' && res.draft) {
        setDraft((prev) => ({
          ...prev,
          headline: res.draft!.headline,
          subheadline: res.draft!.subheadline,
          benefits: [...res.draft!.benefits],
          offerTitle: res.draft!.offerTitle,
          offerHighlight: res.draft!.offerHighlight,
          offerNote: res.draft!.offerNote,
          faqs: res.draft!.faqs.map((item) => ({ ...item })),
          ctaLabel: res.draft!.ctaLabel,
        }));
        setTaintedByAi(true);
        setAiMessage(t('aiAppliedNotice', { coworker }));
      } else {
        setAiMessage(t(`aiState.${res.state}`, { coworker }));
      }
    },
  });

  const suggestTestimonialsMutation = useMutation({
    mutationFn: () =>
      client.social.landingPages.suggestTestimonials({
        ...(page?.id ? { pageId: page.id } : {}),
        ...(draft.headline.trim() ? { headline: draft.headline.trim() } : {}),
        ...(draft.offerTitle.trim() ? { offerTitle: draft.offerTitle.trim() } : {}),
        maxCount: 3,
      }),
    onSuccess: (res) => {
      if (res.recommendedIds.length > 0) {
        setDraft((prev) => ({
          ...prev,
          showTestimonials: true,
          testimonialIds: res.recommendedIds,
        }));
      }
      setTestimonialSuggestNote(
        res.reason ?? t('testimonialsSuggestApplied', { count: String(res.recommendedIds.length), coworker }),
      );
    },
  });

  const busy =
    saveMutation.isPending ||
    publishMutation.isPending ||
    archiveMutation.isPending ||
    deleteMutation.isPending ||
    catalogSaveMutation.isPending;
  const disabled = !canManage || busy;
  const slugValid = LANDING_PAGE_SLUG.test(draft.slug.trim().toLowerCase());
  const canSave = !disabled && slugValid && catalogValid && draft.title.trim().length > 0 && draft.headline.trim().length > 0 && draft.ctaLabel.trim().length > 0;
  const activeError =
    saveMutation.error ??
    publishMutation.error ??
    archiveMutation.error ??
    deleteMutation.error ??
    aiDraftMutation.error ??
    catalogSaveMutation.error ??
    catalogCopyDraftMutation.error ??
    suggestTestimonialsMutation.error;
  const publicUrl = landingPageUrl(draft.slug.trim().toLowerCase());
  const utmUrl = buildUtmUrl(publicUrl, { utmSource, utmMedium, utmCampaign, utmContent, utmTerm });

  const setFieldMode = (key: keyof LandingPageFormFields, mode: LandingPageFieldMode) => {
    setDraft((prev) => ({
      ...prev,
      formFields: { ...prev.formFields, [key]: mode },
    }));
  };

  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_22rem]">
      <Card className="block space-y-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {page ? page.title : t('newPageTitle')}
            </h2>
            {page && (
              <Badge variant={STATUS_TONE[page.status]}>{t(`status.${page.status}`)}</Badge>
            )}
          </div>
          {page && page.status === 'published' && (
            <a
              href={publicUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-9 items-center text-sm font-medium text-primary hover:underline max-md:min-h-11"
            >
              {t('openPublic')}
            </a>
          )}
        </div>

        {taintedByAi && (
          <Alert data-testid="landing-page-ai-tainted-banner">
            <AlertTitle>{t('aiTaintedTitle', { coworker })}</AlertTitle>
            <AlertDescription>{t('aiTaintedBody', { coworker })}</AlertDescription>
          </Alert>
        )}

        <Tabs value={tab} onValueChange={(v) => setTab(v as EditorTab)} className="gap-4">
          <TabsList variant="line" className="w-full justify-start border-b border-border">
            <TabsTrigger value="content" className="flex-none px-3 max-md:min-h-11">
              {t('tabContent')}
            </TabsTrigger>
            <TabsTrigger value="catalog" className="flex-none px-3 max-md:min-h-11" data-testid="landing-page-tab-catalog">
              {t('tabCatalog')}
              {draft.catalogItems.length > 0 ? ` (${draft.catalogItems.length})` : ''}
            </TabsTrigger>
            <TabsTrigger value="form" className="flex-none px-3 max-md:min-h-11">
              {t('tabForm')}
            </TabsTrigger>
            <TabsTrigger value="share" className="flex-none px-3 max-md:min-h-11">
              {t('tabShare')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="content" keepMounted className="space-y-4">
            {canManage && (
              <div className="space-y-2.5 rounded-xl border border-border bg-muted/30 p-3.5" data-testid="uy-draft-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-foreground">{t('aiCardTitle', { coworker })}</p>
                    <p className="text-xs text-muted-foreground">{t('aiCardHint', { coworker })}</p>
                  </div>
                  {(aiStopped || aiBudgetSpent) && (
                    <Badge variant="outline">
                      {aiStopped ? t('aiBadgePaused') : t('aiBadgeBudget')}
                    </Badge>
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="lp-ai-brief">{t('aiBriefLabel')}</Label>
                  <Textarea
                    id="lp-ai-brief"
                    rows={2}
                    maxLength={1000}
                    disabled={disabled || aiDraftMutation.isPending}
                    placeholder={t('aiBriefPlaceholder')}
                    value={aiBrief}
                    onChange={(e) => setAiBrief(e.target.value)}
                  />
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="lp-ai-offer">{t('aiOfferLabel')}</Label>
                    <Input
                      id="lp-ai-offer"
                      maxLength={400}
                      disabled={disabled || aiDraftMutation.isPending}
                      placeholder={t('aiOfferPlaceholder')}
                      value={aiOffer}
                      onChange={(e) => setAiOffer(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="lp-ai-audience">{t('aiAudienceLabel')}</Label>
                    <Input
                      id="lp-ai-audience"
                      maxLength={300}
                      disabled={disabled || aiDraftMutation.isPending}
                      placeholder={t('aiAudiencePlaceholder')}
                      value={aiAudience}
                      onChange={(e) => setAiAudience(e.target.value)}
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    loading={aiDraftMutation.isPending}
                    disabled={disabled || aiDraftMutation.isPending || aiBrief.trim().length < 5}
                    onClick={() => {
                      setAiMessage(null);
                      aiDraftMutation.mutate();
                    }}
                  >
                    {t('aiDraftButton', { coworker })}
                  </Button>
                  {aiMessage && (
                    <span className="text-xs text-muted-foreground" role="status">
                      {aiMessage}
                    </span>
                  )}
                </div>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="lp-title">{t('titleLabel')}</Label>
                <Input
                  id="lp-title"
                  maxLength={120}
                  disabled={disabled}
                  placeholder={t('titlePlaceholder')}
                  value={draft.title}
                  onChange={(e) => {
                    const nextTitle = e.target.value;
                    setDraft((prev) => ({
                      ...prev,
                      title: nextTitle,
                      slug: slugTouched ? prev.slug : slugFromTitle(nextTitle),
                    }));
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="lp-slug">{t('slugLabel')}</Label>
                <div className="flex items-center gap-1 text-sm text-muted-foreground">
                  <span className="shrink-0">/p/</span>
                  <Input
                    id="lp-slug"
                    maxLength={60}
                    disabled={disabled}
                    value={draft.slug}
                    onChange={(e) => {
                      setSlugTouched(true);
                      setDraft((prev) => ({ ...prev, slug: e.target.value.toLowerCase() }));
                    }}
                  />
                </div>
                {!slugValid && draft.slug.length > 0 && (
                  <p className="text-xs text-destructive">{t('slugInvalid')}</p>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="lp-headline">{t('headlineLabel')}</Label>
              <Input
                id="lp-headline"
                maxLength={160}
                disabled={disabled}
                placeholder={t('headlinePlaceholder')}
                value={draft.headline}
                onChange={(e) => setDraft((prev) => ({ ...prev, headline: e.target.value }))}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="lp-subheadline">{t('subheadlineLabel')}</Label>
              <Textarea
                id="lp-subheadline"
                rows={2}
                maxLength={400}
                disabled={disabled}
                placeholder={t('subheadlinePlaceholder')}
                value={draft.subheadline}
                onChange={(e) => setDraft((prev) => ({ ...prev, subheadline: e.target.value }))}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="lp-accent">{t('accentLabel')}</Label>
                <NativeSelect
                  id="lp-accent"
                  className="w-full"
                  disabled={disabled}
                  value={draft.accent}
                  onChange={(e) => setDraft((prev) => ({ ...prev, accent: e.target.value as LandingPageAccent }))}
                >
                  {LANDING_PAGE_ACCENTS.map((acc) => (
                    <NativeSelectOption key={acc} value={acc}>
                      {t(`accent.${acc}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="lp-cta">{t('ctaLabel')}</Label>
                <Input
                  id="lp-cta"
                  maxLength={60}
                  disabled={disabled}
                  placeholder={t('ctaPlaceholder')}
                  value={draft.ctaLabel}
                  onChange={(e) => setDraft((prev) => ({ ...prev, ctaLabel: e.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-sm font-medium text-foreground">{t('heroLabel')}</p>
              <MediaField
                media={draft.hero}
                disabled={disabled}
                onChange={(media) =>
                  setDraft((prev) => ({ ...prev, hero: media.filter((m) => m.mime.startsWith('image/')).slice(-1) }))
                }
              />
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">{t('benefitsLabel')}</p>
              {draft.benefits.map((b, i) => (
                <div key={i} className="flex gap-1.5">
                  <Input
                    aria-label={t('benefitItem', { n: String(i + 1) })}
                    maxLength={200}
                    disabled={disabled}
                    placeholder={t('benefitPlaceholder')}
                    value={b}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        benefits: prev.benefits.map((item, j) => (j === i ? e.target.value : item)),
                      }))
                    }
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11"
                    disabled={disabled}
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        benefits: prev.benefits.filter((_, j) => j !== i),
                      }))
                    }
                  >
                    {t('remove')}
                  </Button>
                </div>
              ))}
              {draft.benefits.length < LANDING_PAGE_BENEFITS_MAX && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={disabled}
                  onClick={() => setDraft((prev) => ({ ...prev, benefits: [...prev.benefits, ''] }))}
                >
                  {t('addBenefit')}
                </Button>
              )}
            </div>

            <div className="space-y-2 rounded-lg border border-border p-3">
              <p className="text-sm font-medium text-foreground">{t('offerSectionLabel')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="lp-offer-title">{t('offerTitleLabel')}</Label>
                  <Input
                    id="lp-offer-title"
                    maxLength={120}
                    disabled={disabled}
                    value={draft.offerTitle}
                    onChange={(e) => setDraft((prev) => ({ ...prev, offerTitle: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="lp-offer-highlight">{t('offerHighlightLabel')}</Label>
                  <Input
                    id="lp-offer-highlight"
                    maxLength={120}
                    disabled={disabled}
                    value={draft.offerHighlight}
                    onChange={(e) => setDraft((prev) => ({ ...prev, offerHighlight: e.target.value }))}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="lp-offer-note">{t('offerNoteLabel')}</Label>
                <Input
                  id="lp-offer-note"
                  maxLength={300}
                  disabled={disabled}
                  value={draft.offerNote}
                  onChange={(e) => setDraft((prev) => ({ ...prev, offerNote: e.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">{t('faqHeading')}</p>
              {draft.faqs.map((item, i) => (
                <div key={i} className="space-y-1.5 rounded-lg border border-border p-2.5">
                  <div className="flex gap-1.5">
                    <Input
                      aria-label={t('faqQuestion', { n: String(i + 1) })}
                      maxLength={180}
                      disabled={disabled}
                      placeholder={t('faqQuestionPlaceholder')}
                      value={item.question}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          faqs: prev.faqs.map((fItem, j) => (j === i ? { ...fItem, question: e.target.value } : fItem)),
                        }))
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      disabled={disabled}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          faqs: prev.faqs.filter((_, j) => j !== i),
                        }))
                      }
                    >
                      {t('remove')}
                    </Button>
                  </div>
                  <Textarea
                    aria-label={t('faqAnswer', { n: String(i + 1) })}
                    rows={2}
                    maxLength={500}
                    disabled={disabled}
                    placeholder={t('faqAnswerPlaceholder')}
                    value={item.answer}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        faqs: prev.faqs.map((fItem, j) => (j === i ? { ...fItem, answer: e.target.value } : fItem)),
                      }))
                    }
                  />
                </div>
              ))}
              {draft.faqs.length < LANDING_PAGE_FAQS_MAX && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={disabled}
                  onClick={() =>
                    setDraft((prev) => ({ ...prev, faqs: [...prev.faqs, { question: '', answer: '' }] }))
                  }
                >
                  {t('addFaq')}
                </Button>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="lp-thank-you">{t('thankYouLabel')}</Label>
              <Textarea
                id="lp-thank-you"
                rows={2}
                maxLength={400}
                disabled={disabled}
                placeholder={t('thankYouPlaceholder')}
                value={draft.thankYouMessage}
                onChange={(e) => setDraft((prev) => ({ ...prev, thankYouMessage: e.target.value }))}
              />
            </div>
          </TabsContent>

          <TabsContent value="catalog" keepMounted className="space-y-4" data-testid="landing-page-catalog-panel">
            <div className="space-y-2 rounded-lg border border-border p-3">
              <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-foreground">
                <Checkbox
                  checked={draft.catalogEnabled}
                  disabled={disabled}
                  onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, catalogEnabled: checked === true }))}
                  data-testid="landing-page-catalog-enabled"
                />
                <span>{t('catalogEnabled')}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t('catalogEnabledHint')}</p>
              <div className="space-y-1.5 pt-1">
                <Label htmlFor="lp-checkout-cta">{t('checkoutCtaLabel')}</Label>
                <Input
                  id="lp-checkout-cta"
                  maxLength={60}
                  disabled={disabled}
                  placeholder={t('checkoutCtaPlaceholder')}
                  value={draft.checkoutCtaLabel}
                  onChange={(e) => setDraft((prev) => ({ ...prev, checkoutCtaLabel: e.target.value }))}
                />
              </div>
            </div>

            {canManage && draft.catalogItems.length < LANDING_PAGE_CATALOG_ITEMS_MAX && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                <p className="text-xs font-semibold text-foreground">
                  {t('catalogAddTitle', { count: String(draft.catalogItems.length), limit: String(LANDING_PAGE_CATALOG_ITEMS_MAX) })}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {(catalogSourcesQuery.data?.presets.length ?? 0) > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <NativeSelect
                        size="sm"
                        className="max-md:min-h-11"
                        aria-label={t('catalogPickPreset')}
                        disabled={disabled}
                        value={selectedPresetId}
                        onChange={(e) => setSelectedPresetId(e.target.value)}
                      >
                        <NativeSelectOption value="">{t('catalogPickPreset')}</NativeSelectOption>
                        {(catalogSourcesQuery.data?.presets ?? []).map((p) => (
                          <NativeSelectOption key={p.sourceId} value={p.sourceId}>
                            {p.unitPrice ? `${p.displayTitle} (${f.money(p.unitPrice, p.currency)})` : p.displayTitle}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={disabled || !selectedPresetId}
                        onClick={() => {
                          const p = (catalogSourcesQuery.data?.presets ?? []).find((x) => x.sourceId === selectedPresetId);
                          if (!p) return;
                          setDraft((prev) => ({
                            ...prev,
                            catalogEnabled: true,
                            catalogItems: [
                              ...prev.catalogItems,
                              {
                                sourceKind: 'quote_preset' as const,
                                sourceId: p.sourceId,
                                displayTitle: p.displayTitle,
                                description: p.description ?? '',
                                unit: p.unit ?? '',
                                unitPrice: p.unitPrice ?? '',
                                currency: p.currency,
                                vatRate: p.vatRate,
                                maxQty: 10,
                                media: [],
                                active: true,
                              },
                            ].slice(0, LANDING_PAGE_CATALOG_ITEMS_MAX),
                          }));
                          setSelectedPresetId('');
                        }}
                      >
                        {t('catalogAddButton')}
                      </Button>
                    </div>
                  )}
                  {(catalogSourcesQuery.data?.stockItems.length ?? 0) > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <NativeSelect
                        size="sm"
                        className="max-md:min-h-11"
                        aria-label={t('catalogPickStock')}
                        disabled={disabled}
                        value={selectedStockId}
                        onChange={(e) => setSelectedStockId(e.target.value)}
                      >
                        <NativeSelectOption value="">{t('catalogPickStock')}</NativeSelectOption>
                        {(catalogSourcesQuery.data?.stockItems ?? []).map((s) => (
                          <NativeSelectOption key={s.sourceId} value={s.sourceId}>
                            {s.unitPrice ? `${s.displayTitle} (${f.money(s.unitPrice, s.currency)})` : s.displayTitle}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={disabled || !selectedStockId}
                        onClick={() => {
                          const s = (catalogSourcesQuery.data?.stockItems ?? []).find((x) => x.sourceId === selectedStockId);
                          if (!s) return;
                          setDraft((prev) => ({
                            ...prev,
                            catalogEnabled: true,
                            catalogItems: [
                              ...prev.catalogItems,
                              {
                                sourceKind: 'stock_item' as const,
                                sourceId: s.sourceId,
                                displayTitle: s.displayTitle,
                                description: s.description ?? '',
                                unit: s.unit ?? '',
                                unitPrice: s.unitPrice ?? '',
                                currency: s.currency,
                                vatRate: s.vatRate,
                                maxQty: 10,
                                media: [],
                                active: true,
                              },
                            ].slice(0, LANDING_PAGE_CATALOG_ITEMS_MAX),
                          }));
                          setSelectedStockId('');
                        }}
                      >
                        {t('catalogAddButton')}
                      </Button>
                    </div>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    disabled={disabled}
                    data-testid="landing-page-catalog-add-custom"
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        catalogEnabled: true,
                        catalogItems: [
                          ...prev.catalogItems,
                          {
                            sourceKind: 'custom' as const,
                            sourceId: null,
                            displayTitle: '',
                            description: '',
                            unit: '',
                            unitPrice: '',
                            currency: 'VND',
                            vatRate: '0%' as const,
                            maxQty: 10,
                            media: [],
                            active: true,
                          },
                        ].slice(0, LANDING_PAGE_CATALOG_ITEMS_MAX),
                      }))
                    }
                  >
                    {t('catalogAddCustom')}
                  </Button>
                </div>
              </div>
            )}

            {draft.catalogItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('catalogEmpty')}</p>
            ) : (
              <div className="space-y-3">
                {draft.catalogItems.map((item, idx) => (
                  <div key={idx} className="space-y-2.5 rounded-lg border border-border p-3" data-testid={`catalog-item-row-${idx}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline">{t(`catalogSource.${item.sourceKind}`)}</Badge>
                        <label className="flex min-h-11 items-center gap-1.5 text-xs text-foreground">
                          <Checkbox
                            checked={item.active}
                            disabled={disabled}
                            onCheckedChange={(checked) =>
                              setDraft((prev) => ({
                                ...prev,
                                catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, active: checked === true } : row)),
                              }))
                            }
                          />
                          <span>{t('catalogItemActive')}</span>
                        </label>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="max-md:min-h-11"
                          disabled={disabled || idx === 0}
                          aria-label={t('catalogMoveUp')}
                          onClick={() =>
                            setDraft((prev) => {
                              const next = [...prev.catalogItems];
                              const current = next[idx];
                              const above = next[idx - 1];
                              if (!current || !above) return prev;
                              next[idx - 1] = current;
                              next[idx] = above;
                              return { ...prev, catalogItems: next };
                            })
                          }
                        >
                          ↑
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="max-md:min-h-11"
                          disabled={disabled || idx === draft.catalogItems.length - 1}
                          aria-label={t('catalogMoveDown')}
                          onClick={() =>
                            setDraft((prev) => {
                              const next = [...prev.catalogItems];
                              const current = next[idx];
                              const below = next[idx + 1];
                              if (!current || !below) return prev;
                              next[idx + 1] = current;
                              next[idx] = below;
                              return { ...prev, catalogItems: next };
                            })
                          }
                        >
                          ↓
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="max-md:min-h-11"
                          disabled={disabled}
                          onClick={() =>
                            setDraft((prev) => ({
                              ...prev,
                              catalogItems: prev.catalogItems.filter((_, j) => j !== idx),
                            }))
                          }
                        >
                          {t('remove')}
                        </Button>
                      </div>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`cat-title-${idx}`}>{t('catalogItemTitle')}</Label>
                        <Input
                          id={`cat-title-${idx}`}
                          maxLength={160}
                          disabled={disabled}
                          value={item.displayTitle}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, displayTitle: e.target.value } : row)),
                            }))
                          }
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <Label htmlFor={`cat-price-${idx}`}>{t('catalogItemPrice')}</Label>
                          <Input
                            id={`cat-price-${idx}`}
                            inputMode="decimal"
                            disabled={disabled}
                            value={item.unitPrice}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, unitPrice: e.target.value } : row)),
                              }))
                            }
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`cat-vat-${idx}`}>{t('catalogItemVat')}</Label>
                          <NativeSelect
                            id={`cat-vat-${idx}`}
                            className="w-full"
                            disabled={disabled}
                            value={item.vatRate}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, vatRate: e.target.value as LandingPageCatalogVatRate } : row)),
                              }))
                            }
                          >
                            {LANDING_PAGE_CATALOG_VAT_RATES.map((rate) => (
                              <NativeSelectOption key={rate} value={rate}>
                                {rate}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      </div>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      <div className="space-y-1">
                        <Label htmlFor={`cat-unit-${idx}`}>{t('catalogItemUnit')}</Label>
                        <Input
                          id={`cat-unit-${idx}`}
                          maxLength={30}
                          disabled={disabled}
                          value={item.unit}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, unit: e.target.value } : row)),
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`cat-maxqty-${idx}`}>{t('catalogItemMaxQty')}</Label>
                        <Input
                          id={`cat-maxqty-${idx}`}
                          type="number"
                          min={1}
                          max={LANDING_PAGE_CATALOG_MAX_QTY_MAX}
                          disabled={disabled}
                          value={String(item.maxQty)}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              catalogItems: prev.catalogItems.map((row, j) =>
                                j === idx
                                  ? { ...row, maxQty: Math.min(LANDING_PAGE_CATALOG_MAX_QTY_MAX, Math.max(1, Number(e.target.value) || 1)) }
                                  : row,
                              ),
                            }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`cat-desc-${idx}`}>{t('catalogItemDesc')}</Label>
                        <Input
                          id={`cat-desc-${idx}`}
                          maxLength={300}
                          disabled={disabled}
                          value={item.description}
                          onChange={(e) =>
                            setDraft((prev) => ({
                              ...prev,
                              catalogItems: prev.catalogItems.map((row, j) => (j === idx ? { ...row, description: e.target.value } : row)),
                            }))
                          }
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">{t('catalogItemImage')}</p>
                      <MediaField
                        media={item.media}
                        disabled={disabled}
                        onChange={(media) =>
                          setDraft((prev) => ({
                            ...prev,
                            catalogItems: prev.catalogItems.map((row, j) =>
                              j === idx ? { ...row, media: media.filter((m) => m.mime.startsWith('image/')).slice(-1) } : row,
                            ),
                          }))
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {canManage && page && draft.catalogItems.some((item) => item.active && item.displayTitle.trim()) && (
              <div className="space-y-2 rounded-xl border border-border bg-muted/30 p-3.5" data-testid="uy-catalog-copy-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-foreground">{t('catalogAiTitle', { coworker })}</p>
                    <p className="text-xs text-muted-foreground">{t('catalogAiHint')}</p>
                  </div>
                  {(aiStopped || aiBudgetSpent) && (
                    <Badge variant="outline">
                      {aiStopped ? t('aiBadgePaused') : t('aiBadgeBudget')}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    loading={catalogCopyDraftMutation.isPending}
                    disabled={disabled || !page?.catalogItems.some((ci) => ci.active) || catalogCopyDraftMutation.isPending}
                    data-testid="uy-catalog-copy-btn"
                    onClick={() => {
                      setCatalogAiMessage(null);
                      catalogCopyDraftMutation.mutate();
                    }}
                  >
                    {t('catalogAiButton', { coworker })}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="max-md:min-h-11"
                    loading={catalogSaveMutation.isPending}
                    disabled={disabled || !catalogValid || !canSave}
                    data-testid="landing-page-catalog-save-btn"
                    onClick={() => catalogSaveMutation.mutate()}
                  >
                    {t('catalogSaveButton')}
                  </Button>
                  {catalogAiMessage && (
                    <span className="text-xs text-muted-foreground" role="status">
                      {catalogAiMessage}
                    </span>
                  )}
                </div>
                {(catalogSaveMutation.error || catalogCopyDraftMutation.error) && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      {errorMessage(catalogSaveMutation.error ?? catalogCopyDraftMutation.error)}
                    </AlertDescription>
                  </Alert>
                )}
              </div>
            )}
          </TabsContent>

          <TabsContent value="form" keepMounted className="space-y-4">
            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">{t('formFieldsTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('formFieldsHint')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {(['name', 'phone', 'email', 'company', 'note'] as const).map((fieldKey) => (
                  <div key={fieldKey} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
                    <Label htmlFor={`lp-field-${fieldKey}`}>{t(`field.${fieldKey}`)}</Label>
                    <NativeSelect
                      id={`lp-field-${fieldKey}`}
                      size="sm"
                      disabled={disabled}
                      value={draft.formFields[fieldKey]}
                      onChange={(e) => setFieldMode(fieldKey, e.target.value as LandingPageFieldMode)}
                    >
                      {LANDING_PAGE_FIELD_MODES.map((mode) => (
                        <NativeSelectOption
                          key={mode}
                          value={mode}
                          disabled={fieldKey === 'email' && mode === 'hidden' && Boolean(draft.emailSequenceId)}
                        >
                          {t(`fieldMode.${mode}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3 border-t border-border pt-3">
              <p className="text-sm font-medium text-foreground">{t('crmSectionTitle')}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="lp-pipeline">{t('pipelineLabel')}</Label>
                  <NativeSelect
                    id="lp-pipeline"
                    className="w-full"
                    disabled={disabled}
                    value={draft.crmPipelineId}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        crmPipelineId: e.target.value,
                        crmStageId: '',
                      }))
                    }
                  >
                    <NativeSelectOption value="">{t('pipelineDefault')}</NativeSelectOption>
                    {(pipelinesQuery.data ?? [])
                      .filter((p) => !p.archivedAt)
                      .map((p) => (
                        <NativeSelectOption key={p.id} value={p.id}>
                          {p.name}
                        </NativeSelectOption>
                      ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lp-stage">{t('stageLabel')}</Label>
                  <NativeSelect
                    id="lp-stage"
                    className="w-full"
                    disabled={disabled}
                    value={draft.crmStageId}
                    onChange={(e) => setDraft((prev) => ({ ...prev, crmStageId: e.target.value }))}
                  >
                    <NativeSelectOption value="">{t('stageDefault')}</NativeSelectOption>
                    {openStages.map((s) => (
                      <NativeSelectOption key={s.id} value={s.id}>
                        {s.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="lp-source-tag">{t('sourceTagLabel')}</Label>
                <Input
                  id="lp-source-tag"
                  maxLength={80}
                  disabled={disabled}
                  placeholder={t('sourceTagPlaceholder')}
                  value={draft.sourceTag}
                  onChange={(e) => setDraft((prev) => ({ ...prev, sourceTag: e.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-3 border-t border-border pt-3">
              <p className="text-sm font-medium text-foreground">{t('emailSectionTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('emailSectionHint')}</p>
              <div className="space-y-1.5">
                <Label htmlFor="lp-email-sequence">{t('emailSequenceLabel')}</Label>
                <NativeSelect
                  id="lp-email-sequence"
                  className="w-full"
                  disabled={disabled}
                  value={draft.emailSequenceId}
                  onChange={(e) => {
                    const nextSequenceId = e.target.value;
                    setDraft((prev) => ({
                      ...prev,
                      emailSequenceId: nextSequenceId,
                      formFields:
                        nextSequenceId && prev.formFields.email === 'hidden'
                          ? { ...prev.formFields, email: 'optional' }
                          : prev.formFields,
                    }));
                  }}
                >
                  <NativeSelectOption value="">{t('emailSequenceNone')}</NativeSelectOption>
                  {activeSequences.map((seq) => (
                    <NativeSelectOption key={seq.id} value={seq.id}>
                      {seq.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              {draft.emailSequenceId && (
                <div className="space-y-1.5">
                  <Label htmlFor="lp-email-consent-label">{t('emailConsentLabel')}</Label>
                  <Input
                    id="lp-email-consent-label"
                    maxLength={240}
                    disabled={disabled}
                    value={draft.emailConsentLabel}
                    onChange={(e) => setDraft((prev) => ({ ...prev, emailConsentLabel: e.target.value }))}
                  />
                </div>
              )}
            </div>

            <div className="space-y-1 border-t border-border pt-3">
              <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={draft.allowPromoCode}
                  disabled={disabled}
                  onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, allowPromoCode: checked === true }))}
                  data-testid="landing-page-allow-promo"
                />
                <span>{t('allowPromoCode')}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t('allowPromoCodeHint')}</p>
            </div>

            <div className="space-y-1 border-t border-border pt-3">
              <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={draft.webChatEnabled}
                  disabled={disabled}
                  onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, webChatEnabled: checked === true }))}
                />
                <span>{t('webChatEnabled')}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t('webChatHint')}</p>
            </div>

            <div className="space-y-2.5 border-t border-border pt-3" data-testid="landing-page-testimonials-section">
              <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={draft.showTestimonials}
                  disabled={disabled}
                  onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, showTestimonials: checked === true }))}
                  data-testid="landing-page-show-testimonials"
                />
                <span>{t('showTestimonials')}</span>
              </label>
              <p className="text-xs text-muted-foreground">{t('showTestimonialsHint')}</p>
              {draft.showTestimonials && (
                <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">{t('testimonialsPickerLabel')}</span>
                    {canManage && approvedTestimonials.length > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        loading={suggestTestimonialsMutation.isPending}
                        disabled={disabled || suggestTestimonialsMutation.isPending}
                        onClick={() => {
                          setTestimonialSuggestNote(null);
                          suggestTestimonialsMutation.mutate();
                        }}
                        data-testid="landing-page-suggest-testimonials-btn"
                      >
                        {t('testimonialsSuggestButton', { coworker })}
                      </Button>
                    )}
                  </div>
                  {testimonialSuggestNote && (
                    <p className="text-xs text-muted-foreground" role="status">
                      {testimonialSuggestNote}
                    </p>
                  )}
                  {unavailablePinnedIds.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
                      <span>{t('testimonialsPinnedUnavailable', { count: String(unavailablePinnedIds.length) })}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        disabled={disabled}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            testimonialIds: prev.testimonialIds.filter((id) => !unavailablePinnedIds.includes(id)),
                          }))
                        }
                      >
                        {t('testimonialsUnpinUnavailable')}
                      </Button>
                    </div>
                  )}
                  {approvedTestimonials.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('testimonialsPickerEmpty')}</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {approvedTestimonials.map((item) => {
                        const checked = draft.testimonialIds.includes(item.id);
                        return (
                          <li key={item.id}>
                            <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-border bg-background p-2 text-xs">
                              <Checkbox
                                className="mt-0.5"
                                checked={checked}
                                disabled={disabled || (!checked && draft.testimonialIds.length >= 6)}
                                onCheckedChange={(next) => {
                                  setDraft((prev) => ({
                                    ...prev,
                                    testimonialIds:
                                      next === true
                                        ? [...prev.testimonialIds, item.id].slice(0, 6)
                                        : prev.testimonialIds.filter((id) => id !== item.id),
                                  }));
                                }}
                              />
                              <span className="space-y-0.5">
                                <span className="block font-medium text-foreground">
                                  {'★'.repeat(item.rating)} · {item.displayName}
                                </span>
                                {item.comment && (
                                  <span className="line-clamp-2 block text-muted-foreground">{item.comment}</span>
                                )}
                              </span>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="share" keepMounted className="space-y-4">
            <CopyField
              value={publicUrl}
              label={t('publicUrlLabel')}
              copyLabel={t('copy')}
              copiedLabel={t('copied')}
              buttonClassName="max-md:min-h-11"
            />
            <div className="space-y-2.5 rounded-lg border border-border p-3">
              <p className="text-sm font-medium text-foreground">{t('utmBuilderTitle')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="lp-utm-source">utm_source</Label>
                  <Input id="lp-utm-source" placeholder="facebook" value={utmSource} onChange={(e) => setUtmSource(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="lp-utm-medium">utm_medium</Label>
                  <Input id="lp-utm-medium" placeholder="cpc" value={utmMedium} onChange={(e) => setUtmMedium(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="lp-utm-campaign">utm_campaign</Label>
                  <Input id="lp-utm-campaign" placeholder="khuyen-mai-tet" value={utmCampaign} onChange={(e) => setUtmCampaign(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="lp-utm-content">utm_content</Label>
                  <Input id="lp-utm-content" placeholder="banner-a" value={utmContent} onChange={(e) => setUtmContent(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="lp-utm-term">utm_term</Label>
                <Input id="lp-utm-term" placeholder="tu-khoa" value={utmTerm} onChange={(e) => setUtmTerm(e.target.value)} />
              </div>
              <CopyField
                value={utmUrl}
                label={t('utmUrlLabel')}
                copyLabel={t('copy')}
                copiedLabel={t('copied')}
                buttonClassName="max-md:min-h-11"
              />
            </div>

            {page && (
              <div className="space-y-2 border-t border-border pt-3" data-testid="landing-page-submissions">
                <p className="text-sm font-medium text-foreground">{t('submissionsTitle')}</p>
                {submissionsQuery.isLoading ? (
                  <Spinner />
                ) : (submissionsQuery.data?.items.length ?? 0) === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('submissionsEmpty')}</p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('colTime')}</TableHead>
                        <TableHead>{t('colStatus')}</TableHead>
                        <TableHead>{t('colSource')}</TableHead>
                        <TableHead>{t('colDeal')}</TableHead>
                        <TableHead>{t('colEmailOptIn')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {(submissionsQuery.data?.items ?? []).map((item) => (
                        <TableRow key={item.id}>
                          <TableCell className="text-xs text-muted-foreground tabular-nums">
                            {f.dateTime(item.createdAt)}
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1">
                              <Badge variant={item.status === 'processed' ? 'success' : item.status === 'failed' ? 'destructive' : 'secondary'}>
                                {t(`submissionStatus.${item.status}`)}
                              </Badge>
                              {item.submissionKind === 'order' && (
                                <Badge variant="brand">{t('submissionKindOrder')}</Badge>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-xs text-foreground">
                            {[item.utmSource, item.utmCampaign, item.referrerHost].filter(Boolean).join(' / ') || '-'}
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              {item.dealId ? (
                                <Link
                                  to="/$slug/deals/$dealId"
                                  params={{ slug: orgSlug, dealId: item.dealId }}
                                  className="font-medium text-primary hover:underline"
                                >
                                  {t('viewDeal')}
                                </Link>
                              ) : !item.salesOrderId ? (
                                <span className="text-muted-foreground">-</span>
                              ) : null}
                              {item.salesOrderId && (
                                <Link
                                  to="/$slug/orders"
                                  params={{ slug: orgSlug }}
                                  className="font-medium text-primary hover:underline"
                                >
                                  {t('viewOrder')}
                                </Link>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {item.emailMarketingConsent ? t('yes') : t('no')}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </div>
            )}
          </TabsContent>
        </Tabs>

        <div className="space-y-2 border-t border-border pt-3">
          {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}
          {canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              {page && page.status === 'published' && taintedByAi ? (
                <Button
                  className="max-md:min-h-11"
                  loading={publishMutation.isPending}
                  disabled={!canSave}
                  onClick={() => publishMutation.mutate()}
                >
                  {t('approveAndPublish')}
                </Button>
              ) : (
                <Button
                  className="max-md:min-h-11"
                  loading={saveMutation.isPending}
                  disabled={!canSave}
                  onClick={() => saveMutation.mutate()}
                >
                  {page ? t('save') : t('createDraft')}
                </Button>
              )}
              {(!page || page.status !== 'published') && (
                <Button
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={publishMutation.isPending}
                  disabled={!canSave}
                  onClick={() => publishMutation.mutate()}
                >
                  {t('publish')}
                </Button>
              )}
              {page && page.status !== 'archived' && (
                <Button
                  variant="outline"
                  className="max-md:min-h-11"
                  loading={archiveMutation.isPending}
                  disabled={disabled}
                  onClick={() => archiveMutation.mutate()}
                >
                  {t('archive')}
                </Button>
              )}
              {page && page.status !== 'published' && page.submissionCount === 0 && (
                <Button
                  variant="ghost"
                  className="text-destructive hover:text-destructive max-md:min-h-11"
                  loading={deleteMutation.isPending}
                  disabled={disabled}
                  onClick={() => setConfirmDeleteOpen(true)}
                >
                  {t('delete')}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('adminsOnly')}</p>
          )}
        </div>
        {page && page.status !== 'published' && page.submissionCount === 0 && (
          <Dialog open={confirmDeleteOpen} onOpenChange={setConfirmDeleteOpen}>
            <DialogContent variant="destructive" closeLabel={t('deleteCancelAction')}>
              <DialogHeader>
                <DialogTitle>{t('deleteConfirmTitle')}</DialogTitle>
                <DialogDescription>{t('deleteConfirmBody', { title: page.title })}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={deleteMutation.isPending}
                  onClick={() => setConfirmDeleteOpen(false)}
                >
                  {t('deleteCancelAction')}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  className="max-md:min-h-11"
                  loading={deleteMutation.isPending}
                  disabled={disabled}
                  onClick={() => deleteMutation.mutate()}
                >
                  {t('deleteConfirmAction')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        )}
      </Card>

      <div className="xl:sticky xl:top-4 xl:self-start">
        <LivePreview draft={draft} />
      </div>
    </div>
  );
}

export function SocialLandingPagesPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social.landingPages');
  const f = useFormat();
  const me = useQuery(orpc.me.get.queryOptions());
  const org = me.data?.orgs.find((o) => o.slug === slug);
  const orgMatchesSlug = Boolean(org && org.slug === slug);
  const canManage = org?.role === 'owner' || org?.role === 'admin';
  const listQuery = useQuery(orpc.social.landingPages.list.queryOptions({ input: {} }));
  const [selectedId, setSelectedId] = useState<string | 'new' | null>(null);

  const pages = listQuery.data?.pages ?? [];
  const effectiveSelectedId = selectedId ?? (pages[0]?.id ?? 'new');
  const detailQuery = useQuery({
    ...orpc.social.landingPages.get.queryOptions({
      input: { id: effectiveSelectedId !== 'new' ? effectiveSelectedId : '' },
    }),
    enabled: effectiveSelectedId !== 'new' && Boolean(effectiveSelectedId),
  });

  return (
    <div className="space-y-4">
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex items-center gap-2">
            {listQuery.data && (
              <Badge variant="outline">
                {t('publishedQuota', {
                  count: String(listQuery.data.publishedCount),
                  limit: String(listQuery.data.publishedLimit),
                })}
              </Badge>
            )}
            {canManage && (
              <Button
                size="sm"
                className="max-md:min-h-11"
                onClick={() => setSelectedId('new')}
              >
                {t('newButton')}
              </Button>
            )}
          </div>
        }
      />

      {listQuery.isLoading || me.isLoading ? (
        <Spinner />
      ) : listQuery.error ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[17rem_1fr]">
          <Card className="block space-y-2 p-3">
            <p className="px-1 text-xs font-semibold text-muted-foreground">
              {t('listHeading')}
            </p>
            {pages.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t('emptyTitle')}</EmptyTitle>
                  <EmptyDescription>{t('emptyDescription')}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <ul className="space-y-1">
                {pages.map((item) => {
                  const active = effectiveSelectedId === item.id;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedId(item.id)}
                        className={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors max-md:min-h-11 ${
                          active
                            ? 'border-primary bg-muted/50 text-foreground'
                            : 'border-transparent hover:border-border hover:bg-muted/30 text-foreground'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium">{item.title}</span>
                          <Badge variant={STATUS_TONE[item.status]}>{t(`status.${item.status}`)}</Badge>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <span className="truncate">/p/{item.slug}</span>
                          <span className="shrink-0 tabular-nums">
                            {item.orderCount > 0
                              ? t('leadAndOrderCount', { leads: f.number(item.submissionCount), orders: f.number(item.orderCount) })
                              : t('leadCount', { count: f.number(item.submissionCount) })}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          <div>
            {effectiveSelectedId === 'new' ? (
              <LandingPageEditor
                key="new"
                orgSlug={slug}
                orgName={org?.name ?? ''}
                orgMatchesSlug={orgMatchesSlug}
                page={null}
                aiStopped={false}
                aiBudgetSpent={false}
                canManage={canManage}
                onCreated={(id) => setSelectedId(id)}
                onDeleted={() => setSelectedId(null)}
              />
            ) : detailQuery.isLoading ? (
              <Spinner />
            ) : detailQuery.error ? (
              <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
            ) : detailQuery.data ? (
              <LandingPageEditor
                key={`${detailQuery.data.page.id}:${detailQuery.data.page.updatedAt}`}
                orgSlug={slug}
                orgName={org?.name ?? ''}
                orgMatchesSlug={orgMatchesSlug}
                page={detailQuery.data.page}
                aiStopped={detailQuery.data.aiStopped}
                aiBudgetSpent={detailQuery.data.aiBudgetSpent}
                canManage={canManage}
                onCreated={(id) => setSelectedId(id)}
                onDeleted={() => setSelectedId(null)}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
