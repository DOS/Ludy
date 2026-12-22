// SPDX-License-Identifier: AGPL-3.0-only
// Client Portal Omnichannel Compose & Approve-Send Dialog (Wave 36B Slice 2, #11178).
// Supports Email, opt-in BYO Zalo ZNS (read-only server-owned params), and Manual Zalo (Copy & Open zalo.me + log).
// Works 100% deterministically with AI off and exposes a clean aiDraftSlot for Slice 3 (#11179).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PORTAL_NOTIFICATION_BODY_MAX,
  PORTAL_NOTIFICATION_SUBJECT_MAX,
  type PortalMessagingSettings,
  type PortalNotificationChannelContract,
  type PortalNotificationItem,
  type PortalNotificationRecipient,
  type PortalNotificationTargetKindContract,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { copyText } from '../../lib/minutes-link.ts';
import { invalidateProjectPortalQueries, isSamePortalOrgEpochContext } from '../../lib/project-portal-admin.ts';
import {
  PORTAL_NOTIFICATION_CHANNELS_ORDER,
  buildStructuredZnsPreviewParams,
  buildZaloMeDeepLink,
  capturePortalNotificationContext,
  defaultPortalNotificationDraft,
  extractPortalReminderItemTitle,
  formatManualZaloClipboardText,
  isPortalNotificationContextCurrent,
  resolvePortalZnsReadiness,
  sanitizeOptionalPortalUrl,
  templateIdForPortalTargetKind,
} from '../../lib/project-portal-notifications.ts';
import { toast } from '../../lib/toast.ts';

export interface PortalNotificationAiDraftSlotArgs {
  projectId: string;
  portalLinkId: string;
  targetKind: PortalNotificationTargetKindContract;
  targetId?: string | null | undefined;
  channel: PortalNotificationChannelContract;
  onApplyDraft: (draft: { subject?: string; bodyText: string; tainted: boolean }) => void;
}

export interface PortalNotificationTargetOption {
  targetKind: PortalNotificationTargetKindContract;
  targetId: string;
  title: string;
}

export interface PortalNotificationComposeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'create' | 'approve';
  projectId: string;
  projectName: string;
  portalLinkId: string;
  portalLabel: string;
  orgName?: string | null | undefined;
  isOrgAdmin?: boolean | undefined;
  initialChannel?: PortalNotificationChannelContract | undefined;
  fixedTarget?: PortalNotificationTargetOption | null | undefined;
  targetOptions?: readonly PortalNotificationTargetOption[] | undefined;
  pendingNotification?: PortalNotificationItem | null | undefined;
  recipients: readonly PortalNotificationRecipient[];
  znsEnabled: boolean;
  settings: PortalMessagingSettings | null;
  aiDraftSlot?: ((args: PortalNotificationAiDraftSlotArgs) => ReactNode) | undefined;
  onSent?: (() => void) | undefined;
}

export function PortalNotificationComposeDialog({
  open,
  onOpenChange,
  mode,
  projectId,
  projectName,
  portalLinkId,
  portalLabel,
  orgName,
  isOrgAdmin = false,
  initialChannel = 'email',
  fixedTarget = null,
  targetOptions = [],
  pendingNotification = null,
  recipients,
  znsEnabled,
  settings,
  aiDraftSlot,
  onSent,
}: PortalNotificationComposeDialogProps) {
  const t = useTranslations('projects.portal.notifications');
  const tc = useTranslations('common');
  const localeRaw = useLocale();
  const locale: 'vi' | 'en' = localeRaw.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const f = useFormat();
  const queryClient = useQueryClient();
  const idPrefix = useId();

  const selectionKey = `${projectId}:${portalLinkId}:${mode}:${pendingNotification?.id ?? fixedTarget?.targetId ?? 'new'}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const mountedRef = useRef(true);
  const tabRefs = useRef<Record<PortalNotificationChannelContract, HTMLButtonElement | null>>({
    email: null,
    zns: null,
    zalo_manual: null,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const emailRecipients = useMemo(
    () => recipients.filter((r) => r.kind === 'email'),
    [recipients],
  );
  const partyRecipients = useMemo(
    () => recipients.filter((r) => r.kind === 'party'),
    [recipients],
  );
  const primaryPartyRecipient = partyRecipients[0] ?? null;

  const [channel, setChannel] = useState<PortalNotificationChannelContract>(initialChannel);
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>(() => {
    if (fixedTarget) return `${fixedTarget.targetKind}:${fixedTarget.targetId}`;
    const first = targetOptions[0];
    return first ? `${first.targetKind}:${first.targetId}` : '';
  });

  const activeTarget = useMemo<PortalNotificationTargetOption | null>(() => {
    if (pendingNotification) {
      const matchedTarget = targetOptions.find(
        (opt) =>
          opt.targetKind === pendingNotification.targetKind &&
          opt.targetId === pendingNotification.targetId,
      );
      return {
        targetKind: pendingNotification.targetKind,
        targetId: pendingNotification.targetId,
        title:
          matchedTarget?.title ??
          extractPortalReminderItemTitle(pendingNotification.subject, projectName) ??
          portalLabel,
      };
    }
    if (fixedTarget) return fixedTarget;
    return (
      targetOptions.find((opt) => `${opt.targetKind}:${opt.targetId}` === selectedTargetKey) ??
      targetOptions[0] ??
      null
    );
  }, [pendingNotification, fixedTarget, targetOptions, selectedTargetKey, portalLabel]);

  const initialDraft = useMemo(() => {
    if (pendingNotification?.subject || pendingNotification?.bodyText) {
      return {
        subject: pendingNotification.subject ?? '',
        bodyText: pendingNotification.bodyText ?? '',
      };
    }
    if (!activeTarget) {
      return { subject: '', bodyText: '' };
    }
    return defaultPortalNotificationDraft({
      targetKind: activeTarget.targetKind,
      projectName,
      portalLabel,
      itemTitle: activeTarget.title,
      locale,
    });
  }, [pendingNotification, activeTarget, projectName, portalLabel, locale]);

  const stagedEmailMaskMatches = useMemo(() => {
    if (mode !== 'approve' || pendingNotification?.channel !== 'email') return [];
    return emailRecipients.filter((r) => r.recipientMasked === pendingNotification.recipientMasked);
  }, [mode, pendingNotification, emailRecipients]);

  const defaultEmailHash = useMemo(() => {
    if (mode === 'approve' && pendingNotification?.channel === 'email') {
      return stagedEmailMaskMatches.length === 1 ? (stagedEmailMaskMatches[0]?.recipientHash ?? '') : '';
    }
    return emailRecipients[0]?.recipientHash ?? '';
  }, [mode, pendingNotification, stagedEmailMaskMatches, emailRecipients]);

  const defaultPartyId = useMemo(
    () => pendingNotification?.partyId ?? primaryPartyRecipient?.partyId ?? '',
    [pendingNotification?.partyId, primaryPartyRecipient?.partyId],
  );

  const [selectedEmailHash, setSelectedEmailHash] = useState<string>(defaultEmailHash);
  const [emailRecipientChanged, setEmailRecipientChanged] = useState(false);
  const [customRecipientEmail, setCustomRecipientEmail] = useState('');
  const [selectedPartyId, setSelectedPartyId] = useState<string>(defaultPartyId);
  const [subject, setSubject] = useState(initialDraft.subject);
  const [bodyText, setBodyText] = useState(initialDraft.bodyText);
  const [tainted, setTainted] = useState(Boolean(pendingNotification?.tainted));
  const [manualPhone, setManualPhone] = useState('');
  const [manualPortalUrl, setManualPortalUrl] = useState('');
  const [manualPortalUrlError, setManualPortalUrlError] = useState<string | null>(null);
  const [copiedManual, setCopiedManual] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [lastError, setLastError] = useState<unknown>(null);
  const submitKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const draftEditedRef = useRef(false);
  const emailSelectionInitializedRef = useRef(Boolean(defaultEmailHash));
  const partySelectionInitializedRef = useRef(Boolean(defaultPartyId));

  useEffect(() => {
    if (!open) return;
    setChannel(initialChannel);
    const nextKey = fixedTarget
      ? `${fixedTarget.targetKind}:${fixedTarget.targetId}`
      : targetOptions[0]
        ? `${targetOptions[0].targetKind}:${targetOptions[0].targetId}`
        : '';
    setSelectedTargetKey(nextKey);
    setSelectedEmailHash(defaultEmailHash);
    emailSelectionInitializedRef.current = Boolean(defaultEmailHash);
    setEmailRecipientChanged(false);
    setCustomRecipientEmail('');
    setSelectedPartyId(defaultPartyId);
    partySelectionInitializedRef.current = Boolean(defaultPartyId);
    setSubject(initialDraft.subject);
    setBodyText(initialDraft.bodyText);
    setTainted(Boolean(pendingNotification?.tainted));
    setManualPhone('');
    setManualPortalUrl('');
    setManualPortalUrlError(null);
    setCopiedManual(false);
    setValidationError(null);
    setLastError(null);
    submitKeyRef.current = null;
    draftEditedRef.current = false;
  }, [open, selectionKey, initialChannel]);

  // Preserve initial default selection ONLY once before any recipient is set (e.g. async initial fetch).
  // Never auto-reselect emailRecipients[0] / partyRecipients[0] after a previously selected contact disappears.
  useEffect(() => {
    if (!open || emailSelectionInitializedRef.current) return;
    if (selectedEmailHash || emailRecipientChanged || customRecipientEmail.trim()) return;
    if (!defaultEmailHash) return;
    emailSelectionInitializedRef.current = true;
    setSelectedEmailHash(defaultEmailHash);
  }, [open, defaultEmailHash, selectedEmailHash, emailRecipientChanged, customRecipientEmail]);

  useEffect(() => {
    if (!open || partySelectionInitializedRef.current) return;
    if (selectedPartyId || !defaultPartyId) return;
    partySelectionInitializedRef.current = true;
    setSelectedPartyId(defaultPartyId);
  }, [open, defaultPartyId, selectedPartyId]);

  const selectedEmailRecipient = useMemo(
    () =>
      selectedEmailHash
        ? (emailRecipients.find((r) => r.recipientHash === selectedEmailHash) ?? null)
        : null,
    [emailRecipients, selectedEmailHash],
  );
  const selectedPartyRecipient = useMemo(
    () =>
      selectedPartyId
        ? (partyRecipients.find((r) => r.partyId === selectedPartyId) ?? null)
        : null,
    [partyRecipients, selectedPartyId],
  );
  const trimmedCustomEmail = isOrgAdmin ? customRecipientEmail.trim() : '';
  const canKeepStagedEmailRecipient =
    mode === 'approve' &&
    pendingNotification?.channel === 'email' &&
    !emailRecipientChanged &&
    !trimmedCustomEmail &&
    !selectedEmailRecipient &&
    stagedEmailMaskMatches.length > 1;
  const isStagedEmailRecipientMissing =
    mode === 'approve' &&
    pendingNotification?.channel === 'email' &&
    !emailRecipientChanged &&
    !selectedEmailRecipient &&
    !canKeepStagedEmailRecipient &&
    emailRecipients.length > 0;
  const isSelectedEmailRecipientMissing =
    !trimmedCustomEmail &&
    ((Boolean(selectedEmailHash) && !selectedEmailRecipient) || isStagedEmailRecipientMissing);
  const hasResolvedEmailRecipient = Boolean(
    selectedEmailRecipient || trimmedCustomEmail || canKeepStagedEmailRecipient,
  );

  const effectiveTargetKind: PortalNotificationTargetKindContract =
    activeTarget?.targetKind ?? 'portal_update';
  const configuredTemplateId = templateIdForPortalTargetKind(settings, effectiveTargetKind);
  const znsReadiness = useMemo(
    () =>
      resolvePortalZnsReadiness({
        znsEnabled,
        canManageSettings: Boolean(settings?.canManage),
        templateId: configuredTemplateId,
        recipient: selectedPartyRecipient,
      }),
    [znsEnabled, settings?.canManage, configuredTemplateId, selectedPartyRecipient],
  );

  const znsPreviewParams = useMemo(
    () =>
      buildStructuredZnsPreviewParams({
        orgName,
        projectName,
        portalLabel,
        itemTitle: activeTarget?.title ?? portalLabel,
        targetKind: effectiveTargetKind,
      }),
    [orgName, projectName, portalLabel, activeTarget?.title, effectiveTargetKind],
  );

  const invalidateAfterSend = (ctx: ReturnType<typeof capturePortalNotificationContext> | undefined) => {
    invalidateProjectPortalQueries(
      queryClient,
      [
        orpc.projects.portal.notifications.list.key(),
        orpc.projects.portal.notifications.recipients.key(),
        orpc.projects.portal.messagingSettings.get.key(),
      ],
      ctx,
    );
  };

  const createAndSendMutation = useMutation(
    orpc.projects.portal.notifications.createAndSend.mutationOptions({
      onMutate: () => {
        setLastError(null);
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (res, vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) {
          return;
        }
        submitKeyRef.current = null;
        invalidateAfterSend(ctx);
        if (res.suppressed) {
          toast(t('toastSuppressed'), 'error');
        } else if (vars.channel === 'zalo_manual') {
          toast(t('toastManualLogged'), 'success');
        } else if (res.queuedZns) {
          toast(t('toastZnsQueued'), 'success');
        } else {
          toast(t('toastEmailQueued'), 'success');
        }
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        onSent?.();
        onOpenChange(false);
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setLastError(err);
      },
    }),
  );

  const approveSendMutation = useMutation(
    orpc.projects.portal.notifications.approveSend.mutationOptions({
      onMutate: () => {
        setLastError(null);
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (res, vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) {
          return;
        }
        submitKeyRef.current = null;
        invalidateAfterSend(ctx);
        if (res.suppressed) {
          toast(t('toastSuppressed'), 'error');
        } else if (vars.channel === 'zalo_manual') {
          toast(t('toastManualLogged'), 'success');
        } else if (res.queuedZns) {
          toast(t('toastZnsQueued'), 'success');
        } else {
          toast(t('toastEmailQueued'), 'success');
        }
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        onSent?.();
        onOpenChange(false);
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setLastError(err);
      },
    }),
  );

  const isSubmitting = createAndSendMutation.isPending || approveSendMutation.isPending;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % PORTAL_NOTIFICATION_CHANNELS_ORDER.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex =
        (currentIndex - 1 + PORTAL_NOTIFICATION_CHANNELS_ORDER.length) %
        PORTAL_NOTIFICATION_CHANNELS_ORDER.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = PORTAL_NOTIFICATION_CHANNELS_ORDER.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextChannel = PORTAL_NOTIFICATION_CHANNELS_ORDER[nextIndex];
    if (!nextChannel) return;
    setChannel(nextChannel);
    tabRefs.current[nextChannel]?.focus();
  };

  const handleTargetSelectionChange = (nextKey: string) => {
    setSelectedTargetKey(nextKey);
    if (draftEditedRef.current) return;
    const found = targetOptions.find((opt) => `${opt.targetKind}:${opt.targetId}` === nextKey);
    if (found) {
      const nextDraft = defaultPortalNotificationDraft({
        targetKind: found.targetKind,
        projectName,
        portalLabel,
        itemTitle: found.title,
        locale,
      });
      setSubject(nextDraft.subject);
      setBodyText(nextDraft.bodyText);
      setTainted(false);
    }
  };

  const handleCopyAndOpenZalo = async () => {
    setManualPortalUrlError(null);
    const trimmedUrl = manualPortalUrl.trim();
    if (trimmedUrl && !sanitizeOptionalPortalUrl(trimmedUrl)) {
      setManualPortalUrlError(t('compose.invalidPortalUrl'));
      return;
    }
    const clipboardPayload = formatManualZaloClipboardText({
      subject: subject.trim() || undefined,
      bodyText: bodyText.trim() || initialDraft.bodyText,
      optionalPortalUrl: trimmedUrl || undefined,
    });
    const deepLink = buildZaloMeDeepLink(manualPhone) ?? 'https://chat.zalo.me';
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(deepLink, '_blank', 'noopener,noreferrer');
    }
    const ok = await copyText(clipboardPayload, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (ok) {
      setCopiedManual(true);
      toast(t('compose.manualCopiedToast'), 'success');
    } else {
      toast(t('compose.manualCopyFailedToast'), 'error');
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);
    if (!activeTarget) {
      setValidationError(t('compose.targetRequiredError'));
      return;
    }

    if (channel === 'zns' && !znsReadiness.ready) {
      setValidationError(
        znsReadiness.reason ? t(`znsDisabledReasons.${znsReadiness.reason}`) : t('znsDisabledReasons.zns_off'),
      );
      return;
    }

    const trimmedEmail = trimmedCustomEmail;
    if (channel === 'email') {
      if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        setValidationError(t('compose.invalidEmailError'));
        return;
      }
      if (isSelectedEmailRecipientMissing) {
        setValidationError(t('compose.emailRecipientMissingWarning'));
        return;
      }
      if (!selectedEmailRecipient && !trimmedEmail && !canKeepStagedEmailRecipient) {
        setValidationError(t('compose.emailRecipientRequiredError'));
        return;
      }
      if (!subject.trim() || !bodyText.trim()) {
        setValidationError(t('compose.subjectBodyRequiredError'));
        return;
      }
    }

    if (channel === 'zalo_manual' && !bodyText.trim()) {
      setValidationError(t('compose.bodyRequiredError'));
      return;
    }

    // ADR-0062: Never include manualPortalUrl or raw capability tokens in persisted server payloads.
    const cleanSubject = channel === 'zns' ? undefined : subject.trim() || undefined;
    const cleanBody = channel === 'zns' ? undefined : bodyText.trim() || undefined;
    const preserveStagedEmailRecipient =
      mode === 'approve' &&
      pendingNotification?.channel === 'email' &&
      !emailRecipientChanged &&
      !trimmedEmail &&
      Boolean(selectedEmailRecipient || canKeepStagedEmailRecipient);
    const recipientPayload =
      channel === 'email'
        ? trimmedEmail
          ? { recipientEmail: trimmedEmail }
          : preserveStagedEmailRecipient
            ? {}
            : selectedEmailRecipient
              ? { recipientHash: selectedEmailRecipient.recipientHash }
              : {}
        : channel === 'zns'
          ? selectedPartyRecipient?.partyId
            ? { partyId: selectedPartyRecipient.partyId }
            : {}
          : selectedPartyRecipient?.partyId
            ? { partyId: selectedPartyRecipient.partyId }
            : selectedEmailRecipient
              ? { recipientHash: selectedEmailRecipient.recipientHash }
              : {};

    const payloadSignature = JSON.stringify({
      mode,
      notificationId: pendingNotification?.id ?? null,
      targetKind: activeTarget.targetKind,
      targetId: activeTarget.targetId,
      channel,
      recipientPayload,
      cleanSubject: cleanSubject ?? null,
      cleanBody: cleanBody ?? null,
      tainted: channel === 'zns' ? false : tainted,
    });
    if (submitKeyRef.current?.signature !== payloadSignature) {
      submitKeyRef.current = { signature: payloadSignature, key: crypto.randomUUID() };
    }
    const idempotencyKey = submitKeyRef.current.key;

    if (mode === 'approve' && pendingNotification) {
      approveSendMutation.mutate({
        projectId,
        notificationId: pendingNotification.id,
        channel,
        ...recipientPayload,
        ...(cleanSubject ? { subject: cleanSubject } : {}),
        ...(cleanBody ? { bodyText: cleanBody } : {}),
        locale,
        tainted: channel === 'zns' ? false : tainted,
        idempotencyKey,
      });
      return;
    }

    createAndSendMutation.mutate({
      projectId,
      portalLinkId,
      targetKind: activeTarget.targetKind,
      targetId: activeTarget.targetId,
      channel,
      ...recipientPayload,
      ...(cleanSubject ? { subject: cleanSubject } : {}),
      ...(cleanBody ? { bodyText: cleanBody } : {}),
      locale,
      tainted: channel === 'zns' ? false : tainted,
      idempotencyKey,
    });
  };

  const tabPanelId = `${idPrefix}-panel-${channel}`;
  const manualDeepLink = buildZaloMeDeepLink(manualPhone);
  const canSubmit =
    !isSubmitting &&
    Boolean(activeTarget) &&
    (channel !== 'zns' || znsReadiness.ready) &&
    (channel !== 'email' || (!isSelectedEmailRecipientMissing && hasResolvedEmailRecipient));

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && isSubmitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        data-testid="portal-notification-compose-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'approve' ? t('compose.approveTitle') : t('compose.createTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'approve' ? t('compose.approveDesc') : t('compose.createDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'create' && !fixedTarget && targetOptions.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-target`}>{t('compose.targetLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-target`}
                data-testid="portal-notify-target-select"
                value={selectedTargetKey}
                onChange={(e) => handleTargetSelectionChange(e.target.value)}
                className="w-full [&>select]:min-h-11"
              >
                {targetOptions.map((opt) => (
                  <NativeSelectOption
                    key={`${opt.targetKind}:${opt.targetId}`}
                    value={`${opt.targetKind}:${opt.targetId}`}
                  >
                    {`${t(`targetKinds.${opt.targetKind}`)} - ${opt.title}`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {activeTarget && (mode === 'approve' || fixedTarget) && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
              <Badge variant="outline">{t(`targetKinds.${activeTarget.targetKind}`)}</Badge>
              <span className="font-medium text-foreground break-words">{activeTarget.title}</span>
            </div>
          )}

          <div className="space-y-2">
            <div
              role="tablist"
              aria-label={t('compose.channelTabsAria')}
              className="grid grid-cols-3 gap-1.5 rounded-lg border border-border bg-muted/40 p-1"
              data-testid="portal-notify-channel-tablist"
            >
              {PORTAL_NOTIFICATION_CHANNELS_ORDER.map((ch, idx) => {
                const selected = channel === ch;
                return (
                  <button
                    key={ch}
                    ref={(el) => {
                      tabRefs.current[ch] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`${idPrefix}-tab-${ch}`}
                    aria-selected={selected}
                    aria-controls={selected ? tabPanelId : undefined}
                    tabIndex={selected ? 0 : -1}
                    data-testid={`portal-notify-channel-tab-${ch}`}
                    onClick={() => {
                      setChannel(ch);
                      setValidationError(null);
                    }}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    className={`min-h-11 rounded-md px-2.5 py-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                      selected
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t(`channels.${ch}`)}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            role="tabpanel"
            id={tabPanelId}
            aria-labelledby={`${idPrefix}-tab-${channel}`}
            className="space-y-4"
            data-testid={`portal-notify-tabpanel-${channel}`}
          >
            {channel === 'email' && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-email-recipient`}>{t('compose.emailRecipientLabel')}</Label>
                  {emailRecipients.length > 0 ? (
                    <NativeSelect
                      id={`${idPrefix}-email-recipient`}
                      data-testid="portal-notify-email-recipient-select"
                      value={selectedEmailRecipient?.recipientHash ?? ''}
                      aria-invalid={isSelectedEmailRecipientMissing ? 'true' : undefined}
                      aria-describedby={
                        isSelectedEmailRecipientMissing
                          ? `${idPrefix}-email-recipient-missing-alert`
                          : undefined
                      }
                      onChange={(e) => {
                        emailSelectionInitializedRef.current = true;
                        setSelectedEmailHash(e.target.value);
                        setEmailRecipientChanged(true);
                        setCustomRecipientEmail('');
                        setValidationError(null);
                      }}
                      className="w-full [&>select]:min-h-11"
                    >
                      {!selectedEmailRecipient && (
                        <NativeSelectOption value="" disabled={!canKeepStagedEmailRecipient}>
                          {canKeepStagedEmailRecipient && pendingNotification?.recipientMasked
                            ? t('compose.keepStagedEmailOption', {
                                recipient: pendingNotification.recipientMasked,
                              })
                            : t('compose.emailRecipientPlaceholder')}
                        </NativeSelectOption>
                      )}
                      {emailRecipients.map((r) => (
                        <NativeSelectOption key={r.recipientHash} value={r.recipientHash}>
                          {r.partyName ? `${r.partyName} (${r.recipientMasked})` : r.recipientMasked}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : (
                    <p className="text-xs text-muted-foreground" data-testid="portal-notify-no-email-recipients">
                      {t('compose.noEmailRecipientsHint')}
                    </p>
                  )}
                  {isSelectedEmailRecipientMissing && (
                    <Alert
                      variant="destructive"
                      id={`${idPrefix}-email-recipient-missing-alert`}
                      aria-live="assertive"
                      data-testid="portal-notify-email-recipient-missing-alert"
                    >
                      <AlertDescription>
                        {t('compose.emailRecipientMissingWarning')}
                      </AlertDescription>
                    </Alert>
                  )}
                  {selectedEmailRecipient && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>
                        {t('compose.cooldownStatus', {
                          used: selectedEmailRecipient.cooldownUsed,
                          limit: selectedEmailRecipient.cooldownLimit,
                        })}
                      </span>
                      {selectedEmailRecipient.suppressed && (
                        <Badge variant="destructive" data-testid="portal-notify-recipient-suppressed">
                          {t('compose.emailSuppressedBadge')}
                        </Badge>
                      )}
                    </div>
                  )}
                </div>

                {isOrgAdmin && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-custom-email`}>{t('compose.customEmailLabel')}</Label>
                    <Input
                      id={`${idPrefix}-custom-email`}
                      type="email"
                      data-testid="portal-notify-custom-email-input"
                      value={customRecipientEmail}
                      placeholder={t('compose.customEmailPlaceholder')}
                      onChange={(e) => {
                        setCustomRecipientEmail(e.target.value);
                        if (validationError) setValidationError(null);
                      }}
                      className="min-h-11"
                    />
                  </div>
                )}

                {aiDraftSlot && (
                  <div data-testid="portal-notify-ai-draft-slot">
                    {aiDraftSlot({
                      projectId,
                      portalLinkId,
                      targetKind: effectiveTargetKind,
                      targetId: activeTarget?.targetId ?? null,
                      channel: 'email',
                      onApplyDraft: (draft) => {
                        draftEditedRef.current = true;
                        if (draft.subject !== undefined) setSubject(draft.subject);
                        setBodyText(draft.bodyText);
                        setTainted(draft.tainted);
                      },
                    })}
                  </div>
                )}

                {tainted && (
                  <div className="flex flex-wrap items-center gap-2" data-testid="portal-notify-tainted-badge">
                    <Badge variant="proposal">{t('compose.aiDraftBadge')}</Badge>
                    <span className="text-xs text-muted-foreground">{t('compose.aiDraftReviewHint')}</span>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-subject`}>{t('compose.subjectLabel')}</Label>
                  <Input
                    id={`${idPrefix}-subject`}
                    data-testid="portal-notify-subject-input"
                    value={subject}
                    maxLength={PORTAL_NOTIFICATION_SUBJECT_MAX}
                    onChange={(e) => {
                      draftEditedRef.current = true;
                      setSubject(e.target.value);
                    }}
                    className="min-h-11"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-body`}>{t('compose.bodyLabel')}</Label>
                  <Textarea
                    id={`${idPrefix}-body`}
                    data-testid="portal-notify-body-input"
                    rows={5}
                    value={bodyText}
                    maxLength={PORTAL_NOTIFICATION_BODY_MAX}
                    onChange={(e) => {
                      draftEditedRef.current = true;
                      setBodyText(e.target.value);
                    }}
                  />
                </div>

                {(trimmedCustomEmail || selectedEmailRecipient || canKeepStagedEmailRecipient) && (
                  <p className="text-xs text-muted-foreground" data-testid="portal-notify-resolved-email-recipient">
                    {t('compose.resolvedEmailRecipient', {
                      recipient:
                        trimmedCustomEmail ||
                        (mode === 'approve' && pendingNotification?.channel === 'email' && !emailRecipientChanged
                          ? pendingNotification.recipientMasked
                          : selectedEmailRecipient?.recipientMasked) ||
                        '',
                    })}
                  </p>
                )}
              </div>
            )}

            {channel === 'zns' && (
              <div className="space-y-3">
                <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {t('compose.znsRecipientHeading')}
                    </span>
                    {selectedPartyRecipient?.znsConsent ? (
                      <Badge
                        variant={
                          selectedPartyRecipient.znsConsent.proven
                            ? 'success'
                            : selectedPartyRecipient.znsConsent.revoked
                              ? 'destructive'
                              : 'warning'
                        }
                        data-testid="portal-notify-zns-consent-badge"
                      >
                        {selectedPartyRecipient.znsConsent.proven
                          ? t('consent.provenBadge')
                          : selectedPartyRecipient.znsConsent.revoked
                            ? t('consent.revokedBadge')
                            : !selectedPartyRecipient.znsConsent.validPhone
                              ? t('consent.invalidPhoneBadge')
                              : t('consent.missingBadge')}
                      </Badge>
                    ) : (
                      <Badge variant="secondary" data-testid="portal-notify-zns-consent-badge">
                        {t('consent.noPartyBadge')}
                      </Badge>
                    )}
                  </div>
                  {selectedPartyRecipient ? (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p className="font-medium text-foreground">
                        {selectedPartyRecipient.partyName ?? t('unknownRecipient')} ({selectedPartyRecipient.recipientMasked})
                      </p>
                      <p>
                        {t('compose.cooldownStatus', {
                          used: selectedPartyRecipient.cooldownUsed,
                          limit: selectedPartyRecipient.cooldownLimit,
                        })}
                      </p>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">{t('compose.znsNoPartyHint')}</p>
                  )}
                </div>

                {!znsReadiness.ready && znsReadiness.reason && (
                  <Alert data-testid="portal-notify-zns-blocked-alert">
                    <AlertDescription>
                      {t(`znsDisabledReasons.${znsReadiness.reason}`)}
                    </AlertDescription>
                  </Alert>
                )}

                <div
                  className="space-y-2 rounded-lg border border-border bg-card p-3"
                  data-testid="portal-notify-zns-preview"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-medium text-foreground">
                      {t('compose.znsStructuredPreviewTitle')}
                    </p>
                    {configuredTemplateId && (
                      <Badge variant="outline" className="font-mono text-xs">
                        {t('compose.znsTemplateIdBadge', { id: configuredTemplateId })}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('compose.znsStructuredPreviewHint')}
                  </p>
                  <dl className="grid gap-1.5 text-xs sm:grid-cols-2">
                    {znsPreviewParams.map((param) => (
                      <div
                        key={param.key}
                        className="rounded-md border border-border bg-muted/25 px-2.5 py-1.5"
                      >
                        <dt className="font-mono text-xs text-muted-foreground">{param.key}</dt>
                        <dd className="mt-0.5 break-words font-medium text-foreground">{param.value}</dd>
                      </div>
                    ))}
                  </dl>
                  {settings?.znsUnitCostVnd && (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('compose.znsEstimatedCost', {
                        cost: f.money(settings.znsUnitCostVnd, 'VND'),
                        remaining: f.money(settings.monthlyRemainingVnd ?? '0', 'VND'),
                      })}
                    </p>
                  )}
                </div>

                {aiDraftSlot && (
                  <div data-testid="portal-notify-ai-draft-slot">
                    {aiDraftSlot({
                      projectId,
                      portalLinkId,
                      targetKind: effectiveTargetKind,
                      targetId: activeTarget?.targetId ?? null,
                      channel: 'zns',
                      onApplyDraft: () => undefined,
                    })}
                  </div>
                )}
              </div>
            )}

            {channel === 'zalo_manual' && (
              <div className="space-y-3">
                <Alert>
                  <AlertDescription>{t('compose.manualZaloPrivacyNotice')}</AlertDescription>
                </Alert>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-manual-phone`}>{t('compose.manualPhoneLabel')}</Label>
                    <Input
                      id={`${idPrefix}-manual-phone`}
                      type="tel"
                      inputMode="tel"
                      data-testid="portal-notify-manual-phone-input"
                      value={manualPhone}
                      placeholder={t('compose.manualPhonePlaceholder')}
                      onChange={(e) => setManualPhone(e.target.value)}
                      className="min-h-11"
                    />
                    {manualDeepLink && (
                      <p className="text-xs text-muted-foreground font-mono" data-testid="portal-notify-zalo-deeplink-preview">
                        {manualDeepLink}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-manual-portal-url`}>
                      {t('compose.manualPortalUrlLabel')}
                    </Label>
                    <Input
                      id={`${idPrefix}-manual-portal-url`}
                      type="url"
                      data-testid="portal-notify-manual-url-input"
                      value={manualPortalUrl}
                      placeholder={t('compose.manualPortalUrlPlaceholder')}
                      aria-invalid={manualPortalUrlError ? 'true' : undefined}
                      onChange={(e) => {
                        setManualPortalUrl(e.target.value);
                        if (manualPortalUrlError) setManualPortalUrlError(null);
                      }}
                      className="min-h-11"
                    />
                    {manualPortalUrlError ? (
                      <p className="text-xs text-destructive" role="alert">
                        {manualPortalUrlError}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t('compose.manualPortalUrlHint')}
                      </p>
                    )}
                  </div>
                </div>

                {aiDraftSlot && (
                  <div data-testid="portal-notify-ai-draft-slot">
                    {aiDraftSlot({
                      projectId,
                      portalLinkId,
                      targetKind: effectiveTargetKind,
                      targetId: activeTarget?.targetId ?? null,
                      channel: 'zalo_manual',
                      onApplyDraft: (draft) => {
                        draftEditedRef.current = true;
                        if (draft.subject !== undefined) setSubject(draft.subject);
                        setBodyText(draft.bodyText);
                        setTainted(draft.tainted);
                      },
                    })}
                  </div>
                )}

                {tainted && (
                  <div className="flex flex-wrap items-center gap-2" data-testid="portal-notify-tainted-badge">
                    <Badge variant="proposal">{t('compose.aiDraftBadge')}</Badge>
                    <span className="text-xs text-muted-foreground">{t('compose.aiDraftReviewHint')}</span>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-manual-body`}>{t('compose.bodyLabel')}</Label>
                  <Textarea
                    id={`${idPrefix}-manual-body`}
                    data-testid="portal-notify-manual-body-input"
                    rows={5}
                    value={bodyText}
                    maxLength={PORTAL_NOTIFICATION_BODY_MAX}
                    onChange={(e) => {
                      draftEditedRef.current = true;
                      setBodyText(e.target.value);
                    }}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    data-testid="portal-notify-copy-open-zalo-btn"
                    onClick={() => void handleCopyAndOpenZalo()}
                  >
                    <ProjectIcon name={copiedManual ? 'check' : 'externalLink'} className="mr-1.5 size-4" />
                    {copiedManual ? t('compose.manualCopiedBtn') : t('compose.copyAndOpenZaloBtn')}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {validationError && <ErrorText>{validationError}</ErrorText>}
          {Boolean(lastError) && <ErrorText>{errorMessage(lastError)}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isSubmitting}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              data-testid="portal-notify-submit-btn"
              loading={isSubmitting}
              disabled={!canSubmit}
            >
              {channel === 'zalo_manual'
                ? t('compose.logManualSentBtn')
                : channel === 'zns'
                  ? t('compose.sendZnsBtn')
                  : t('compose.sendEmailBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
