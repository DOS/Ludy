// SPDX-License-Identifier: AGPL-3.0-only
// Creative Asset Studio (Wave K2, issue #13207): generates ad visuals and 3 copy variants via AI (Uy) or deterministic branded
// templates when AI is off, lets members pick images from the org media library, previews aspect ratios (1:1, 4:5, 9:16, 1.91:1),
// and attaches selected creatives to campaign draft variants. Strictly follows the single-chat rule (#1210): no Uy chat drawer.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ADS_CALLS_TO_ACTION,
  ADS_CREATIVE_ASPECT_RATIOS,
  ADS_CREATIVE_LIMITS,
  ADS_PLAN_LIMITS,
  adProviderCampaignRules,
  type AdAccountView,
  type AdsCallToAction,
  type AdsCreativeAspectRatio,
  type AdsCreativeAssetView,
  type AdsCreativeMode,
  type AdsCreativeRequestView,
  type AdsObjective,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, fetchFile, orpc, queryClient } from '../lib/api.ts';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import { logoCopyInput, storeLogoCopy, takesLogo, type LogoCopy } from '../lib/ads-creative-logo.ts';
import { callToActionText, cutAt, objectiveText } from '../lib/ads-campaigns.ts';
import { signBrandAccentStyle } from '../lib/sign-branding.ts';
import type { WatermarkSettings } from '../lib/social-watermark.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CoworkerAttribution } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, Field, focusFirstInvalid, Spinner } from './ui.tsx';

const REQUEST_POLL_MS = 4_000;
const REQUEST_POLL_WINDOW_MS = 20 * 60_000;
const SHOWN_REQUESTS = 5;

const pollingCreative = (requests: readonly AdsCreativeRequestView[] | undefined): boolean =>
  requests !== undefined && requests.some((r) => r.state === 'requested' && Date.now() - Date.parse(r.requestedAt) < REQUEST_POLL_WINDOW_MS);

const aspectClassOf = (ratio: AdsCreativeAspectRatio): string => {
  switch (ratio) {
    case '1:1':
      return 'aspect-square';
    case '4:5':
      return 'aspect-[4/5]';
    case '9:16':
      return 'aspect-[9/16]';
    case '1.91:1':
      return 'aspect-[1.91/1]';
  }
};

const aspectRatioLabel = (ratio: AdsCreativeAspectRatio, t: ReturnType<typeof useTranslations<'ads'>>): string => {
  switch (ratio) {
    case '1:1':
      return t('creative.aspectRatios.square');
    case '4:5':
      return t('creative.aspectRatios.portrait');
    case '9:16':
      return t('creative.aspectRatios.vertical');
    case '1.91:1':
      return t('creative.aspectRatios.landscape');
  }
};

export function refreshCreatives() {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.creativeAssets.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.creativeRequests.key() }),
  ]);
}

function creativeRefusalText(code: string | null, t: ReturnType<typeof useTranslations<'ads'>>): string {
  switch (code) {
    case 'AI_BUDGET':
    case 'AI_BUDGET_EXHAUSTED':
      return t('creative.refusals.ai_budget');
    case 'AI_OFF':
      return t('creative.refusals.ai_off');
    case 'AI_INVALID':
    case 'COPY_EMPTY':
    case 'COPY_INVALID':
    case 'COPY_INJECTION':
    case 'COPY_UNGROUNDED':
    case 'IMAGE_EMPTY':
    case 'IMAGE_TOO_LARGE':
    case 'IMAGE_INVALID_TYPE':
    case 'IMAGE_INVALID_RESPONSE':
    case 'IMAGE_BAD_DIMENSIONS':
      return t('creative.refusals.ai_invalid');
    case 'STORAGE_ERROR':
      return t('creative.refusals.fallback', { code: 'STORAGE_ERROR' });
    case 'RATE_LIMITED':
      return t('creative.refusals.rate_limited');
    case 'EXPIRED':
    case 'TIMED_OUT':
      return t('creative.refusals.timed_out');
    default:
      return t('creative.refusals.fallback', { code: code ?? 'error' });
  }
}

// Authenticated thumbnail preview using fetchFile() object URLs, lazy-loaded via IntersectionObserver so opening
// the page does not eagerly download off-screen full-resolution creative files.
export function CreativeFilePreview({
  fileId,
  alt,
  aspectRatio,
  compact = false,
}: {
  fileId: string;
  alt: string;
  aspectRatio?: AdsCreativeAspectRatio | undefined;
  compact?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (visible) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '160px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    void fetchFile(fileId)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId, visible]);

  const frameClass = aspectRatio ? aspectClassOf(aspectRatio) : 'aspect-square';
  return (
    <div
      ref={containerRef}
      className={cn(
        'relative flex items-center justify-center overflow-hidden rounded-md border bg-muted/40',
        compact ? 'h-14 w-14 shrink-0' : cn('mx-auto max-h-60 w-full', frameClass),
      )}
      data-testid="creative-preview-frame"
      data-file-id={fileId}
      data-aspect-ratio={aspectRatio ?? '1:1'}
    >
      {url ? (
        // The whole picture: a frame capped at 240 px would crop a tall one, and with it the logo a person is asked to check (#14089).
        <img src={url} alt={alt} className={cn('h-full w-full', compact ? 'object-cover' : 'object-contain')} loading="lazy" />
      ) : (
        <span className="px-2 text-center text-xs text-muted-foreground">
          {failed ? t('creative.previewUnavailable', { ratio: aspectRatio ?? '1:1' }) : t('creative.previewLoading')}
        </span>
      )}
    </div>
  );
}

function CreativeAssetCard({
  asset,
  logo,
  onAttach,
}: {
  asset: AdsCreativeAssetView;
  logo: WatermarkSettings | null;
  onAttach: (asset: AdsCreativeAssetView, variantIndex: number) => void;
}) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const variants =
    asset.copyVariants.length > 0
      ? asset.copyVariants
      : [{ headline: asset.headline, primaryText: asset.primaryText, callToAction: asset.cta }];
  const [selectedIdx, setSelectedIdx] = useState(0);
  const activeIdx = selectedIdx < variants.length ? selectedIdx : 0;
  const active = variants[activeIdx]!;

  const approveAttempt = useRef<KeyHolder | null>(null);
  const archiveAttempt = useRef<KeyHolder | null>(null);

  const approve = useMutation(
    orpc.ads.saveCreativeAsset.mutationOptions({
      onSuccess: async () => {
        approveAttempt.current = null;
        await refreshCreatives();
        toast(t('creative.approvedToast'));
      },
    }),
  );

  const archive = useMutation(
    orpc.ads.archiveCreativeAsset.mutationOptions({
      onSuccess: async () => {
        archiveAttempt.current = null;
        await refreshCreatives();
        toast(t('creative.archivedToast'));
      },
    }),
  );

  // The logo goes on a copy, which joins the gallery as a draft; this picture stays as it is (#14089).
  const logoCopy = useRef<LogoCopy | null>(null);
  const logoAttempt = useRef<KeyHolder | null>(null);
  const addLogo = useMutation({
    mutationFn: async (mark: WatermarkSettings) => {
      const copy = await storeLogoCopy(asset, mark, logoCopy.current);
      logoCopy.current = copy;
      const input = logoCopyInput(asset, copy.fileId);
      const key = keyFor(logoAttempt.current, JSON.stringify(input));
      logoAttempt.current = key;
      return client.ads.saveCreativeAsset({ ...input, idempotencyKey: key.key });
    },
    onSuccess: async () => {
      logoCopy.current = null;
      logoAttempt.current = null;
      void queryClient.invalidateQueries({ queryKey: orpc.ads.creativeMediaLibrary.key() });
      void queryClient.invalidateQueries({ queryKey: ['social-library'] });
      await refreshCreatives();
      toast(t('creative.logoAddedToast'));
    },
  });

  const onApprove = () => {
    const key = keyFor(approveAttempt.current, `approve:${asset.id}`);
    approveAttempt.current = key;
    approve.mutate({
      assetId: asset.id,
      fileId: asset.fileId,
      aspectRatio: asset.aspectRatio,
      headline: active.headline,
      primaryText: active.primaryText,
      cta: active.callToAction,
      copyVariants: variants,
      status: 'approved',
      idempotencyKey: key.key,
    });
  };

  const onArchive = () => {
    const key = keyFor(archiveAttempt.current, `archive:${asset.id}`);
    archiveAttempt.current = key;
    archive.mutate({ assetId: asset.id, idempotencyKey: key.key });
  };

  return (
    <Card className="flex flex-col justify-between gap-3 p-4" data-testid="creative-asset-card" data-aspect-ratio={asset.aspectRatio}>
      <div className="space-y-3">
        <CreativeFilePreview fileId={asset.fileId} alt={t('creative.previewAlt', { headline: active.headline })} aspectRatio={asset.aspectRatio} />
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{asset.aspectRatio}</Badge>
          <Badge variant={asset.origin === 'ai' ? 'proposal' : 'secondary'}>
            {asset.origin === 'ai' ? t('creative.origin.ai') : asset.origin === 'template' ? t('creative.origin.template') : t('creative.origin.upload')}
          </Badge>
          <Badge variant={asset.status === 'approved' ? 'success' : 'outline'}>
            {asset.status === 'approved' ? t('creative.status.approved') : t('creative.status.draft')}
          </Badge>
        </div>
        {variants.length > 1 && (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('creative.galleryTitle')}>
            {variants.map((_, index) => (
              <Button
                key={index}
                type="button"
                size="sm"
                variant={index === activeIdx ? 'default' : 'outline'}
                className={TOUCH_BUTTON}
                aria-pressed={index === activeIdx}
                onClick={() => setSelectedIdx(index)}
              >
                {t('creative.variantTab', { number: String(index + 1) })}
              </Button>
            ))}
          </div>
        )}
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">{active.headline}</p>
          <p className="text-sm text-muted-foreground">{active.primaryText}</p>
          <p className="text-xs text-muted-foreground">
            {t('campaigns.callToAction')}: <span className="font-medium text-foreground">{callToActionText(active.callToAction, root)}</span>
          </p>
        </div>
      </div>

      <div className="space-y-2 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className={TOUCH_BUTTON}
            data-testid="creative-attach-button"
            onClick={() => {
              onAttach(asset, activeIdx);
              toast(t('creative.attachedToast'));
            }}
          >
            {t('creative.attachButton')}
          </Button>
          {asset.status === 'draft' && (
            <Button type="button" size="sm" variant="outline" className={TOUCH_BUTTON} loading={approve.isPending} onClick={onApprove}>
              {t('creative.approveButton')}
            </Button>
          )}
          {logo && takesLogo(asset) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="creative-logo-button"
              loading={addLogo.isPending}
              onClick={() => addLogo.mutate(logo)}
            >
              {t('creative.logoButton')}
            </Button>
          )}
          <ConfirmDialog
            destructive
            title={t('creative.archiveTitle')}
            description={t('creative.archiveBody', { headline: asset.headline })}
            confirm={t('creative.archiveConfirm')}
            render={<Button type="button" size="sm" variant="ghost" className={TOUCH_BUTTON} loading={archive.isPending} />}
            onConfirm={onArchive}
          >
            {t('creative.archiveButton')}
          </ConfirmDialog>
        </div>
        {(approve.error || archive.error) && <ErrorText>{errorMessage(approve.error ?? archive.error)}</ErrorText>}
        {addLogo.error && <ErrorText>{errorMessage(addLogo.error)}</ErrorText>}
      </div>
    </Card>
  );
}

// Which color the next pictures are made around (#13858). Says nothing while the setting loads or when it cannot be read
// (a server without eSign), since the pictures then keep the standard color.
function BrandColorNote() {
  const t = useTranslations('ads');
  const branding = useQuery({ ...orpc.sign.branding.get.queryOptions({ input: {} }), retry: false });
  if (!branding.data) return null;
  const color = branding.data.branding?.accentColor ?? null;
  const swatch = signBrandAccentStyle(color);
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="creative-brand-color">
      {color && swatch ? (
        <>
          <span aria-hidden="true" className="h-4 w-4 shrink-0 rounded-sm border bg-[var(--sign-brand-accent)]" style={swatch} />
          <span>{t('creative.brandColorUsed', { color })}</span>
        </>
      ) : (
        <span>{t('creative.brandColorMissing')}</span>
      )}
    </p>
  );
}

// Where the logo on a picture comes from (#14089): the one saved for Social posts. `logo` is undefined while it loads, when it cannot be read (a
// server or an org without Social) and for a member limited to some channels, and then the studio says nothing about logos.
function LogoNote({ logo }: { logo: WatermarkSettings | null | undefined }) {
  const t = useTranslations('ads');
  if (logo === undefined) return null;
  return (
    <p className="text-sm text-muted-foreground" data-testid="creative-logo-note">
      {logo ? t('creative.logoReady') : t('creative.logoMissing')}
    </p>
  );
}

export function AdsCreativeStudio({
  account,
  aiOn,
  onAttachToDraft,
}: {
  account: AdAccountView;
  aiOn: boolean;
  onAttachToDraft: (asset: AdsCreativeAssetView, variantIndex: number) => void;
}) {
  const t = useTranslations('ads');
  const root = useTranslations();
  const headingId = useId();
  const rules = adProviderCampaignRules(account.provider);

  const [tab, setTab] = useState<'generate' | 'library'>('generate');
  const [objective, setObjective] = useState<AdsObjective>(() => rules.defaultObjective);
  const selectedObjective = rules.objectives.includes(objective) ? objective : rules.defaultObjective;
  const [aspectRatio, setAspectRatio] = useState<AdsCreativeAspectRatio>('1:1');
  const [mode, setMode] = useState<AdsCreativeMode>(aiOn ? 'ai' : 'template');
  const effectiveMode: AdsCreativeMode = aiOn ? mode : 'template';
  const [brief, setBrief] = useState('');
  const [briefNeeded, setBriefNeeded] = useState(false);

  // Media library form state.
  const [pickedFileId, setPickedFileId] = useState('');
  const [libHeadline, setLibHeadline] = useState('');
  const [libPrimaryText, setLibPrimaryText] = useState('');
  const [libCta, setLibCta] = useState<AdsCallToAction>('learn_more');
  const [libRatio, setLibRatio] = useState<AdsCreativeAspectRatio>('1:1');
  const [libError, setLibError] = useState(false);

  const generateAttempt = useRef<KeyHolder | null>(null);
  const libraryAttempt = useRef<KeyHolder | null>(null);

  const requests = useQuery({
    ...orpc.ads.creativeRequests.queryOptions({ input: { limit: 10 } }),
    refetchInterval: (query) => (pollingCreative(query.state.data) ? REQUEST_POLL_MS : false),
  });
  const waiting = (requests.data ?? []).some((r) => r.state === 'requested');
  const assets = useQuery({
    ...orpc.ads.creativeAssets.queryOptions({ input: { includeArchived: false, limit: 24 } }),
    refetchInterval: () => (pollingCreative(requests.data) ? REQUEST_POLL_MS : false),
  });
  const savedLogo = useQuery({ ...orpc.social.watermark.get.queryOptions({ input: {} }), retry: false }).data;
  // The server keeps a member limited to some channels (#1081) from adding pictures of their own, a copy with the logo included.
  const channelAccess = useQuery({ ...orpc.social.channelAccess.mine.queryOptions({ input: {} }), staleTime: 60_000, retry: false });
  const logo = channelAccess.data?.limited === false ? savedLogo : undefined;
  const mediaLibrary = useQuery({
    ...orpc.ads.creativeMediaLibrary.queryOptions({ input: { limit: 24 } }),
    enabled: tab === 'library',
  });

  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) void queryClient.invalidateQueries({ queryKey: orpc.ads.creativeAssets.key() });
    wasWaiting.current = waiting;
  }, [waiting]);

  const requestGenerate = useMutation(
    orpc.ads.requestCreative.mutationOptions({
      onSuccess: async () => {
        generateAttempt.current = null;
        await refreshCreatives();
      },
    }),
  );

  const saveFromLibrary = useMutation(
    orpc.ads.saveCreativeAsset.mutationOptions({
      onSuccess: async () => {
        libraryAttempt.current = null;
        setLibHeadline('');
        setLibPrimaryText('');
        setLibError(false);
        await refreshCreatives();
        toast(t('creative.librarySavedToast'));
      },
    }),
  );

  const onGenerate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formEl = event.currentTarget;
    if (brief.trim() === '') {
      setBriefNeeded(true);
      requestAnimationFrame(() => focusFirstInvalid(formEl));
      return;
    }
    setBriefNeeded(false);
    const input = {
      objective: selectedObjective,
      aspectRatio,
      mode: effectiveMode,
      brief: brief.trim(),
    };
    const key = keyFor(generateAttempt.current, JSON.stringify(input));
    generateAttempt.current = key;
    requestGenerate.mutate({ ...input, idempotencyKey: key.key });
  };

  const onSaveLibrary = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formEl = event.currentTarget;
    if (!pickedFileId || libHeadline.trim() === '' || libPrimaryText.trim() === '') {
      setLibError(true);
      requestAnimationFrame(() => focusFirstInvalid(formEl));
      return;
    }
    setLibError(false);
    const input = {
      fileId: pickedFileId,
      aspectRatio: libRatio,
      headline: libHeadline.trim(),
      primaryText: libPrimaryText.trim(),
      cta: libCta,
      origin: 'upload' as const,
      status: 'draft' as const,
    };
    const key = keyFor(libraryAttempt.current, JSON.stringify(input));
    libraryAttempt.current = key;
    saveFromLibrary.mutate({ ...input, idempotencyKey: key.key });
  };

  const shownRequests = (requests.data ?? []).slice(0, SHOWN_REQUESTS);
  const shownAssets = assets.data ?? [];

  return (
    <section
      className="space-y-4"
      aria-labelledby={aiOn ? undefined : headingId}
      aria-label={aiOn ? t('creative.title') : undefined}
      data-testid="ads-creative-studio"
    >
      <Card className="block space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            {aiOn ? (
              <CoworkerAttribution coworker="marketing" title={t('creative.title')} titleAs="h2" />
            ) : (
              <h2 id={headingId} className="text-base font-semibold text-foreground">
                {t('creative.title')}
              </h2>
            )}
            <p className="text-sm text-muted-foreground">{t('creative.subtitle')}</p>
          </div>
          <Badge variant={aiOn ? 'proposal' : 'secondary'}>
            {aiOn ? t('creative.origin.ai') : t('creative.origin.template')}
          </Badge>
        </div>

        {!aiOn && (
          <Alert role="status" data-testid="creative-ai-off-note">
            {t('creative.aiOffNote')}
          </Alert>
        )}

        <div className="flex flex-wrap gap-2" role="tablist" aria-label={t('creative.title')}>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'generate'}
            variant={tab === 'generate' ? 'default' : 'outline'}
            className={TOUCH_BUTTON}
            onClick={() => setTab('generate')}
          >
            {t('creative.tabGenerate')}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={tab === 'library'}
            variant={tab === 'library' ? 'default' : 'outline'}
            className={TOUCH_BUTTON}
            onClick={() => setTab('library')}
          >
            {t('creative.tabLibrary')}
          </Button>
        </div>

        {tab === 'generate' ? (
          <form className="space-y-4" onSubmit={onGenerate} noValidate>
            <div className="flex flex-wrap items-start gap-3">
              <Field label={t('campaigns.objectiveLabel')} className="w-52">
                {(control) => (
                  <NativeSelect {...control} className="w-full" value={selectedObjective} onChange={(e) => setObjective(e.target.value as AdsObjective)}>
                    {rules.objectives.map((o) => (
                      <NativeSelectOption key={o} value={o}>
                        {objectiveText(o, root)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('creative.aspectRatioLabel')} className="w-60">
                {(control) => (
                  <NativeSelect {...control} className="w-full" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value as AdsCreativeAspectRatio)}>
                    {ADS_CREATIVE_ASPECT_RATIOS.map((ratio) => (
                      <NativeSelectOption key={ratio} value={ratio}>
                        {aspectRatioLabel(ratio, t)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('creative.modeLabel')} className="w-64">
                {(control) => (
                  <NativeSelect
                    {...control}
                    className="w-full"
                    value={effectiveMode}
                    onChange={(e) => setMode(e.target.value as AdsCreativeMode)}
                  >
                    {aiOn && <NativeSelectOption value="ai">{t('creative.modes.ai')}</NativeSelectOption>}
                    <NativeSelectOption value="template">{t('creative.modes.template')}</NativeSelectOption>
                  </NativeSelect>
                )}
              </Field>
            </div>
            <Field
              label={t('creative.briefLabel')}
              hint={t('creative.briefCount', { count: String(brief.length), max: String(ADS_CREATIVE_LIMITS.briefMax) })}
              error={briefNeeded && brief.trim() === '' ? t('creative.briefNeeded') : undefined}
            >
              {(control) => (
                <Textarea
                  {...control}
                  rows={3}
                  maxLength={ADS_CREATIVE_LIMITS.briefMax}
                  placeholder={t('creative.briefPlaceholder')}
                  value={brief}
                  onChange={(e) => setBrief(e.target.value)}
                />
              )}
            </Field>
            <BrandColorNote />
            <LogoNote logo={logo} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" size="lg" className={TOUCH_BUTTON} loading={requestGenerate.isPending} disabled={waiting} data-testid="creative-generate-submit">
                {t('creative.generateButton')}
              </Button>
              {waiting && (
                <span className="inline-flex items-center gap-2 text-sm text-muted-foreground" role="status">
                  <Spinner />
                  {t('creative.generating')}
                </span>
              )}
            </div>
            {requestGenerate.error && <ErrorText>{errorMessage(requestGenerate.error)}</ErrorText>}
          </form>
        ) : (
          <form className="space-y-4" onSubmit={onSaveLibrary} noValidate>
            <p className="text-sm font-medium text-foreground">{t('creative.libraryTitle')}</p>
            {mediaLibrary.error ? (
              <ErrorText>{errorMessage(mediaLibrary.error)}</ErrorText>
            ) : !mediaLibrary.data ? (
              <CardSkeleton />
            ) : mediaLibrary.data.length === 0 ? (
              <Empty compact title={t('creative.libraryEmpty')} />
            ) : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="radiogroup" aria-label={t('creative.libraryPickLabel')}>
                {mediaLibrary.data.map((file) => {
                  const selected = pickedFileId === file.fileId;
                  return (
                    <button
                      key={file.fileId}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={cn(
                        'flex flex-col items-center gap-1.5 rounded-md border p-2 text-left text-xs transition-colors',
                        TOUCH_BUTTON,
                        selected ? 'border-primary bg-primary/5 ring-2 ring-primary/30' : 'border-border hover:bg-muted/40',
                      )}
                      onClick={() => setPickedFileId(file.fileId)}
                    >
                      <CreativeFilePreview fileId={file.fileId} alt={file.filename} compact />
                      <span className="w-full truncate text-foreground">{file.filename}</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap items-start gap-3">
              <Field label={t('creative.aspectRatioLabel')} className="w-56">
                {(control) => (
                  <NativeSelect {...control} className="w-full" value={libRatio} onChange={(e) => setLibRatio(e.target.value as AdsCreativeAspectRatio)}>
                    {ADS_CREATIVE_ASPECT_RATIOS.map((ratio) => (
                      <NativeSelectOption key={ratio} value={ratio}>
                        {aspectRatioLabel(ratio, t)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('campaigns.callToAction')} className="w-52">
                {(control) => (
                  <NativeSelect {...control} className="w-full" value={libCta} onChange={(e) => setLibCta(e.target.value as AdsCallToAction)}>
                    {ADS_CALLS_TO_ACTION.map((cta) => (
                      <NativeSelectOption key={cta} value={cta}>
                        {callToActionText(cta, root)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
            </div>
            <Field label={t('creative.libraryHeadlineLabel')} error={libError && libHeadline.trim() === '' ? t('creative.libraryMissing') : undefined}>
              {(control) => (
                <Input
                  {...control}
                  maxLength={ADS_PLAN_LIMITS.headlineMax}
                  placeholder={t('creative.libraryHeadlinePlaceholder')}
                  value={libHeadline}
                  onChange={(e) => setLibHeadline(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('creative.libraryPrimaryTextLabel')} error={libError && libPrimaryText.trim() === '' ? t('creative.libraryMissing') : undefined}>
              {(control) => (
                <Textarea
                  {...control}
                  rows={3}
                  maxLength={ADS_PLAN_LIMITS.primaryTextMax}
                  placeholder={t('creative.libraryPrimaryTextPlaceholder')}
                  value={libPrimaryText}
                  onChange={(e) => setLibPrimaryText(e.target.value)}
                />
              )}
            </Field>
            {libError && <ErrorText>{t('creative.libraryMissing')}</ErrorText>}
            {saveFromLibrary.error && <ErrorText>{errorMessage(saveFromLibrary.error)}</ErrorText>}
            <Button type="submit" size="lg" className={TOUCH_BUTTON} loading={saveFromLibrary.isPending}>
              {t('creative.librarySaveButton')}
            </Button>
          </form>
        )}

        {shownRequests.length > 0 && (
          <div className="space-y-2 border-t pt-3">
            <h3 className="text-sm font-medium text-foreground">{t('creative.requestsTitle')}</h3>
            <ul className="space-y-2" data-testid="creative-requests">
              {shownRequests.map((req) => (
                <li key={req.id} className="space-y-1 rounded-md border p-2.5 text-sm" data-state={req.state}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline">{req.aspectRatio}</Badge>
                    <Badge variant={req.mode === 'ai' ? 'proposal' : 'secondary'}>
                      {req.mode === 'ai' ? t('creative.origin.ai') : t('creative.origin.template')}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{cutAt(req.brief, 80)}</span>
                  </div>
                  {req.state === 'requested' ? (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                      <Spinner />
                      {t('creative.generating')}
                    </p>
                  ) : req.state === 'written' ? (
                    <p className="text-xs text-foreground">{t('creative.requestWritten')}</p>
                  ) : (
                    <p className="text-xs text-destructive">{creativeRefusalText(req.code, t)}</p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">{t('creative.galleryTitle')}</h3>
        {assets.error ? (
          <ErrorText>{errorMessage(assets.error)}</ErrorText>
        ) : !assets.data ? (
          <CardSkeleton />
        ) : shownAssets.length === 0 ? (
          <Empty compact title={t('creative.galleryEmpty')} />
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3" data-testid="creative-assets-grid">
            {shownAssets.map((asset) => (
              <CreativeAssetCard key={asset.id} asset={asset} logo={logo ?? null} onAttach={onAttachToDraft} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
