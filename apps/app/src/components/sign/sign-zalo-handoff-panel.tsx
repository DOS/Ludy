// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA Engage composer panel on eSign envelope detail (#4720, #6593), modeled on meeting-zalo.tsx.
// Strictly hidden when social is off or sourceKind is confidential (hr_contract / meeting_minutes).
// Supports invite, remind (with optional Vy draft via explicit Apply), and sealed completion notice (zero PDF URLs).
// Zero paid ZNS templates; human explicitly reviews and clicks Send inside Engage Inbox.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_REMINDER_TEMPLATE_CATEGORIES,
  type ConversationDetail,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignReminderTemplateCategory,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { putReplyHandoff } from '../../lib/reply-handoff.ts';
import { signApi, type SignSignerRecord } from '../../lib/sign-api.ts';
import { SIGN_TOKEN_LENGTH, buildPublicVerifyUrl, buildSigningUrl, copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  inferContractReminderCategory,
  interpolateReminderTemplate,
  resolveReminderTemplate,
} from '../../lib/sign-reminder-templates.ts';
import { toast } from '../../lib/toast.ts';
import {
  SIGN_ZALO_DRAFT_MAX,
  buildSignZaloCompletedDraft,
  buildSignZaloDraft,
  buildSignZaloPreviewDraft,
  buildSignZaloRemindDraft,
  buildSignZaloRemindPreviewDraft,
  canOfferSignZaloHandoff,
  downloadQrSvgAsPng,
  getEligibleSignZaloSigners,
  zaloDirectThreadsOf,
  type SignZaloHandoffMode,
} from '../../lib/sign-zalo-handoff.ts';
import { ErrorText } from '../ui.tsx';
import { VyInviteComposer } from './vy-invite-composer.tsx';

const FRESH = { staleTime: 30_000, refetchOnWindowFocus: true } as const;
const WINDOW_POLL_MS = 60_000;
const VERIFY_QR_QUIET_ZONE = 4;

function safeInstalledModules(): string[] {
  try {
    const mods = installedModules();
    return Array.isArray(mods) ? mods : [];
  } catch {
    return [];
  }
}

export interface SignZaloHandoffPanelProps {
  envelope: {
    id: string;
    title: string;
    message?: string | null | undefined;
    status: string;
    sealStatus?: string | null | undefined;
    certificateCode?: string | null | undefined;
    sourceKind: string;
    sourceId: string | null;
    expiresAt: string | null;
    completedAt?: string | null | undefined;
    autoRemindCadenceEnabled?: boolean | undefined;
    reminderMaxCount?: number | undefined;
  };
  signers: readonly SignSignerRecord[];
  canManageLinks: boolean;
  zaloRemindEnabled?: boolean | undefined;
  requestedMode?: SignZaloHandoffMode | null | undefined;
  requestedSignerId?: string | null | undefined;
  focusRequestKey?: number | undefined;
  mintedLinks: ReadonlyArray<{ signerId: string; url: string }>;
  onMintedLink?: ((signerId: string, url: string) => void) | undefined;
  onDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
  initialVyResult?: SignInviteDraftResult | null | undefined;
}

export function SignZaloHandoffPanel({
  envelope,
  signers,
  canManageLinks,
  zaloRemindEnabled = true,
  requestedMode = null,
  requestedSignerId = null,
  focusRequestKey = 0,
  mintedLinks,
  onMintedLink,
  onDraftOverride,
  initialVyResult = null,
}: SignZaloHandoffPanelProps) {
  useModulesVersion();
  const modules = safeInstalledModules();
  const socialOn = modules.includes('social');
  const crmOn = modules.includes('crm');
  const eligible = canOfferSignZaloHandoff({
    sourceKind: envelope.sourceKind,
    status: envelope.status,
    sealStatus: envelope.sealStatus,
    expiresAt: envelope.expiresAt,
    signers,
    canManageLinks,
    socialInstalled: socialOn,
    zaloRemindEnabled,
  });

  if (!socialOn || !eligible) {
    return null;
  }

  return (
    <SignZaloHandoffInner
      envelope={envelope}
      signers={signers}
      crmOn={crmOn}
      zaloRemindEnabled={zaloRemindEnabled}
      requestedMode={requestedMode}
      requestedSignerId={requestedSignerId}
      focusRequestKey={focusRequestKey}
      mintedLinks={mintedLinks}
      onMintedLink={onMintedLink}
      onDraftOverride={onDraftOverride}
      initialVyResult={initialVyResult}
    />
  );
}

function SignZaloHandoffInner({
  envelope,
  signers,
  crmOn,
  zaloRemindEnabled,
  requestedMode,
  requestedSignerId,
  focusRequestKey,
  mintedLinks,
  onMintedLink,
  onDraftOverride,
  initialVyResult,
}: {
  envelope: SignZaloHandoffPanelProps['envelope'];
  signers: readonly SignSignerRecord[];
  crmOn: boolean;
  zaloRemindEnabled: boolean;
  requestedMode: SignZaloHandoffMode | null;
  requestedSignerId: string | null;
  focusRequestKey: number;
  mintedLinks: ReadonlyArray<{ signerId: string; url: string }>;
  onMintedLink?: ((signerId: string, url: string) => void) | undefined;
  onDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
  initialVyResult: SignInviteDraftResult | null;
}) {
  const t = useTranslations('sign.zaloHandoff');
  const tTemplates = useTranslations('sign.reminderTemplates');
  const tc = useTranslations('conversations');
  const locale = useLocale().startsWith('en') ? 'en' : 'vi';
  const f = useFormat();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const navigate = useNavigate();

  const isCompletedEnvelope = envelope.status === 'completed' && envelope.sealStatus === 'sealed';
  const allowRemind = zaloRemindEnabled !== false;
  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastFocusKeyRef = useRef(focusRequestKey);

  const eligibleSigners = useMemo(() => getEligibleSignZaloSigners(signers), [signers]);
  const completedSigners = useMemo(
    () => signers.filter((s) => s.signerRole !== 'cc' && s.status === 'signed'),
    [signers],
  );

  const [mode, setMode] = useState<SignZaloHandoffMode>(() => {
    if (isCompletedEnvelope) return 'completed';
    if (requestedMode === 'remind' && allowRemind) return 'remind';
    return 'invite';
  });
  const [pickedSignerId, setPickedSignerId] = useState<string | null>(() => requestedSignerId);
  const [pickedThreadId, setPickedThreadId] = useState<string | null>(null);
  const [templateCategory, setTemplateCategory] = useState<SignReminderTemplateCategory>(() =>
    inferContractReminderCategory(envelope.title, envelope.sourceKind),
  );
  const [remindCustomNote, setRemindCustomNote] = useState<string>('');
  const [localMintedUrls, setLocalMintedUrls] = useState<Record<string, string>>({});
  const [storageFailed, setStorageFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [copiedVerifyLink, setCopiedVerifyLink] = useState(false);
  const [copiedMessage, setCopiedMessage] = useState(false);
  const [downloadingQr, setDownloadingQr] = useState(false);

  useEffect(() => {
    if (focusRequestKey === lastFocusKeyRef.current) return;
    lastFocusKeyRef.current = focusRequestKey;
    if (!isCompletedEnvelope && requestedMode === 'remind' && allowRemind) {
      setMode('remind');
    } else if (!isCompletedEnvelope && requestedMode === 'invite') {
      setMode('invite');
    }
    if (requestedSignerId) {
      setPickedSignerId(requestedSignerId);
    }
    setActionError(null);
    cardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [focusRequestKey, requestedMode, requestedSignerId, allowRemind, isCompletedEnvelope]);

  const effectiveMode: SignZaloHandoffMode = isCompletedEnvelope
    ? 'completed'
    : allowRemind && mode === 'remind'
      ? 'remind'
      : 'invite';

  const reminderOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;

  const reminderSettingsQuery = useQuery(
    reminderOrpc
      ? {
          ...reminderOrpc.get.queryOptions({ input: {} }),
          enabled: effectiveMode === 'remind',
          retry: false,
        }
      : {
          queryKey: ['sign', 'reminderSettings', 'get', 'zalo-handoff-noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const savedTemplates = reminderSettingsQuery.data?.settings?.reminderTemplates;

  const isQuoteSource = crmOn && envelope.sourceKind === 'crm_quote' && Boolean(envelope.sourceId);
  const isOrderSource = crmOn && envelope.sourceKind === 'crm_order' && Boolean(envelope.sourceId);

  const quoteQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: envelope.sourceId ?? '' } }),
    enabled: isQuoteSource,
    retry: false,
  });
  const orderQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId: envelope.sourceId ?? '' } }),
    enabled: isOrderSource,
    retry: false,
  });

  const linkedPartyId =
    (isQuoteSource ? quoteQuery.data?.partyId : undefined) ??
    (isOrderSource ? orderQuery.data?.partyId : undefined) ??
    null;

  const crmThreadsQuery = useQuery({
    ...orpc.crm.contacts.conversations.queryOptions({ input: { partyId: linkedPartyId ?? '' } }),
    enabled: crmOn && Boolean(linkedPartyId),
    ...FRESH,
    retry: false,
  });

  const directThreadsQuery = useQuery({
    ...orpc.conversations.list.queryOptions({ input: { kind: 'direct', limit: 100 } }),
    ...FRESH,
    retry: false,
  });

  const threads = useMemo(
    () =>
      zaloDirectThreadsOf({
        linkedLists: [crmThreadsQuery.data],
        recentDirectList: directThreadsQuery.data?.conversations,
      }),
    [crmThreadsQuery.data, directThreadsQuery.data?.conversations],
  );

  const signerOptions = effectiveMode === 'completed' ? completedSigners : eligibleSigners;
  const selectedSigner =
    signerOptions.find((s) => s.id === pickedSignerId) ??
    signerOptions.find((s) => s.deliveryMode === 'link') ??
    signerOptions[0] ??
    null;

  const selectedThread = threads.find((th) => th.id === pickedThreadId) ?? threads[0] ?? null;

  const detailQuery = useQuery({
    ...orpc.conversations.get.queryOptions({ input: { conversationId: selectedThread?.id ?? '' } }),
    enabled: Boolean(selectedThread),
    ...FRESH,
    refetchInterval: WINDOW_POLL_MS,
    retry: false,
  });

  const detail = detailQuery.data as ConversationDetail | undefined;
  const detailFailed = Boolean(detailQuery.error);

  if (effectiveMode !== 'completed' && !selectedSigner) return null;

  const existingMintedUrl = selectedSigner
    ? (mintedLinks.find((item) => item.signerId === selectedSigner.id)?.url ??
      (onMintedLink ? null : (localMintedUrls[selectedSigner.id] ?? null)))
    : null;

  const expiresAtText = envelope.expiresAt ? f.dateTime(envelope.expiresAt) : null;
  const sealedAtText = envelope.completedAt ? f.dateTime(envelope.completedAt) : null;
  const cleanCertificateCode = envelope.certificateCode?.trim().toUpperCase() || null;
  const verifyUrl =
    effectiveMode === 'completed' && cleanCertificateCode ? buildPublicVerifyUrl(cleanCertificateCode) : null;
  const verifyQr = verifyUrl ? safeQrSvgPath(verifyUrl, VERIFY_QR_QUIET_ZONE) : null;
  const worstCaseSigningUrl = buildSigningUrl('X'.repeat(SIGN_TOKEN_LENGTH));

  const previewDraft =
    effectiveMode === 'completed'
      ? buildSignZaloCompletedDraft({
          envelopeTitle: envelope.title,
          signerName: selectedSigner?.name ?? null,
          sealedAtText,
          certificateCode: cleanCertificateCode,
          verifyUrl,
          locale,
        })
      : effectiveMode === 'remind'
        ? buildSignZaloRemindPreviewDraft({
            envelopeTitle: envelope.title,
            signerName: selectedSigner!.name,
            mintedUrl: existingMintedUrl,
            placeholderUrl: t('urlPlaceholder'),
            worstCaseUrl: worstCaseSigningUrl,
            requireEmailOtp: selectedSigner!.requireEmailOtp,
            expiresAtText,
            customNote: remindCustomNote || null,
            autoReminderCount: selectedSigner!.autoReminderCount,
            reminderMaxCount: envelope.reminderMaxCount,
            locale,
          })
        : buildSignZaloPreviewDraft({
            envelopeTitle: envelope.title,
            signerName: selectedSigner!.name,
            mintedUrl: existingMintedUrl,
            placeholderUrl: t('urlPlaceholder'),
            worstCaseUrl: worstCaseSigningUrl,
            requireEmailOtp: selectedSigner!.requireEmailOtp,
            expiresAtText,
            customNote: envelope.message ?? null,
          });

  const windowEnd = detail?.conversation.replyWindowUntil ?? selectedThread?.replyWindowUntil ?? null;
  const expired = windowEnd !== null && new Date(windowEnd).getTime() <= Date.now();
  const allowed = Boolean(selectedThread) && detail?.reply.allowed === true && !detailFailed && !expired;
  const blockedReason = detailFailed
    ? 'not_supported'
    : detail
      ? !detail.reply.allowed
        ? (detail.reply.reason ?? 'not_supported')
        : expired
          ? 'window_closed'
          : null
      : expired
        ? 'window_closed'
        : null;

  const canOpen = allowed && previewDraft.fits && !opening;

  const handleCopyVerifyLink = async () => {
    if (!verifyUrl) return;
    if (await copyTextToClipboard(verifyUrl)) {
      setCopiedVerifyLink(true);
      toast(t('verifyLinkCopiedToast'), 'success');
    }
  };

  const handleCopyZaloMessage = async () => {
    if (!previewDraft.text) return;
    if (await copyTextToClipboard(previewDraft.text)) {
      setCopiedMessage(true);
      toast(t('zaloMessageCopiedToast'), 'success');
    }
  };

  const handleDownloadVerifyQr = async () => {
    if (!verifyQr?.ok || !cleanCertificateCode || downloadingQr) return;
    setDownloadingQr(true);
    try {
      const safeFileCode = cleanCertificateCode.replace(/[^A-Z0-9_-]/g, '');
      const ok = await downloadQrSvgAsPng({
        viewBox: verifyQr.viewBox,
        pathD: verifyQr.d,
        filename: `ludy-verify-${safeFileCode || 'receipt'}.png`,
      });
      if (ok) {
        toast(t('qrDownloadedToast'), 'success');
      } else {
        toast(t('qrDownloadFailedToast'), 'error');
      }
    } finally {
      setDownloadingQr(false);
    }
  };

  const handleOpenInbox = async () => {
    if (!canOpen || !selectedThread) return;
    setOpening(true);
    setActionError(null);
    setStorageFailed(false);
    try {
      let finalDraft = previewDraft;
      if (effectiveMode !== 'completed' && selectedSigner) {
        let signingUrl = existingMintedUrl;
        if (!signingUrl) {
          const minted = await signApi.createSignerLink(envelope.id, selectedSigner.id);
          signingUrl = buildSigningUrl(minted.token);
          if (onMintedLink) {
            onMintedLink(selectedSigner.id, signingUrl);
          } else {
            setLocalMintedUrls((prev) => ({ ...prev, [selectedSigner.id]: signingUrl! }));
          }
        }
        finalDraft =
          effectiveMode === 'remind'
            ? buildSignZaloRemindDraft({
                envelopeTitle: envelope.title,
                signerName: selectedSigner.name,
                signingUrl,
                requireEmailOtp: selectedSigner.requireEmailOtp,
                expiresAtText,
                customNote: remindCustomNote || null,
                autoReminderCount: selectedSigner.autoReminderCount,
                reminderMaxCount: envelope.reminderMaxCount,
                locale,
              })
            : buildSignZaloDraft({
                envelopeTitle: envelope.title,
                signerName: selectedSigner.name,
                signingUrl,
                requireEmailOtp: selectedSigner.requireEmailOtp,
                expiresAtText,
                customNote: envelope.message ?? null,
              });
      }

      if (!finalDraft.fits) {
        setActionError(t('tooLong'));
        setOpening(false);
        return;
      }

      if (!putReplyHandoff(selectedThread.id, finalDraft.text)) {
        setStorageFailed(true);
        setOpening(false);
        return;
      }

      void navigate({ to: '/$slug/social/inbox', params: { slug }, search: { c: selectedThread.id } });
    } catch (err) {
      setActionError(errorMessage(err));
      setOpening(false);
    }
  };

  const formatThreadOption = (thread: (typeof threads)[number]): string => {
    const resolvedContact =
      detail && detail.conversation.id === thread.id
        ? (detail.conversation.contact.partyName ?? detail.conversation.contact.displayName ?? thread.contactName)
        : thread.contactName;
    const base = t('threadOption', {
      name: resolvedContact ?? t('noName'),
      channel: thread.channelName,
    });
    return thread.linkedToContact ? `${base} (${t('linkedBadge')})` : base;
  };

  const listLoading =
    (directThreadsQuery.isLoading && threads.length === 0) ||
    ((isQuoteSource && quoteQuery.isLoading) || (isOrderSource && orderQuery.isLoading)) ||
    (Boolean(linkedPartyId) && crmThreadsQuery.isLoading && threads.length === 0);

  return (
    <Card ref={cardRef} data-testid="sign-zalo-handoff" data-zalo-mode={effectiveMode}>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm [overflow-wrap:anywhere]">
          {effectiveMode === 'completed' ? t('completedTitle') : t('title')}
        </CardTitle>
        <CardDescription className="text-xs [overflow-wrap:anywhere]">
          {effectiveMode === 'completed' ? t('completedDescription') : t('description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {!isCompletedEnvelope && allowRemind ? (
          <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={t('modeGroupLabel')}>
            <Button
              type="button"
              size="sm"
              variant={effectiveMode === 'invite' ? 'default' : 'outline'}
              className="min-h-11"
              onClick={() => {
                setMode('invite');
                setActionError(null);
              }}
              data-testid="sign-zalo-mode-invite"
            >
              {t('modes.invite')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={effectiveMode === 'remind' ? 'default' : 'outline'}
              className="min-h-11"
              onClick={() => {
                setMode('remind');
                setActionError(null);
              }}
              data-testid="sign-zalo-mode-remind"
            >
              {t('modes.remind')}
            </Button>
          </div>
        ) : null}

        {effectiveMode === 'completed' && cleanCertificateCode && verifyUrl ? (
          <div
            className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
            data-testid="sign-zalo-verify-qr-card"
          >
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">{t('verifyQrTitle')}</p>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('verifyQrDescription')}</p>
            </div>
            <div className="flex flex-col items-center gap-2.5 sm:flex-row sm:items-start">
              {verifyQr?.ok ? (
                <div
                  className="flex shrink-0 items-center justify-center rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background"
                  data-testid="sign-zalo-verify-qr-svg-wrap"
                >
                  <svg
                    viewBox={verifyQr.viewBox}
                    className="h-28 w-28"
                    role="img"
                    aria-label={t('verifyQrImageAria', { code: cleanCertificateCode })}
                    shapeRendering="crispEdges"
                    data-testid="sign-zalo-verify-qr-svg"
                  >
                    <path d={verifyQr.d} fill="currentColor" />
                  </svg>
                </div>
              ) : null}
              <div className="min-w-0 flex-1 space-y-2 self-stretch">
                <div className="rounded-md border border-border/80 bg-card px-2.5 py-1.5">
                  <p className="text-xs text-muted-foreground">{t('verifyCodeLabel')}</p>
                  <p
                    className="font-mono text-xs font-semibold text-foreground [overflow-wrap:anywhere]"
                    data-testid="sign-zalo-verify-code"
                  >
                    {cleanCertificateCode}
                  </p>
                </div>
                <div className="grid grid-cols-1 gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 w-full"
                    onClick={() => void handleCopyVerifyLink()}
                    data-testid="sign-zalo-copy-verify-link-btn"
                  >
                    {copiedVerifyLink ? t('copiedVerifyLinkButton') : t('copyVerifyLinkButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 w-full"
                    disabled={!verifyQr?.ok || downloadingQr}
                    loading={downloadingQr}
                    onClick={() => void handleDownloadVerifyQr()}
                    data-testid="sign-zalo-download-qr-btn"
                  >
                    {t('downloadQrPngButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 w-full"
                    disabled={!previewDraft.text}
                    onClick={() => void handleCopyZaloMessage()}
                    data-testid="sign-zalo-copy-message-btn"
                  >
                    {copiedMessage ? t('copiedZaloMessageButton') : t('copyZaloMessageButton')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {listLoading ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-zalo-loading-threads">
            {t('loadingThreads')}
          </p>
        ) : threads.length === 0 ? (
          <p className="rounded-md border border-dashed p-2.5 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="sign-zalo-empty">
            {directThreadsQuery.error ? t('threadsUnavailable') : t('noThreads')}
          </p>
        ) : (
          <>
            {signerOptions.length > 0 && selectedSigner ? (
              <div className="space-y-1">
                <label htmlFor="sign-zalo-signer" className="text-xs font-medium text-muted-foreground">
                  {t('signerLabel')}
                </label>
                <NativeSelect
                  id="sign-zalo-signer"
                  className="min-h-11 w-full"
                  value={selectedSigner.id}
                  onChange={(e) => {
                    setPickedSignerId(e.target.value);
                    setActionError(null);
                  }}
                  data-testid="sign-zalo-signer-select"
                >
                  {signerOptions.map((signer) => (
                    <NativeSelectOption key={signer.id} value={signer.id}>
                      {signer.roleLabel ? `${signer.name} (${signer.roleLabel})` : signer.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : null}

            <div className="space-y-1">
              <label htmlFor="sign-zalo-thread" className="text-xs font-medium text-muted-foreground">
                {t('threadLabel')}
              </label>
              <NativeSelect
                id="sign-zalo-thread"
                className="min-h-11 w-full"
                value={selectedThread?.id ?? ''}
                onChange={(e) => {
                  setPickedThreadId(e.target.value);
                  setActionError(null);
                }}
                data-testid="sign-zalo-thread-select"
              >
                {threads.map((th) => (
                  <NativeSelectOption key={th.id} value={th.id}>
                    {formatThreadOption(th)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {effectiveMode === 'remind' && selectedSigner ? (
              <div className="space-y-1" data-testid="sign-zalo-template-picker">
                <label htmlFor="sign-zalo-template-category" className="text-xs font-medium text-muted-foreground">
                  {tTemplates('pickerLabel')}
                </label>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                  <NativeSelect
                    id="sign-zalo-template-category"
                    className="min-h-11 w-full flex-1"
                    disabled={opening}
                    value={templateCategory}
                    onChange={(e) => setTemplateCategory(e.target.value as SignReminderTemplateCategory)}
                    data-testid="sign-zalo-template-select"
                  >
                    {SIGN_REMINDER_TEMPLATE_CATEGORIES.map((category) => (
                      <NativeSelectOption key={category} value={category}>
                        {tTemplates(`categories.${category}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    disabled={opening}
                    onClick={() => {
                      const tpl = resolveReminderTemplate(templateCategory, savedTemplates, locale);
                      const rendered = interpolateReminderTemplate(
                        tpl.zaloMessage,
                        {
                          signerName: selectedSigner.name,
                          contractTitle: envelope.title,
                          deadlineText: expiresAtText,
                        },
                        locale,
                      );
                      setRemindCustomNote(rendered);
                      setActionError(null);
                    }}
                    data-testid="sign-zalo-apply-template-btn"
                  >
                    {tTemplates('applyButton')}
                  </Button>
                </div>
              </div>
            ) : null}

            {(effectiveMode === 'remind' || (effectiveMode === 'invite' && selectedSigner?.hasPasscode)) && selectedSigner ? (
              <VyInviteComposer
                envelopeId={envelope.id}
                signerId={selectedSigner.id}
                docTitle={envelope.title}
                recipientRoleLabel={selectedSigner.roleLabel ?? undefined}
                recipientName={selectedSigner.name}
                hasPasscode={selectedSigner.hasPasscode}
                passcodeHint={selectedSigner.passcodeHint}
                disabled={opening}
                defaultIsReminder={effectiveMode === 'remind'}
                showReminderToggle={false}
                triggerTestId="sign-zalo-vy-btn"
                testIdPrefix="sign-zalo-vy"
                onDraftOverride={onDraftOverride}
                initialResult={initialVyResult}
                onApply={(draft) => {
                  setRemindCustomNote(draft.message);
                  setActionError(null);
                }}
              />
            ) : null}

            <div className="space-y-1">
              <label htmlFor="sign-zalo-preview" className="text-xs font-medium text-muted-foreground">
                {effectiveMode === 'completed'
                  ? t('completedPreviewLabel')
                  : effectiveMode === 'remind'
                    ? t('remindPreviewLabel')
                    : t('previewLabel')}
              </label>
              <Textarea
                id="sign-zalo-preview"
                readOnly
                rows={Math.min(10, Math.max(5, previewDraft.text.split('\n').length))}
                value={previewDraft.text}
                className="text-xs"
                data-testid="sign-zalo-preview"
              />
              <p className={previewDraft.fits ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>
                {t('count', { count: String(previewDraft.length), max: String(SIGN_ZALO_DRAFT_MAX) })}
              </p>
              {!previewDraft.fits ? <ErrorText>{t('tooLong')}</ErrorText> : null}
            </div>

            {!detail && !detailFailed && !expired ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-zalo-checking-window">
                {t('checkingWindow')}
              </p>
            ) : null}

            {blockedReason !== null ? (
              <p className="text-xs text-foreground [overflow-wrap:anywhere]" role="status" data-testid="sign-zalo-closed">
                {t('closed', { reason: tc(`replyBlocked.${blockedReason}` as never) })}
              </p>
            ) : null}

            {storageFailed ? <ErrorText>{t('storageFailed')}</ErrorText> : null}
            {actionError ? <ErrorText>{actionError}</ErrorText> : null}

            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t('sendNote')}</p>

            <Button
              type="button"
              size="sm"
              className="min-h-11 w-full"
              disabled={!canOpen}
              loading={opening}
              onClick={() => void handleOpenInbox()}
              data-testid="sign-zalo-open"
            >
              {effectiveMode === 'completed'
                ? t('openCompletedButton')
                : effectiveMode === 'remind'
                  ? t('openRemindButton')
                  : t('openButton')}
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}
