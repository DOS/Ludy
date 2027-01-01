// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Client Portal tab ("Cổng khách hàng" / "Client Portal", #5893 Slice 1, #5894 Slice 2, ADR-0062).
// Allows project writers to manage capability links, email OTP allowlists, per-task allowlists,
// client-facing status updates (with optional Vy AI draft, explicit human publish), and tainted client feedback replies.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_BRAND_NAME_MAX,
  PROJECT_PORTAL_EMAILS_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT,
  PROJECT_PORTAL_EXPIRY_DAYS_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_MIN,
  PROJECT_PORTAL_FEEDBACK_BODY_MAX,
  PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX,
  PROJECT_PORTAL_LABEL_MAX,
  PROJECT_PORTAL_TASK_SUMMARY_MAX,
  PROJECT_PORTAL_TASK_TITLE_MAX,
  PROJECT_PORTAL_UPDATE_BODY_MAX,
  PROJECT_PORTAL_UPDATE_TITLE_MAX,
  vietnamToday,
  type NotebookSummary,
  type ProjectBillingMode,
  type ProjectPortalAiState,
  type ProjectPortalCsatListResult,
  type ProjectPortalFeedbackItem,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalPaymentBankOptionsResult,
  type ProjectPortalTaskItem,
  type ProjectStatus,
  type ProjectTaskCard,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { ConfirmDialog } from './confirm-dialog.tsx';
import { notesInstalled } from './notes-panel.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { ProjectIntakeFormsDialog } from './project-intake-forms-dialog.tsx';
import { ProjectNativeShareButton } from './projects/project-native-share-button.tsx';
import { PortalFeedbackVyReplyBar } from './projects/portal-feedback-vy-reply-bar.tsx';
import { PortalNotificationVyBar } from './projects/portal-notification-vy-bar.tsx';
import { ProjectPortalCsatPanel } from './projects/project-portal-csat-panel.tsx';
import { ProjectPortalDocumentRequestsPanel } from './projects/project-portal-document-requests-panel.tsx';
import { ProjectPortalFeedbackDigestCard } from './projects/project-portal-feedback-digest-card.tsx';
import type { PortalNotificationAiDraftSlotArgs } from './projects/portal-notification-compose-dialog.tsx';
import type { PortalNotificationComposeTrigger } from './projects/portal-notifications-panel.tsx';
import { Empty, ErrorText, ListSkeleton, fieldControl, fieldErrorId, fieldHintId } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { copyText } from '../lib/minutes-link.ts';
import {
  PORTAL_BRAND_DEFAULT_ACCENT,
  PORTAL_BRAND_LOGO_ACCEPT_TYPES,
  PORTAL_BRAND_MIN_CONTRAST,
  isPortalBrandAccentLowContrast,
  isSafePortalBrandLogo,
  normalizePortalBrandAccent,
  parsePortalAllowedEmailsText,
  portalBrandAccentContrast,
  portalBrandAccentStyle,
  portalShareUrl,
  readPortalLogoFileAsDataUrl,
} from '../lib/project-portal.ts';
import {
  capturePortalOrgEpochContext,
  invalidateProjectPortalQueries,
  isSamePortalOrgEpochContext,
  type PortalOrgEpochContext,
} from '../lib/project-portal-admin.ts';
import { notifyProjectViewSelect } from '../lib/project-nav-prefs.ts';
import { toast } from '../lib/toast.ts';

const LazyPortalNotificationsPanel = lazy(() =>
  import('./projects/portal-notifications-panel.tsx').then((m) => ({
    default: m.PortalNotificationsPanel,
  })),
);

export type AdminPortalFeedbackFilter = 'all' | 'unreplied' | 'changes_requested' | 'resolved';

const ADMIN_FEEDBACK_FILTERS: readonly AdminPortalFeedbackFilter[] = [
  'all',
  'unreplied',
  'changes_requested',
  'resolved',
];

export interface PortalFeedbackReplyAssistSlotArgs {
  feedback: ProjectPortalFeedbackItem;
  portalLinkId: string;
  projectId: string;
  onInsertDraft: (draft: string) => void;
}

function linkStateVariant(state: ProjectPortalLinkItem['state']): 'default' | 'secondary' | 'destructive' {
  if (state === 'live') return 'default';
  if (state === 'revoked') return 'destructive';
  return 'secondary';
}

function feedbackVerdictVariant(verdict: ProjectPortalFeedbackVerdict): 'success' | 'warning' | 'outline' {
  if (verdict === 'approved') return 'success';
  if (verdict === 'changes_requested') return 'warning';
  return 'outline';
}

export function ProjectPortalPanelView({
  projectId,
  projectName,
  orgName,
  projectStatus,
  slug,
  data,
  isPending,
  error,
  tasks,
  onRefresh,
  onOpenTask,
  renderFeedbackReplyAssist,
  renderNotificationAiDraft,
  initialCreateOpen = false,
  initialCreateEmailError = null,
  initialAllowedEmailsError = null,
  initialFeedbackFilter = 'all',
  initialResolvingFeedbackId = null,
  sharedNotebooks,
  notesAvailable = false,
  isOrgAdmin = false,
  projectBillingMode = null,
  projectVisibility = 'org',
  paymentBankOptions,
  initialCsatData,
}: {
  projectId: string;
  projectName?: string | undefined;
  orgName?: string | undefined;
  projectStatus: ProjectStatus;
  slug?: string | undefined;
  data: ProjectPortalLinkListResult | undefined;
  isPending: boolean;
  error: unknown;
  tasks: readonly ProjectTaskCard[];
  onRefresh?: () => void;
  onOpenTask?: ((taskId: string) => void) | undefined;
  renderFeedbackReplyAssist?: ((args: PortalFeedbackReplyAssistSlotArgs) => ReactNode) | undefined;
  renderNotificationAiDraft?: ((args: PortalNotificationAiDraftSlotArgs) => ReactNode) | undefined;
  initialCreateOpen?: boolean | undefined;
  initialCreateEmailError?: string | null | undefined;
  initialAllowedEmailsError?: string | null | undefined;
  initialFeedbackFilter?: AdminPortalFeedbackFilter | undefined;
  initialResolvingFeedbackId?: string | null | undefined;
  sharedNotebooks?: readonly NotebookSummary[] | undefined;
  notesAvailable?: boolean | undefined;
  isOrgAdmin?: boolean | undefined;
  projectBillingMode?: ProjectBillingMode | null | undefined;
  projectVisibility?: ProjectVisibility | undefined;
  paymentBankOptions?: ProjectPortalPaymentBankOptionsResult | undefined;
  initialCsatData?: ProjectPortalCsatListResult | undefined;
}) {
  const t = useTranslations('projects.portal.admin');
  const tPublic = useTranslations('projects.portal.public');
  const tc = useTranslations('common');
  const tStatus = useTranslations('tasks.status');
  const locale = useLocale();
  const f = useFormat();
  const queryClient = useQueryClient();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(initialCreateOpen);
  const [intakeDialogOpen, setIntakeDialogOpen] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newExpiryDays, setNewExpiryDays] = useState(String(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT));
  const [newShowDueDate, setNewShowDueDate] = useState(true);
  const [newAllowFeedback, setNewAllowFeedback] = useState(false);
  const [newShowPaymentStrip, setNewShowPaymentStrip] = useState(false);
  const [newPaymentBankAccountId, setNewPaymentBankAccountId] = useState('');
  const [newShowRetainerStatement, setNewShowRetainerStatement] = useState(false);
  const [newAllowHandoverCsat, setNewAllowHandoverCsat] = useState(false);
  const [newShowWarrantyCard, setNewShowWarrantyCard] = useState(false);
  const [newAllowDefectIntake, setNewAllowDefectIntake] = useState(false);
  const [newAllowedEmailsText, setNewAllowedEmailsText] = useState('');
  const [newWikiNotebookId, setNewWikiNotebookId] = useState('');
  const [createEmailError, setCreateEmailError] = useState<string | null>(initialCreateEmailError);
  const [wikiNotebookDraft, setWikiNotebookDraft] = useState(
    () => data?.links[0]?.wikiNotebookId ?? '',
  );
  const [paymentStripDraft, setPaymentStripDraft] = useState(
    () => Boolean(data?.links[0]?.showPaymentStrip),
  );
  const [paymentBankDraft, setPaymentBankDraft] = useState(
    () => data?.links[0]?.paymentBankAccountId ?? '',
  );

  const [allowedEmailsDraft, setAllowedEmailsDraft] = useState('');
  const [allowedEmailsError, setAllowedEmailsError] = useState<string | null>(initialAllowedEmailsError);

  const [brandNameOverride, setBrandNameOverride] = useState<string | undefined>(undefined);
  const [brandAccentOverride, setBrandAccentOverride] = useState<string | undefined>(undefined);
  const [brandLogoOverride, setBrandLogoOverride] = useState<string | null | undefined>(undefined);
  const [brandHideFooterOverride, setBrandHideFooterOverride] = useState<boolean | undefined>(undefined);
  const [brandLogoError, setBrandLogoError] = useState<string | null>(null);
  const [brandLogoReading, setBrandLogoReading] = useState(false);
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);

  const [tokenDialog, setTokenDialog] = useState<{ label: string; url: string; rotated: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  const tokenFieldRef = useRef<HTMLInputElement | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<ProjectPortalLinkItem | null>(null);
  const [rotateTarget, setRotateTarget] = useState<ProjectPortalLinkItem | null>(null);
  // The draft the person is about to publish, as they last saw it (#7195): the dialog shows the exact customer text, and the publish names the version it showed.
  const [publishTarget, setPublishTarget] = useState<{ id: string; title: string; bodyMd: string; updatedAt: string } | null>(null);

  const [addTaskId, setAddTaskId] = useState('');
  const [addClientTitle, setAddClientTitle] = useState('');
  const [addClientSummary, setAddClientSummary] = useState('');
  const [addApprovalRequired, setAddApprovalRequired] = useState(false);

  const [editingPortalTask, setEditingPortalTask] = useState<ProjectPortalTaskItem | null>(null);
  const [editClientTitle, setEditClientTitle] = useState('');
  const [editClientSummary, setEditClientSummary] = useState('');
  const [editApprovalRequired, setEditApprovalRequired] = useState(false);

  const [editingUpdateId, setEditingUpdateId] = useState<string | null>(null);
  const [updateTitle, setUpdateTitle] = useState('');
  const [updateBody, setUpdateBody] = useState('');
  const [updateAiAssisted, setUpdateAiAssisted] = useState(false);
  const [vyNoticeState, setVyNoticeState] = useState<Exclude<ProjectPortalAiState, 'used'> | null>(null);
  const [lastPublishedUpdate, setLastPublishedUpdate] = useState<{ id: string; title: string } | null>(null);
  const [notificationComposeRequest, setNotificationComposeRequest] =
    useState<PortalNotificationComposeTrigger | null>(null);
  const composeNonceRef = useRef(0);

  const [feedbackFilter, setFeedbackFilter] = useState<AdminPortalFeedbackFilter>(initialFeedbackFilter);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [pendingReplyOverwrite, setPendingReplyOverwrite] = useState<{
    feedbackId: string;
    draftReply: string;
  } | null>(null);
  const [resolvingFeedbackId, setResolvingFeedbackId] = useState<string | null>(initialResolvingFeedbackId);
  const [resolutionNoteDrafts, setResolutionNoteDrafts] = useState<Record<string, string>>({});
  const [resolvingIds, setResolvingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reopeningIds, setReopeningIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sharingFeedbackIds, setSharingFeedbackIds] = useState<ReadonlySet<string>>(() => new Set());
  const [convertingFeedbackIds, setConvertingFeedbackIds] = useState<ReadonlySet<string>>(() => new Set());

  const links = data?.links ?? [];
  // Tasks that came from a meeting: shown to the client only under a title written for the client, so the forms say so instead of showing the task's own title (#6123).
  const clientTitleRequired = new Set(data?.clientTitleRequiredTaskIds ?? []);
  const activeLink = useMemo(
    () => links.find((l) => l.id === selectedLinkId) ?? links[0] ?? null,
    [links, selectedLinkId],
  );
  const activeLinkIdRef = useRef<string | null>(activeLink?.id ?? null);
  activeLinkIdRef.current = activeLink?.id ?? null;
  const canWrite = Boolean(data?.canWrite) && projectStatus !== 'archived';
  const canManageProject = Boolean(data?.canManage) && projectStatus !== 'archived';

  const allowedEmailsKey = (activeLink?.allowedEmails ?? []).join('\n');
  const brandSyncKey = `${activeLink?.brand?.name ?? ''}|${activeLink?.brand?.accent ?? ''}|${activeLink?.brand?.logo ?? ''}|${String(activeLink?.brand?.hideCrove ?? false)}`;

  const brandNameDraft = brandNameOverride ?? activeLink?.brand?.name ?? '';
  const brandAccentDraft = brandAccentOverride ?? activeLink?.brand?.accent ?? '';
  const brandLogoDraft =
    brandLogoOverride === undefined ? (activeLink?.brand?.logo ?? null) : brandLogoOverride;
  const brandHideFooterDraft = brandHideFooterOverride ?? Boolean(activeLink?.brand?.hideCrove);

  useEffect(() => {
    setAllowedEmailsDraft(allowedEmailsKey);
    setAllowedEmailsError(null);
  }, [activeLink?.id, allowedEmailsKey]);

  useEffect(() => {
    setWikiNotebookDraft(activeLink?.wikiNotebookId ?? '');
  }, [activeLink?.id, activeLink?.wikiNotebookId]);

  useEffect(() => {
    setPaymentStripDraft(Boolean(activeLink?.showPaymentStrip));
    setPaymentBankDraft(activeLink?.paymentBankAccountId ?? '');
  }, [activeLink?.id, activeLink?.showPaymentStrip, activeLink?.paymentBankAccountId]);

  useEffect(() => {
    setBrandNameOverride(undefined);
    setBrandAccentOverride(undefined);
    setBrandLogoOverride(undefined);
    setBrandHideFooterOverride(undefined);
    setBrandLogoError(null);
  }, [activeLink?.id, brandSyncKey]);

  useEffect(() => {
    setEditingUpdateId(null);
    setUpdateTitle('');
    setUpdateBody('');
    setUpdateAiAssisted(false);
    setVyNoticeState(null);
    setLastPublishedUpdate(null);
    setNotificationComposeRequest(null);
    setResolvingFeedbackId(initialResolvingFeedbackId);
    setPendingReplyOverwrite(null);
  }, [activeLink?.id]);

  const invalidate = (ctx?: PortalOrgEpochContext) => {
    const didInvalidate = invalidateProjectPortalQueries(
      queryClient,
      [orpc.projects.portal.linkList.queryOptions({ input: { projectId } }).queryKey],
      ctx,
    );
    if (didInvalidate) {
      onRefresh?.();
    }
  };

  const createLink = useMutation(
    orpc.projects.portal.linkCreate.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setSelectedLinkId(res.link.id);
        setCreateOpen(false);
        setNewLabel('');
        setNewExpiryDays(String(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT));
        setNewShowDueDate(true);
        setNewAllowFeedback(false);
        setNewShowPaymentStrip(false);
        setNewPaymentBankAccountId('');
        setNewShowRetainerStatement(false);
        setNewAllowHandoverCsat(false);
        setNewShowWarrantyCard(false);
        setNewAllowDefectIntake(false);
        setNewAllowedEmailsText('');
        setNewWikiNotebookId('');
        setCreateEmailError(null);
        setCopied(false);
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setTokenDialog({ label: res.link.label, url: portalShareUrl(origin, res.portalPath), rotated: false });
      },
    }),
  );

  const updateLink = useMutation(
    orpc.projects.portal.linkUpdate.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        const isBrandingUpdate =
          'brandName' in vars ||
          'brandAccent' in vars ||
          'brandLogo' in vars ||
          'hideBrandFooter' in vars;
        const isWikiGuideUpdate = 'wikiNotebookId' in vars;
        const isPaymentUpdate = 'showPaymentStrip' in vars || 'paymentBankAccountId' in vars;
        toast(
          isBrandingUpdate
            ? t('brandingSavedToast')
            : isWikiGuideUpdate
              ? t('wikiGuideUpdatedToast')
              : isPaymentUpdate
                ? t('paymentBankSavedToast')
                : t('updatedToast'),
          'success',
        );
      },
    }),
  );

  const rotateLink = useMutation(
    orpc.projects.portal.linkRotate.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setRotateTarget(null);
        setCopied(false);
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        setTokenDialog({ label: res.link.label, url: portalShareUrl(origin, res.portalPath), rotated: true });
      },
    }),
  );

  const revokeLink = useMutation(
    orpc.projects.portal.linkRevoke.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setRevokeTarget(null);
        toast(t('revokedToast'), 'success');
      },
    }),
  );

  const addTask = useMutation(
    orpc.projects.portal.taskAdd.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setAddTaskId('');
        setAddClientTitle('');
        setAddClientSummary('');
        setAddApprovalRequired(false);
        toast(t('taskAddedToast'), 'success');
      },
    }),
  );

  const updateTask = useMutation(
    orpc.projects.portal.taskUpdate.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setEditingPortalTask(null);
        toast(t('taskUpdatedToast'), 'success');
      },
    }),
  );

  const removeTask = useMutation(
    orpc.projects.portal.taskRemove.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        toast(t('taskRemovedToast'), 'success');
      },
    }),
  );

  const reorderTasks = useMutation(
    orpc.projects.portal.taskReorder.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
      },
    }),
  );

  const draftUpdateWithVy = useMutation(
    orpc.projects.portal.updateDraftWithVy.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        if (res.ai === 'used' && res.title && res.bodyMd) {
          setVyNoticeState(null);
          setUpdateTitle(res.title);
          setUpdateBody(res.bodyMd);
          setUpdateAiAssisted(true);
        } else if (res.ai !== 'used') {
          setVyNoticeState(res.ai);
        }
      },
    }),
  );

  const saveUpdateDraft = useMutation(
    orpc.projects.portal.updateSaveDraft.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setEditingUpdateId(null);
        setUpdateTitle('');
        setUpdateBody('');
        setUpdateAiAssisted(false);
        setVyNoticeState(null);
        toast(t('updateSavedToast'), 'success');
      },
    }),
  );

  const publishUpdate = useMutation(
    orpc.projects.portal.updatePublish.mutationOptions({
      onMutate: () => ({
        ...capturePortalOrgEpochContext(queryClient),
        activeLinkId: activeLinkIdRef.current,
      }),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        if (res?.update?.id && ctx?.activeLinkId === activeLinkIdRef.current) {
          setLastPublishedUpdate({ id: res.update.id, title: res.update.title });
        }
        toast(t('updatePublishedToast'), 'success');
      },
      // A draft edited since the list was opened is refused (PORTAL_UPDATE_STALE): load the new text so the next look is at what would be public.
      onError: (err, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const deleteUpdate = useMutation(
    orpc.projects.portal.updateDelete.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        if (editingUpdateId === vars.updateId) {
          setEditingUpdateId(null);
          setUpdateTitle('');
          setUpdateBody('');
          setUpdateAiAssisted(false);
        }
        invalidate(ctx);
        toast(t('updateDeletedToast'), 'success');
      },
    }),
  );

  const replyFeedback = useMutation(
    orpc.projects.portal.feedbackReply.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        setReplyDrafts((prev) => ({ ...prev, [res.feedback.id]: res.feedback.replyBody ?? '' }));
        toast(t('feedbackReplySentToast'), 'success');
      },
    }),
  );

  const resolveFeedback = useMutation(
    orpc.projects.portal.feedback.resolve.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        if (resolvingFeedbackId === vars.feedbackId) {
          setResolvingFeedbackId(null);
        }
        toast(t('feedbackResolvedToast'), 'success');
      },
      onSettled: (_data, _err, vars) => {
        setResolvingIds((prev) => {
          if (!prev.has(vars.feedbackId)) return prev;
          const next = new Set(prev);
          next.delete(vars.feedbackId);
          return next;
        });
      },
    }),
  );

  const reopenFeedback = useMutation(
    orpc.projects.portal.feedback.reopen.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidate(ctx);
        toast(t('feedbackReopenedToast'), 'success');
      },
      onSettled: (_data, _err, vars) => {
        setReopeningIds((prev) => {
          if (!prev.has(vars.feedbackId)) return prev;
          const next = new Set(prev);
          next.delete(vars.feedbackId);
          return next;
        });
      },
    }),
  );

  const shareFeedbackToComms = useMutation(
    orpc.projects.portal.feedback.shareToComms.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidateProjectPortalQueries(queryClient, [orpc.projects.comms.key()], ctx);
        toast(t('feedbackShareToCommsSuccessToast'), 'success', {
          action: {
            label: t('feedbackOpenCommsThreadAction'),
            run: () => {
              if (
                typeof window !== 'undefined' &&
                typeof window.history?.pushState === 'function' &&
                window.location?.href
              ) {
                try {
                  const url = new URL(window.location.href);
                  url.searchParams.set('view', 'comms');
                  url.searchParams.set('channelId', res.channelId);
                  url.searchParams.set('threadId', res.threadId);
                  url.searchParams.set('messageId', res.messageId);
                  window.history.pushState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
                } catch {
                  // Ignore invalid synthetic test URLs.
                }
              }
              notifyProjectViewSelect(projectId, 'comms', {
                channelId: res.channelId,
                threadId: res.threadId,
                messageId: res.messageId,
              });
            },
          },
        });
      },
      onSettled: (_data, _err, vars) => {
        setSharingFeedbackIds((prev) => {
          if (!prev.has(vars.feedbackId)) return prev;
          const next = new Set(prev);
          next.delete(vars.feedbackId);
          return next;
        });
      },
    }),
  );

  const convertFeedbackToTask = useMutation(
    orpc.projects.portal.feedback.convertToTask.mutationOptions({
      onMutate: () => capturePortalOrgEpochContext(queryClient),
      onSuccess: (res, _vars, ctx) => {
        if (!isSamePortalOrgEpochContext(queryClient, ctx)) return;
        invalidateProjectPortalQueries(
          queryClient,
          [
            orpc.projects.board.key(),
            orpc.projects.portal.linkList.queryOptions({ input: { projectId } }).queryKey,
          ],
          ctx,
        );
        onRefresh?.();
        toast(
          res.taskKey
            ? t('feedbackConvertToTaskWithKeyToast', { taskKey: res.taskKey })
            : t('feedbackConvertToTaskSuccessToast'),
          'success',
          {
            action: {
              label: t('feedbackOpenCreatedTaskAction'),
              run: () => {
                if (onOpenTask) {
                  onOpenTask(res.taskId);
                } else {
                  notifyProjectViewSelect(projectId, 'board');
                }
              },
            },
          },
        );
      },
      onSettled: (_data, _err, vars) => {
        setConvertingFeedbackIds((prev) => {
          if (!prev.has(vars.feedbackId)) return prev;
          const next = new Set(prev);
          next.delete(vars.feedbackId);
          return next;
        });
      },
    }),
  );

  const availableTasks = useMemo(() => {
    if (!activeLink) return tasks;
    const allowlisted = new Set(activeLink.tasks.map((pt) => pt.taskId));
    return tasks.filter((task) => !allowlisted.has(task.id));
  }, [activeLink, tasks]);

  const portalTaskTitleById = useMemo(() => {
    if (!activeLink) return new Map<string, string>();
    return new Map(
      activeLink.tasks.map((pt) => [pt.id, pt.clientTitle ?? pt.taskTitle ?? t('hiddenTaskLabel')]),
    );
  }, [activeLink, t]);

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newLabel.trim();
    if (!trimmed) return;
    const parsedEmails = parsePortalAllowedEmailsText(newAllowedEmailsText);
    if (!parsedEmails.ok) {
      setCreateEmailError(t('allowedEmailsInvalid', { max: PROJECT_PORTAL_EMAILS_MAX }));
      return;
    }
    setCreateEmailError(null);
    const parsedDays = Number.parseInt(newExpiryDays, 10);
    const expiresInDays = Number.isFinite(parsedDays)
      ? Math.min(PROJECT_PORTAL_EXPIRY_DAYS_MAX, Math.max(PROJECT_PORTAL_EXPIRY_DAYS_MIN, parsedDays))
      : PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT;
    createLink.mutate({
      projectId,
      label: trimmed,
      expiresInDays,
      showDueDate: newShowDueDate,
      allowClientFeedback: newAllowFeedback,
      ...(isOrgAdmin
        ? {
            showPaymentStrip: newShowPaymentStrip,
            paymentBankAccountId:
              newShowPaymentStrip && newPaymentBankAccountId ? newPaymentBankAccountId : null,
          }
        : {}),
      ...(canManageProject && projectBillingMode === 'retainer'
        ? { showRetainerStatement: newShowRetainerStatement }
        : {}),
      ...(canManageProject
        ? {
            allowHandoverCsat: newAllowHandoverCsat,
            showWarrantyCard: newShowWarrantyCard,
            allowDefectIntake: projectVisibility !== 'private' ? newAllowDefectIntake : false,
          }
        : {}),
      ...(parsedEmails.emails.length > 0 ? { allowedEmails: parsedEmails.emails } : {}),
      ...(newWikiNotebookId ? { wikiNotebookId: newWikiNotebookId } : {}),
    });
  };

  const handleSaveAllowedEmails = (e: FormEvent) => {
    e.preventDefault();
    if (!activeLink) return;
    const parsed = parsePortalAllowedEmailsText(allowedEmailsDraft);
    if (!parsed.ok) {
      setAllowedEmailsError(t('allowedEmailsInvalid', { max: PROJECT_PORTAL_EMAILS_MAX }));
      return;
    }
    setAllowedEmailsError(null);
    updateLink.mutate({
      portalLinkId: activeLink.id,
      allowedEmails: parsed.emails.length > 0 ? parsed.emails : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const trimmedBrandAccent = brandAccentDraft.trim();
  const normalizedBrandAccent = trimmedBrandAccent ? normalizePortalBrandAccent(trimmedBrandAccent) : null;
  const brandAccentInvalid = trimmedBrandAccent.length > 0 && normalizedBrandAccent === null;
  const brandAccentContrast = normalizedBrandAccent ? portalBrandAccentContrast(normalizedBrandAccent) : 0;
  const brandAccentLowContrast =
    normalizedBrandAccent !== null && isPortalBrandAccentLowContrast(normalizedBrandAccent);
  const safeBrandLogoPreview = isSafePortalBrandLogo(brandLogoDraft) ? brandLogoDraft : null;

  const handleLogoFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBrandLogoError(null);
    setBrandLogoReading(true);
    try {
      const res = await readPortalLogoFileAsDataUrl(file);
      if (res.ok) {
        setBrandLogoOverride(res.dataUrl);
      } else if (res.reason === 'svg') {
        setBrandLogoError(t('brandingLogoSvgError'));
      } else if (res.reason === 'tooLarge') {
        setBrandLogoError(t('brandingLogoTooLargeError'));
      } else if (res.reason === 'type') {
        setBrandLogoError(t('brandingLogoTypeError'));
      } else {
        setBrandLogoError(t('brandingLogoReadError'));
      }
    } finally {
      setBrandLogoReading(false);
    }
  };

  const handleSaveBranding = (e: FormEvent) => {
    e.preventDefault();
    if (!activeLink || brandAccentInvalid) return;
    updateLink.mutate({
      portalLinkId: activeLink.id,
      brandName: brandNameDraft.trim() ? brandNameDraft.trim() : null,
      brandAccent: normalizedBrandAccent,
      brandLogo: safeBrandLogoPreview,
      hideBrandFooter: brandHideFooterDraft,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleAddTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!activeLink || !addTaskId) return;
    addTask.mutate({
      portalLinkId: activeLink.id,
      taskId: addTaskId,
      clientTitle: addClientTitle.trim() ? addClientTitle.trim() : null,
      clientSummary: addClientSummary.trim() ? addClientSummary.trim() : null,
      approvalRequired: addApprovalRequired,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveUpdateSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!activeLink || !updateTitle.trim() || !updateBody.trim()) return;
    saveUpdateDraft.mutate({
      portalLinkId: activeLink.id,
      ...(editingUpdateId ? { updateId: editingUpdateId } : {}),
      title: updateTitle.trim(),
      bodyMd: updateBody.trim(),
      aiAssisted: updateAiAssisted,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleMoveTask = (index: number, direction: -1 | 1) => {
    if (!activeLink) return;
    const nextIndex = index + direction;
    if (nextIndex < 0 || nextIndex >= activeLink.tasks.length) return;
    const ids = activeLink.tasks.map((pt) => pt.id);
    const [moved] = ids.splice(index, 1);
    if (!moved) return;
    ids.splice(nextIndex, 0, moved);
    reorderTasks.mutate({
      portalLinkId: activeLink.id,
      portalTaskIds: ids,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleCopyToken = async () => {
    if (!tokenDialog) return;
    const ok = await copyText(tokenDialog.url, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
      execCopy: () => {
        const input = tokenFieldRef.current;
        if (!input || typeof document === 'undefined') return false;
        input.focus();
        input.select();
        return document.execCommand('copy');
      },
    });
    if (ok) {
      setCopied(true);
      toast(t('copiedToast'), 'success');
    }
  };

  const mutationError =
    updateLink.error ??
    rotateLink.error ??
    revokeLink.error ??
    addTask.error ??
    (!editingPortalTask ? updateTask.error : null) ??
    removeTask.error ??
    reorderTasks.error ??
    draftUpdateWithVy.error ??
    saveUpdateDraft.error ??
    publishUpdate.error ??
    deleteUpdate.error ??
    replyFeedback.error ??
    resolveFeedback.error ??
    reopenFeedback.error ??
    shareFeedbackToComms.error ??
    convertFeedbackToTask.error;

  const feedbackFilterCounts = useMemo(() => {
    const items = activeLink?.feedback ?? [];
    return {
      all: items.length,
      unreplied: items.filter((fb) => !fb.replyBody && fb.resolutionStatus !== 'resolved').length,
      changes_requested: items.filter((fb) => fb.verdict === 'changes_requested').length,
      resolved: items.filter((fb) => fb.resolutionStatus === 'resolved').length,
    };
  }, [activeLink?.feedback]);

  const filteredFeedback = useMemo(() => {
    const items = activeLink?.feedback ?? [];
    if (feedbackFilter === 'all') return items;
    if (feedbackFilter === 'unreplied') {
      return items.filter((fb) => !fb.replyBody && fb.resolutionStatus !== 'resolved');
    }
    if (feedbackFilter === 'changes_requested') {
      return items.filter((fb) => fb.verdict === 'changes_requested');
    }
    return items.filter((fb) => fb.resolutionStatus === 'resolved');
  }, [activeLink?.feedback, feedbackFilter]);

  const approvalSummaryPct =
    activeLink && activeLink.approvalSummary.total > 0
      ? Math.round((activeLink.approvalSummary.approved / activeLink.approvalSummary.total) * 100)
      : 0;

  const publishedPortalUpdates = useMemo(
    () =>
      (activeLink?.updates ?? [])
        .filter((upd) => upd.status === 'published')
        .map((upd) => ({ id: upd.id, title: upd.title })),
    [activeLink?.updates],
  );
  const handleNotificationComposeHandled = useCallback(() => {
    setNotificationComposeRequest(null);
  }, []);

  const canMutateActive = canWrite && Boolean(activeLink?.canManage) && activeLink?.state !== 'revoked';
  const allowedEmailsField = fieldControl('portal-allowed-emails', {
    hint: true,
    error: Boolean(allowedEmailsError),
  });
  const createAllowedEmailsField = fieldControl('portal-create-allowed-emails', {
    error: Boolean(createEmailError),
  });

  return (
    <div className="space-y-4" data-testid="project-portal-panel">
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 shrink-0"
            data-testid="portal-manage-intake-btn"
            onClick={() => setIntakeDialogOpen(true)}
          >
            {t('manageIntakeBtn')}
          </Button>
          {canWrite && (
            <Button
              type="button"
              className="min-h-11 shrink-0"
              data-testid="portal-create-link-btn"
              onClick={() => {
                createLink.reset();
                setCreateEmailError(null);
                setCreateOpen(true);
              }}
            >
              <ProjectIcon name="plus" className="mr-1.5 size-4" />
              {t('createBtn')}
            </Button>
          )}
        </div>
      </div>

      {intakeDialogOpen && (
        <ProjectIntakeFormsDialog
          open={intakeDialogOpen}
          onOpenChange={setIntakeDialogOpen}
          projectId={projectId}
          canWrite={canWrite}
          orgSlug={slug}
        />
      )}

      {Boolean(error) && <ErrorText>{errorMessage(error)}</ErrorText>}
      {Boolean(mutationError) && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {isPending ? (
        <ListSkeleton rows={3} />
      ) : links.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,320px)_1fr]">
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">{t('linksListTitle')}</CardTitle>
              <CardDescription className="text-xs">{t('linksListHint')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {links.map((link) => {
                const selected = activeLink?.id === link.id;
                const otpCount = link.allowedEmails?.length ?? 0;
                return (
                  <button
                    key={link.id}
                    type="button"
                    data-testid={`portal-link-item-${link.id}`}
                    onClick={() => {
                      setSelectedLinkId(link.id);
                      setAddTaskId('');
                      setAddClientTitle('');
                      setAddClientSummary('');
                      setAddApprovalRequired(false);
                    }}
                    className={`flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors ${
                      selected
                        ? 'border-primary bg-accent/40'
                        : 'border-border bg-card hover:bg-muted/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="break-words text-sm font-medium text-foreground">{link.label}</span>
                      <Badge variant={linkStateVariant(link.state)}>{t(`states.${link.state}`)}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>{t('taskCount', { count: link.tasks.length })}</span>
                      <span>{t('expiresShort', { date: formatDay(link.expiresAt) })}</span>
                      {otpCount > 0 && (
                        <Badge variant="outline">{t('allowedEmailsCountBadge', { count: otpCount })}</Badge>
                      )}
                      {link.allowClientFeedback && (
                        <Badge variant="outline">{t('feedbackEnabledBadge')}</Badge>
                      )}
                      {link.showPaymentStrip && (
                        <Badge variant="outline">{t('paymentStripEnabledBadge')}</Badge>
                      )}
                      {link.showRetainerStatement && (
                        <Badge variant="outline">{t('retainerStatementEnabledBadge')}</Badge>
                      )}
                      {link.allowHandoverCsat && (
                        <Badge variant="outline">{t('csatEnabledBadge')}</Badge>
                      )}
                      {link.showWarrantyCard && (
                        <Badge variant="outline">{t('warrantyCardEnabledBadge')}</Badge>
                      )}
                      {link.allowDefectIntake && (
                        <Badge variant="outline">{t('defectIntakeEnabledBadge')}</Badge>
                      )}
                    </div>
                  </button>
                );
              })}
            </CardContent>
          </Card>

          {activeLink && (
            <div className="space-y-4">
              <Card data-testid="portal-link-detail-card">
                <CardHeader className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{activeLink.label}</CardTitle>
                        <Badge variant={linkStateVariant(activeLink.state)}>
                          {t(`states.${activeLink.state}`)}
                        </Badge>
                      </div>
                      <CardDescription className="text-xs">
                        {t('linkMeta', {
                          creator: activeLink.createdByName ?? t('unknownCreator'),
                          expires: formatDay(activeLink.expiresAt),
                        })}
                      </CardDescription>
                    </div>
                    {activeLink.canManage && activeLink.state !== 'revoked' && (
                      <div className="flex flex-wrap items-center gap-2">
                        {canWrite && (
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            data-testid="portal-rotate-btn"
                            disabled={rotateLink.isPending}
                            onClick={() => setRotateTarget(activeLink)}
                          >
                            <ProjectIcon name="repeat" className="mr-1.5 size-4" />
                            {t('rotateBtn')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="destructive"
                          className="min-h-11"
                          data-testid="portal-revoke-btn"
                          disabled={revokeLink.isPending}
                          onClick={() => setRevokeTarget(activeLink)}
                        >
                          <ProjectIcon name="unlink" className="mr-1.5 size-4" />
                          {t('revokeBtn')}
                        </Button>
                      </div>
                    )}
                  </div>
                  <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {t('tokenNotStoredHint')}
                  </p>
                  <div className="flex flex-col gap-1">
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-show-due-toggle"
                        checked={activeLink.showDueDate}
                        disabled={!canMutateActive || updateLink.isPending}
                        onCheckedChange={(checked) => {
                          updateLink.mutate({
                            portalLinkId: activeLink.id,
                            showDueDate: checked === true,
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                      />
                      <span>{t('showDueDateLabel')}</span>
                    </label>
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-allow-feedback-toggle"
                        checked={activeLink.allowClientFeedback}
                        disabled={!canMutateActive || updateLink.isPending}
                        onCheckedChange={(checked) => {
                          updateLink.mutate({
                            portalLinkId: activeLink.id,
                            allowClientFeedback: checked === true,
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                      />
                      <span>{t('allowClientFeedbackLabel')}</span>
                    </label>
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-allow-handover-csat-toggle"
                        checked={Boolean(activeLink.allowHandoverCsat)}
                        disabled={!canMutateActive || !canManageProject || updateLink.isPending}
                        onCheckedChange={(checked) => {
                          updateLink.mutate({
                            portalLinkId: activeLink.id,
                            allowHandoverCsat: checked === true,
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                      />
                      <span>{t('allowHandoverCsatLabel')}</span>
                    </label>
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-show-warranty-card-toggle"
                        checked={Boolean(activeLink.showWarrantyCard)}
                        disabled={!canMutateActive || !canManageProject || updateLink.isPending}
                        onCheckedChange={(checked) => {
                          updateLink.mutate({
                            portalLinkId: activeLink.id,
                            showWarrantyCard: checked === true,
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                      />
                      <span>{t('showWarrantyCardLabel')}</span>
                    </label>
                    <div className="space-y-0.5">
                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                        <Checkbox
                          data-testid="portal-allow-defect-intake-toggle"
                          checked={Boolean(activeLink.allowDefectIntake)}
                          disabled={
                            !canMutateActive ||
                            !canManageProject ||
                            (projectVisibility === 'private' && !activeLink.allowDefectIntake) ||
                            updateLink.isPending
                          }
                          onCheckedChange={(checked) => {
                            updateLink.mutate({
                              portalLinkId: activeLink.id,
                              allowDefectIntake: checked === true,
                              idempotencyKey: crypto.randomUUID(),
                            });
                          }}
                        />
                        <span>{t('allowDefectIntakeLabel')}</span>
                      </label>
                      {projectVisibility === 'private' && (
                        <p className="pl-7 text-xs text-muted-foreground" data-testid="portal-defect-intake-private-hint">
                          {t('allowDefectIntakePrivateHint')}
                        </p>
                      )}
                    </div>
                    {(projectBillingMode === 'retainer' || Boolean(activeLink.showRetainerStatement)) && (
                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                        <Checkbox
                          data-testid="portal-show-retainer-statement-toggle"
                          checked={Boolean(activeLink.showRetainerStatement)}
                          disabled={!canMutateActive || !canManageProject || updateLink.isPending}
                          onCheckedChange={(checked) => {
                            updateLink.mutate({
                              portalLinkId: activeLink.id,
                              showRetainerStatement: checked === true,
                              idempotencyKey: crypto.randomUUID(),
                            });
                          }}
                        />
                        <span>{t('showRetainerStatementLabel')}</span>
                      </label>
                    )}
                  </div>

                  <div
                    className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
                    data-testid="portal-payment-settings-section"
                  >
                    {isOrgAdmin ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!activeLink || !canMutateActive) return;
                          updateLink.mutate({
                            portalLinkId: activeLink.id,
                            showPaymentStrip: paymentStripDraft,
                            paymentBankAccountId: paymentBankDraft ? paymentBankDraft : null,
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                        className="space-y-2.5"
                        data-testid="portal-payment-settings-form"
                      >
                        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                          <Checkbox
                            data-testid="portal-show-payment-strip-toggle"
                            checked={paymentStripDraft}
                            disabled={!canMutateActive || updateLink.isPending}
                            onCheckedChange={(checked) => setPaymentStripDraft(checked === true)}
                          />
                          <span>{t('showPaymentStripLabel')}</span>
                        </label>
                        {paymentBankOptions && !paymentBankOptions.financeAvailable && (
                          <p
                            className="text-xs text-muted-foreground"
                            data-testid="portal-payment-finance-off-hint"
                          >
                            {t('paymentBankFinanceOffHint')}
                          </p>
                        )}
                        {paymentBankOptions &&
                          paymentBankOptions.financeAvailable &&
                          !paymentBankOptions.banks.some((bank) => bank.vietQrSupported) && (
                            <p
                              className="text-xs text-muted-foreground"
                              data-testid="portal-payment-bank-empty-hint"
                            >
                              {t('paymentBankEmptyHint')}
                            </p>
                          )}
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-payment-bank-select">{t('paymentBankLabel')}</Label>
                          <NativeSelect
                            id="portal-payment-bank-select"
                            data-testid="portal-payment-bank-select"
                            value={paymentBankDraft}
                            disabled={
                              !canMutateActive ||
                              updateLink.isPending ||
                              paymentBankOptions?.financeAvailable === false
                            }
                            onChange={(e) => setPaymentBankDraft(e.target.value)}
                            className="w-full [&>select]:min-h-11"
                          >
                            <NativeSelectOption value="">{t('paymentBankNoneOption')}</NativeSelectOption>
                            {(paymentBankOptions?.banks ?? []).map((bank) => {
                              const bankLabel = [
                                bank.bankName || bank.bankCode || bank.bankAccount,
                                bank.accountNumber,
                                !bank.vietQrSupported ? t('paymentBankNoVietQrTag') : null,
                              ]
                                .filter(Boolean)
                                .join(' - ');
                              return (
                                <NativeSelectOption key={bank.id} value={bank.id}>
                                  {bankLabel}
                                </NativeSelectOption>
                              );
                            })}
                            {paymentBankDraft &&
                              !(paymentBankOptions?.banks ?? []).some((bank) => bank.id === paymentBankDraft) && (
                                <NativeSelectOption value={paymentBankDraft}>
                                  {paymentBankDraft}
                                </NativeSelectOption>
                              )}
                          </NativeSelect>
                        </div>
                        {canMutateActive && (
                          <Button
                            type="submit"
                            variant="outline"
                            className="min-h-11"
                            data-testid="portal-payment-settings-save-btn"
                            disabled={
                              updateLink.isPending ||
                              (paymentStripDraft === Boolean(activeLink.showPaymentStrip) &&
                                (paymentBankDraft || null) === (activeLink.paymentBankAccountId ?? null))
                            }
                          >
                            {t('paymentBankSaveBtn')}
                          </Button>
                        )}
                      </form>
                    ) : (
                      <div className="space-y-1.5">
                        <label className="inline-flex min-h-11 items-center gap-2.5 text-sm text-muted-foreground">
                          <Checkbox
                            data-testid="portal-show-payment-strip-toggle"
                            checked={Boolean(activeLink.showPaymentStrip)}
                            disabled
                          />
                          <span>{t('showPaymentStripLabel')}</span>
                        </label>
                        <p
                          className="text-xs text-muted-foreground"
                          data-testid="portal-payment-admin-only-hint"
                        >
                          {t('showPaymentStripAdminOnlyHint')}
                        </p>
                      </div>
                    )}
                  </div>

                  <form
                    onSubmit={handleSaveAllowedEmails}
                    className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
                    data-testid="portal-allowed-emails-form"
                  >
                    <div className="space-y-0.5">
                      <Label htmlFor={allowedEmailsField.id}>
                        {t('allowedEmailsTitle', { max: PROJECT_PORTAL_EMAILS_MAX })}
                      </Label>
                      <p id={fieldHintId(allowedEmailsField.id)} className="text-xs text-muted-foreground">
                        {t('allowedEmailsHint')}
                      </p>
                    </div>
                    {allowedEmailsError && (
                      <ErrorText id={fieldErrorId(allowedEmailsField.id)}>{allowedEmailsError}</ErrorText>
                    )}
                    <Textarea
                      {...allowedEmailsField}
                      data-testid="portal-allowed-emails-input"
                      rows={2}
                      disabled={!canMutateActive || updateLink.isPending}
                      value={allowedEmailsDraft}
                      placeholder={t('allowedEmailsPlaceholder')}
                      onChange={(e) => {
                        setAllowedEmailsDraft(e.target.value);
                        if (allowedEmailsError) setAllowedEmailsError(null);
                      }}
                    />
                    {canMutateActive && (
                      <Button
                        type="submit"
                        variant="outline"
                        className="min-h-11"
                        data-testid="portal-save-allowed-emails-btn"
                        disabled={updateLink.isPending}
                      >
                        {t('allowedEmailsSaveBtn')}
                      </Button>
                    )}
                  </form>

                  {(notesAvailable || (sharedNotebooks && sharedNotebooks.length > 0) || Boolean(activeLink?.wikiNotebookId)) && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!activeLink) return;
                        updateLink.mutate({
                          portalLinkId: activeLink.id,
                          wikiNotebookId: wikiNotebookDraft || null,
                          idempotencyKey: crypto.randomUUID(),
                        });
                      }}
                      className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
                      data-testid="portal-wiki-guide-form"
                    >
                      <div className="space-y-0.5">
                        <Label htmlFor="portal-wiki-guide-select">{t('wikiGuideLabel')}</Label>
                        <p className="text-xs text-muted-foreground">{t('wikiGuideHint')}</p>
                      </div>
                      <NativeSelect
                        id="portal-wiki-guide-select"
                        data-testid="portal-wiki-guide-select"
                        value={wikiNotebookDraft}
                        disabled={!canMutateActive || updateLink.isPending}
                        onChange={(e) => setWikiNotebookDraft(e.target.value)}
                        className="min-h-11 md:min-h-9"
                      >
                        <NativeSelectOption value="">{t('wikiGuideNoneOption')}</NativeSelectOption>
                        {wikiNotebookDraft &&
                          !(sharedNotebooks ?? []).some((nb) => nb.id === wikiNotebookDraft) && (
                            <NativeSelectOption value={wikiNotebookDraft}>
                              {t('wikiGuideUnavailableOption')}
                            </NativeSelectOption>
                          )}
                        {(sharedNotebooks ?? []).map((nb) => (
                          <NativeSelectOption key={nb.id} value={nb.id}>
                            {nb.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {(sharedNotebooks?.length ?? 0) === 0 && (
                        <p className="text-xs text-muted-foreground">{t('wikiGuideNoSharedNotebooks')}</p>
                      )}
                      {canMutateActive && (
                        <Button
                          type="submit"
                          variant="outline"
                          className="min-h-11"
                          data-testid="portal-save-wiki-guide-btn"
                          disabled={updateLink.isPending}
                        >
                          {t('wikiGuideSaveBtn')}
                        </Button>
                      )}
                    </form>
                  )}

                  <form
                    onSubmit={handleSaveBranding}
                    className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
                    style={portalBrandAccentStyle(normalizedBrandAccent)}
                    data-testid="portal-branding-form"
                  >
                    <div className="space-y-0.5">
                      <p className="text-sm font-medium text-foreground">{t('brandingCardTitle')}</p>
                      <p className="text-xs text-muted-foreground">{t('brandingCardHint')}</p>
                    </div>

                    {normalizedBrandAccent && (
                      <div
                        aria-hidden="true"
                        className="h-1.5 w-full rounded-full bg-[var(--portal-brand-accent)]"
                        data-testid="portal-brand-accent-preview-stripe"
                      />
                    )}

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-brand-name-input">{t('brandingNameLabel')}</Label>
                        <Input
                          id="portal-brand-name-input"
                          data-testid="portal-brand-name-input"
                          maxLength={PROJECT_PORTAL_BRAND_NAME_MAX}
                          disabled={!canMutateActive || updateLink.isPending}
                          value={brandNameDraft}
                          placeholder={t('brandingNamePlaceholder')}
                          onChange={(e) => setBrandNameOverride(e.target.value)}
                          className="min-h-11"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="portal-brand-accent-input">{t('brandingAccentLabel')}</Label>
                        <div className="flex items-center gap-2">
                          <input
                            type="color"
                            aria-label={t('brandingAccentPickerAria')}
                            data-testid="portal-brand-accent-picker"
                            disabled={!canMutateActive || updateLink.isPending}
                            value={normalizedBrandAccent ?? PORTAL_BRAND_DEFAULT_ACCENT}
                            onChange={(e) => setBrandAccentOverride(e.target.value.toLowerCase())}
                            className="h-11 w-12 shrink-0 cursor-pointer rounded-md border border-border bg-transparent p-1 disabled:cursor-not-allowed disabled:opacity-60"
                          />
                          <Input
                            id="portal-brand-accent-input"
                            data-testid="portal-brand-accent-input"
                            maxLength={7}
                            disabled={!canMutateActive || updateLink.isPending}
                            value={brandAccentDraft}
                            placeholder="#rrggbb"
                            aria-invalid={brandAccentInvalid ? 'true' : undefined}
                            aria-describedby={
                              brandAccentInvalid
                                ? 'portal-brand-accent-error'
                                : brandAccentLowContrast
                                  ? 'portal-brand-contrast-warning'
                                  : normalizedBrandAccent
                                    ? 'portal-brand-contrast-ok'
                                    : undefined
                            }
                            onChange={(e) => setBrandAccentOverride(e.target.value)}
                            className="min-h-11 font-mono"
                          />
                          {canMutateActive && brandAccentDraft && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-h-11 shrink-0"
                              data-testid="portal-brand-accent-clear-btn"
                              onClick={() => setBrandAccentOverride('')}
                            >
                              {t('brandingAccentClearBtn')}
                            </Button>
                          )}
                        </div>
                        {brandAccentInvalid && (
                          <p
                            id="portal-brand-accent-error"
                            className="text-xs text-destructive"
                            role="alert"
                            data-testid="portal-brand-accent-error"
                          >
                            {t('brandingAccentInvalid')}
                          </p>
                        )}
                        {brandAccentLowContrast && (
                          <p
                            id="portal-brand-contrast-warning"
                            className="text-xs text-warning"
                            role="status"
                            data-testid="portal-brand-contrast-warning"
                          >
                            {t('brandingAccentLowContrast', {
                              ratio: brandAccentContrast.toFixed(1),
                              min: String(PORTAL_BRAND_MIN_CONTRAST),
                            })}
                          </p>
                        )}
                        {normalizedBrandAccent && !brandAccentLowContrast && (
                          <p
                            id="portal-brand-contrast-ok"
                            className="text-xs text-muted-foreground"
                            data-testid="portal-brand-contrast-ok"
                          >
                            {t('brandingAccentOkContrast', {
                              ratio: brandAccentContrast.toFixed(1),
                            })}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <p className="text-xs font-medium text-foreground">{t('brandingLogoLabel')}</p>
                      <input
                        ref={logoFileInputRef}
                        type="file"
                        accept={PORTAL_BRAND_LOGO_ACCEPT_TYPES.join(',')}
                        className="hidden"
                        data-testid="portal-brand-logo-file-input"
                        onChange={(e) => void handleLogoFileChange(e)}
                      />
                      <div className="flex flex-wrap items-center gap-3">
                        {safeBrandLogoPreview && (
                          <img
                            src={safeBrandLogoPreview}
                            alt={brandNameDraft.trim() || activeLink.label}
                            className="h-10 w-auto max-w-36 rounded border border-border bg-card p-1 object-contain"
                            data-testid="portal-brand-logo-preview"
                          />
                        )}
                        {canMutateActive && (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              loading={brandLogoReading}
                              disabled={brandLogoReading || updateLink.isPending}
                              data-testid="portal-brand-logo-upload-btn"
                              onClick={() => logoFileInputRef.current?.click()}
                            >
                              <ProjectIcon name="upload" className="mr-1.5 size-4" />
                              {t('brandingLogoUploadBtn')}
                            </Button>
                            {safeBrandLogoPreview && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 text-destructive"
                                disabled={updateLink.isPending}
                                data-testid="portal-brand-logo-remove-btn"
                                onClick={() => {
                                  setBrandLogoOverride(null);
                                  setBrandLogoError(null);
                                }}
                              >
                                {t('brandingLogoRemoveBtn')}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      {brandLogoError && (
                        <p className="text-xs text-destructive" role="alert" data-testid="portal-brand-logo-error">
                          {brandLogoError}
                        </p>
                      )}
                    </div>

                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-brand-hide-footer-toggle"
                        checked={brandHideFooterDraft}
                        disabled={!canMutateActive || updateLink.isPending}
                        onCheckedChange={(checked) => setBrandHideFooterOverride(checked === true)}
                      />
                      <span>{t('brandingHideFooterLabel')}</span>
                    </label>

                    {canMutateActive && (
                      <div>
                        <Button
                          type="submit"
                          variant="outline"
                          className="min-h-11"
                          data-testid="portal-brand-save-btn"
                          disabled={updateLink.isPending || brandAccentInvalid || brandLogoReading}
                        >
                          {t('brandingSaveBtn')}
                        </Button>
                      </div>
                    )}
                  </form>
                </CardHeader>
              </Card>

              <Card data-testid="portal-allowlist-card">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm">{t('allowlistTitle')}</CardTitle>
                  <CardDescription className="text-xs">{t('allowlistHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {activeLink.approvalSummary.total > 0 && (
                    <div
                      className="space-y-2 rounded-lg border border-border bg-muted/25 p-3"
                      data-testid="portal-admin-approval-progress"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">{t('approvalProgressHeading')}</span>
                        <span className="text-muted-foreground tabular-nums">
                          {t('approvalProgressCounts', {
                            approved: activeLink.approvalSummary.approved,
                            total: activeLink.approvalSummary.total,
                          })}
                        </span>
                      </div>
                      <div
                        role="progressbar"
                        aria-label={t('approvalProgressAria', { pct: approvalSummaryPct })}
                        aria-valuenow={approvalSummaryPct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        className="h-2 w-full overflow-hidden rounded-full bg-muted"
                      >
                        <div
                          className={`h-full rounded-full transition-all ${approvalSummaryPct >= 100 ? 'bg-success' : 'bg-primary'}`}
                          style={{ width: `${approvalSummaryPct}%` }}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="success" className="tabular-nums">
                          {t('approvalStatApproved', { count: activeLink.approvalSummary.approved })}
                        </Badge>
                        <Badge variant="warning" className="tabular-nums">
                          {t('approvalStatChanges', { count: activeLink.approvalSummary.changesRequested })}
                        </Badge>
                        <Badge variant="outline" className="tabular-nums">
                          {t('approvalStatPending', { count: activeLink.approvalSummary.pending })}
                        </Badge>
                      </div>
                    </div>
                  )}

                  {canMutateActive && (
                    <form onSubmit={handleAddTaskSubmit} className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-add-task-select">{t('selectTaskLabel')}</Label>
                        <NativeSelect
                          id="portal-add-task-select"
                          data-testid="portal-add-task-select"
                          value={addTaskId}
                          onChange={(e) => setAddTaskId(e.target.value)}
                          className="w-full [&>select]:min-h-11"
                        >
                          <NativeSelectOption value="">{t('selectTaskPlaceholder')}</NativeSelectOption>
                          {availableTasks.map((task) => (
                            <NativeSelectOption key={task.id} value={task.id}>
                              {task.title}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-add-client-title">{t('clientTitleLabel')}</Label>
                          <Input
                            id="portal-add-client-title"
                            data-testid="portal-add-client-title"
                            value={addClientTitle}
                            maxLength={PROJECT_PORTAL_TASK_TITLE_MAX}
                            placeholder={t('clientTitlePlaceholder')}
                            aria-describedby="portal-add-client-sees"
                            onChange={(e) => setAddClientTitle(e.target.value)}
                            className="min-h-11"
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-add-client-summary">{t('clientSummaryLabel')}</Label>
                          <Input
                            id="portal-add-client-summary"
                            data-testid="portal-add-client-summary"
                            value={addClientSummary}
                            maxLength={PROJECT_PORTAL_TASK_SUMMARY_MAX}
                            placeholder={t('clientSummaryPlaceholder')}
                            onChange={(e) => setAddClientSummary(e.target.value)}
                            className="min-h-11"
                          />
                        </div>
                      </div>
                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                        <Checkbox
                          data-testid="portal-add-approval-required-toggle"
                          checked={addApprovalRequired}
                          onCheckedChange={(checked) => setAddApprovalRequired(checked === true)}
                        />
                        <span>{t('approvalRequiredLabel')}</span>
                      </label>
                      {/* What the client will read, word for word: the title typed for the client, else the task's own (a title copied from elsewhere cannot be told by its provenance, so the person sees it, #6123). */}
                      <p id="portal-add-client-sees" className="text-xs text-foreground/80 empty:hidden" data-testid="portal-add-client-sees">
                        {addClientTitle.trim()
                          ? t('clientSeesTitle', { title: addClientTitle.trim() })
                          : addTaskId && clientTitleRequired.has(addTaskId)
                            ? t('clientTitleRequiredNote')
                            : availableTasks.find((task) => task.id === addTaskId)?.title
                              ? t('clientSeesTitle', { title: availableTasks.find((task) => task.id === addTaskId)?.title ?? '' })
                              : ''}
                      </p>
                      <Button
                        type="submit"
                        className="min-h-11"
                        data-testid="portal-add-task-btn"
                        disabled={!addTaskId || addTask.isPending}
                      >
                        <ProjectIcon name="plus" className="mr-1.5 size-4" />
                        {t('addTaskBtn')}
                      </Button>
                    </form>
                  )}

                  {activeLink.tasks.length === 0 ? (
                    <p className="py-4 text-center text-sm text-muted-foreground" data-testid="portal-allowlist-empty">
                      {t('allowlistEmpty')}
                    </p>
                  ) : (
                    <div className="space-y-2.5" data-testid="portal-allowlist-items">
                      {activeLink.tasks.map((pt, index) => (
                        <div
                          key={pt.id}
                          data-testid={`portal-allowlist-row-${pt.id}`}
                          className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="break-words text-sm font-medium text-foreground">
                                {pt.clientTitle ?? pt.taskTitle ?? t('hiddenTaskLabel')}
                              </span>
                              {pt.taskStatus && <Badge variant="outline">{tStatus(pt.taskStatus)}</Badge>}
                              {pt.approvalRequired && (
                                <Badge variant="brand" data-testid={`portal-task-approval-badge-${pt.id}`}>
                                  {t('approvalRequiredBadge')}
                                </Badge>
                              )}
                              {pt.hiddenByLegalEntity && (
                                <Badge variant="secondary">{t('hiddenTaskBadge')}</Badge>
                              )}
                            </div>
                            {pt.clientTitle && pt.taskTitle && (
                              <p className="text-xs text-muted-foreground">
                                {t('internalTitleRef', { title: pt.taskTitle })}
                              </p>
                            )}
                            {pt.clientSummary && (
                              <p className="break-words whitespace-pre-line text-xs text-muted-foreground">
                                {pt.clientSummary}
                              </p>
                            )}
                            {activeLink.showDueDate && pt.taskDue && (
                              <p className="text-xs text-muted-foreground">
                                {t('dueLabel', { date: formatDay(pt.taskDue) })}
                              </p>
                            )}
                            {canMutateActive && (
                              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 pt-1 text-xs text-foreground">
                                <Checkbox
                                  data-testid={`portal-task-approval-toggle-${pt.id}`}
                                  checked={pt.approvalRequired}
                                  disabled={updateTask.isPending}
                                  onCheckedChange={(checked) => {
                                    updateTask.mutate({
                                      portalTaskId: pt.id,
                                      approvalRequired: checked === true,
                                      idempotencyKey: crypto.randomUUID(),
                                    });
                                  }}
                                />
                                <span>{t('approvalRequiredLabel')}</span>
                              </label>
                            )}
                          </div>

                          {canMutateActive && (
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 min-w-11"
                                aria-label={t('moveUp')}
                                data-testid={`portal-task-up-${pt.id}`}
                                disabled={index === 0 || reorderTasks.isPending}
                                onClick={() => handleMoveTask(index, -1)}
                              >
                                <ProjectIcon name="arrowUp" className="size-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 min-w-11"
                                aria-label={t('moveDown')}
                                data-testid={`portal-task-down-${pt.id}`}
                                disabled={index === activeLink.tasks.length - 1 || reorderTasks.isPending}
                                onClick={() => handleMoveTask(index, 1)}
                              >
                                <ProjectIcon name="arrowDown" className="size-4" />
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11"
                                data-testid={`portal-task-edit-${pt.id}`}
                                onClick={() => {
                                  updateTask.reset();
                                  setEditingPortalTask(pt);
                                  setEditClientTitle(pt.clientTitle ?? '');
                                  setEditClientSummary(pt.clientSummary ?? '');
                                  setEditApprovalRequired(pt.approvalRequired);
                                }}
                              >
                                <ProjectIcon name="edit" className="mr-1 size-4" />
                                {t('editTaskBtn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 text-destructive"
                                data-testid={`portal-task-remove-${pt.id}`}
                                disabled={removeTask.isPending}
                                onClick={() =>
                                  removeTask.mutate({
                                    portalTaskId: pt.id,
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                              >
                                <ProjectIcon name="remove" className="mr-1 size-4" />
                                {t('removeTaskBtn')}
                              </Button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>

              <ProjectPortalDocumentRequestsPanel
                key={`${projectId}:${activeLink.id}`}
                projectId={projectId}
                portalLinkId={activeLink.id}
                linkState={activeLink.state}
                portalTasks={activeLink.tasks}
                slug={slug}
                canManageLink={canWrite && Boolean(activeLink.canManage)}
                isArchived={projectStatus === 'archived'}
              />

              <Suspense fallback={<ListSkeleton rows={2} />}>
                <LazyPortalNotificationsPanel
                  key={`notifications:${projectId}:${activeLink.id}`}
                  projectId={projectId}
                  projectName={projectName}
                  orgName={orgName}
                  portalLinkId={activeLink.id}
                  portalLabel={activeLink.label}
                  linkState={activeLink.state}
                  portalTasks={activeLink.tasks}
                  publishedUpdates={publishedPortalUpdates}
                  canManageProject={canManageProject}
                  isOrgAdmin={isOrgAdmin}
                  isArchived={projectStatus === 'archived'}
                  aiDraftSlot={renderNotificationAiDraft}
                  composeRequest={notificationComposeRequest}
                  onComposeRequestHandled={handleNotificationComposeHandled}
                />
              </Suspense>

              <ProjectPortalCsatPanel
                key={`csat:${projectId}:${activeLink.id}`}
                projectId={projectId}
                portalLinkId={activeLink.id}
                slug={slug}
                canManageLink={canManageProject}
                isArchived={projectStatus === 'archived'}
                initialData={initialCsatData}
              />

              <Card data-testid="portal-updates-card">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm">{t('updatesCardTitle')}</CardTitle>
                  <CardDescription className="text-xs">{t('updatesCardHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  {canManageProject && activeLink.state === 'live' && lastPublishedUpdate && (
                    <div
                      className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                      data-testid="portal-post-publish-notify-banner"
                    >
                      <p className="text-xs text-foreground break-words">
                        {t('updatePostPublishNotifyPrompt', { title: lastPublishedUpdate.title })}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 shrink-0"
                        data-testid="portal-post-publish-notify-cta"
                        onClick={() => {
                          composeNonceRef.current += 1;
                          setNotificationComposeRequest({
                            nonce: composeNonceRef.current,
                            targetKind: 'portal_update',
                            targetId: lastPublishedUpdate.id,
                            itemTitle: lastPublishedUpdate.title,
                          });
                        }}
                      >
                        {t('updatePostPublishNotifyCta')}
                      </Button>
                    </div>
                  )}
                  {canMutateActive && (
                    <form
                      onSubmit={handleSaveUpdateSubmit}
                      className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
                      data-testid="portal-update-composer"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <AiActionButton
                          aiModule="projects"
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          data-testid="portal-vy-draft-btn"
                          disabled={draftUpdateWithVy.isPending}
                          onClick={() =>
                            draftUpdateWithVy.mutate({
                              portalLinkId: activeLink.id,
                              language: locale === 'en' ? 'en' : 'vi',
                            })
                          }
                        >
                          {draftUpdateWithVy.isPending ? t('updateDraftingWithVy') : t('updateDraftWithVyBtn')}
                        </AiActionButton>
                        {editingUpdateId && (
                          <Button
                            type="button"
                            variant="ghost"
                            className="min-h-11"
                            data-testid="portal-update-new-btn"
                            onClick={() => {
                              setEditingUpdateId(null);
                              setUpdateTitle('');
                              setUpdateBody('');
                              setUpdateAiAssisted(false);
                            }}
                          >
                            {t('updateNewDraftBtn')}
                          </Button>
                        )}
                      </div>

                      {vyNoticeState && (
                        <p
                          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                          data-testid="portal-vy-unavailable-notice"
                        >
                          {t(`updateVyAiUnavailable.${vyNoticeState}`)}
                        </p>
                      )}

                      {updateAiAssisted && (
                        <div className="space-y-1" data-testid="portal-vy-draft-indicator">
                          <Badge variant="proposal" data-testid="portal-vy-draft-badge">
                            {t('updateAiDraftBadge')}
                          </Badge>
                          <p className="text-xs text-muted-foreground">{t('updateAiReviewHint')}</p>
                        </div>
                      )}

                      <div className="space-y-1.5">
                        <Label htmlFor="portal-update-title">{t('updateTitleLabel')}</Label>
                        <Input
                          id="portal-update-title"
                          data-testid="portal-update-title"
                          value={updateTitle}
                          maxLength={PROJECT_PORTAL_UPDATE_TITLE_MAX}
                          placeholder={t('updateTitlePlaceholder')}
                          onChange={(e) => setUpdateTitle(e.target.value)}
                          className="min-h-11"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-update-body">{t('updateBodyLabel')}</Label>
                        <Textarea
                          id="portal-update-body"
                          data-testid="portal-update-body"
                          rows={4}
                          value={updateBody}
                          maxLength={PROJECT_PORTAL_UPDATE_BODY_MAX}
                          placeholder={t('updateBodyPlaceholder')}
                          onChange={(e) => setUpdateBody(e.target.value)}
                        />
                      </div>
                      <Button
                        type="submit"
                        className="min-h-11"
                        data-testid="portal-update-save-draft-btn"
                        disabled={!updateTitle.trim() || !updateBody.trim() || saveUpdateDraft.isPending}
                      >
                        {t('updateSaveDraftBtn')}
                      </Button>
                    </form>
                  )}

                  {activeLink.updates.length === 0 ? (
                    <p className="py-4 text-center text-sm text-muted-foreground" data-testid="portal-updates-empty">
                      {t('updateEmpty')}
                    </p>
                  ) : (
                    <div className="space-y-2.5" data-testid="portal-updates-list">
                      {activeLink.updates.map((upd) => (
                        <div
                          key={upd.id}
                          data-testid={`portal-update-row-${upd.id}`}
                          className="space-y-2 rounded-lg border border-border bg-card p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="break-words text-sm font-medium text-foreground">{upd.title}</span>
                                <Badge variant={upd.status === 'published' ? 'success' : 'secondary'}>
                                  {upd.status === 'published' ? t('updatePublishedBadge') : t('updateDraftBadge')}
                                </Badge>
                                {upd.aiAssisted && <Badge variant="proposal">{t('updateAiDraftBadge')}</Badge>}
                              </div>
                              {upd.publishedAt && (
                                <p className="text-xs text-muted-foreground">
                                  {t('updatePublishedMeta', {
                                    author: upd.publishedByName ?? t('unknownCreator'),
                                    date: formatDay(upd.publishedAt),
                                  })}
                                </p>
                              )}
                            </div>

                            {canMutateActive && (
                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                {upd.status === 'draft' && (
                                  <>
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="min-h-11"
                                      data-testid={`portal-update-edit-${upd.id}`}
                                      onClick={() => {
                                        setEditingUpdateId(upd.id);
                                        setUpdateTitle(upd.title);
                                        setUpdateBody(upd.bodyMd);
                                        setUpdateAiAssisted(upd.aiAssisted);
                                      }}
                                    >
                                      {t('updateEditBtn')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      className="min-h-11"
                                      data-testid={`portal-update-publish-${upd.id}`}
                                      disabled={publishUpdate.isPending}
                                      onClick={() => setPublishTarget({ id: upd.id, title: upd.title, bodyMd: upd.bodyMd, updatedAt: upd.updatedAt })}
                                    >
                                      {t('updatePublishBtn')}
                                    </Button>
                                  </>
                                )}
                                {upd.status === 'published' && canManageProject && activeLink.state === 'live' && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11"
                                    data-testid={`portal-update-notify-${upd.id}`}
                                    onClick={() => {
                                      composeNonceRef.current += 1;
                                      setNotificationComposeRequest({
                                        nonce: composeNonceRef.current,
                                        targetKind: 'portal_update',
                                        targetId: upd.id,
                                        itemTitle: upd.title,
                                      });
                                    }}
                                  >
                                    {t('updatePostPublishNotifyCta')}
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="min-h-11 text-destructive"
                                  data-testid={`portal-update-delete-${upd.id}`}
                                  disabled={deleteUpdate.isPending}
                                  onClick={() =>
                                    deleteUpdate.mutate({
                                      updateId: upd.id,
                                      idempotencyKey: crypto.randomUUID(),
                                    })
                                  }
                                >
                                  {t('updateDeleteBtn')}
                                </Button>
                              </div>
                            )}
                          </div>
                          <p className="break-words whitespace-pre-line text-xs text-muted-foreground">
                            {upd.bodyMd}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card data-testid="portal-feedback-card">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm">{t('feedbackCardTitle')}</CardTitle>
                  <CardDescription className="text-xs">{t('feedbackCardHint')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <ProjectPortalFeedbackDigestCard
                    key={`${projectId}:${activeLink.id}`}
                    projectId={projectId}
                    portalLinkId={activeLink.id}
                    slug={slug}
                    canWrite={canWrite}
                    canReply={canMutateActive}
                    isArchived={projectStatus === 'archived'}
                    hasFeedback={activeLink.feedback.length > 0}
                    tasks={tasks}
                    onUseDraftReply={(feedbackId, draftReply) => {
                      const fb = activeLink.feedback?.find((item) => item.id === feedbackId);
                      const existingReply = (replyDrafts[feedbackId] ?? fb?.replyBody ?? '').trim();
                      if (existingReply.length > 0 && existingReply !== draftReply.trim()) {
                        setPendingReplyOverwrite({ feedbackId, draftReply });
                        return false;
                      }
                      setReplyDrafts((prev) => ({ ...prev, [feedbackId]: draftReply }));
                      const inputEl = document.getElementById(`portal-feedback-reply-${feedbackId}`);
                      if (inputEl instanceof HTMLInputElement || inputEl instanceof HTMLTextAreaElement) inputEl.focus();
                      return true;
                    }}
                    onOpenTask={onOpenTask}
                  />
                  {activeLink.feedback.length > 0 && (
                    <div
                      role="group"
                      aria-label={t('feedbackFilterLabel')}
                      className="flex flex-wrap items-center gap-2"
                      data-testid="portal-admin-feedback-filters"
                    >
                      {ADMIN_FEEDBACK_FILTERS.map((filterKey) => {
                        const active = feedbackFilter === filterKey;
                        const count = feedbackFilterCounts[filterKey];
                        return (
                          <Button
                            key={filterKey}
                            type="button"
                            size="sm"
                            variant={active ? 'default' : 'outline'}
                            aria-pressed={active}
                            className="min-h-11 gap-1.5"
                            data-testid={`portal-feedback-filter-${filterKey}`}
                            onClick={() => setFeedbackFilter(filterKey)}
                          >
                            <span>{t(`feedbackFilters.${filterKey}`)}</span>
                            <Badge variant={active ? 'secondary' : 'outline'} className="tabular-nums">
                              {count}
                            </Badge>
                          </Button>
                        );
                      })}
                    </div>
                  )}

                  {activeLink.feedback.length === 0 ? (
                    <p className="py-4 text-center text-sm text-muted-foreground" data-testid="portal-feedback-empty">
                      {t('feedbackEmpty')}
                    </p>
                  ) : filteredFeedback.length === 0 ? (
                    <p
                      className="py-4 text-center text-sm text-muted-foreground"
                      data-testid="portal-feedback-filter-empty"
                    >
                      {t('feedbackFilterEmpty')}
                    </p>
                  ) : (
                    <div className="space-y-3" data-testid="portal-feedback-list">
                      {filteredFeedback.map((fb) => {
                        const targetTitle = fb.portalTaskId ? portalTaskTitleById.get(fb.portalTaskId) : undefined;
                        const replyValue = replyDrafts[fb.id] ?? fb.replyBody ?? '';
                        const resolutionNoteValue = resolutionNoteDrafts[fb.id] ?? '';
                        const isResolved = fb.resolutionStatus === 'resolved';
                        const isResolvingOpen = resolvingFeedbackId === fb.id;
                        return (
                          <div
                            key={fb.id}
                            data-testid={`portal-feedback-row-${fb.id}`}
                            className="space-y-2.5 rounded-lg border border-border bg-card p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-medium text-foreground">{fb.authorName}</span>
                                <Badge variant={feedbackVerdictVariant(fb.verdict)}>
                                  {tPublic(`feedbackVerdicts.${fb.verdict}`)}
                                </Badge>
                                <Badge variant="warning" data-testid={`portal-feedback-tainted-${fb.id}`}>
                                  {t('feedbackTaintedBadge')}
                                </Badge>
                                {isResolved && (
                                  <Badge variant="success" data-testid={`portal-feedback-resolved-badge-${fb.id}`}>
                                    {t('feedbackResolvedBadge')}
                                  </Badge>
                                )}
                                {(fb.linkedTaskKey || fb.linkedTaskId) && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="min-h-11 gap-1 px-2.5 text-xs md:min-h-7"
                                    data-testid={`portal-feedback-linked-task-${fb.id}`}
                                    onClick={() => {
                                      if (fb.linkedTaskId && onOpenTask) {
                                        onOpenTask(fb.linkedTaskId);
                                      } else {
                                        notifyProjectViewSelect(projectId, 'board');
                                      }
                                    }}
                                  >
                                    <ProjectIcon name="link" className="size-3.5" />
                                    <span>
                                      {fb.linkedTaskKey
                                        ? t('feedbackLinkedTaskBadge', { taskKey: fb.linkedTaskKey })
                                        : t('feedbackLinkedTaskFallback')}
                                    </span>
                                  </Button>
                                )}
                              </div>
                              <span className="text-xs text-muted-foreground">{formatDay(fb.createdAt)}</span>
                            </div>
                            {targetTitle && (
                              <p className="text-xs text-muted-foreground">
                                {t('feedbackTargetTask', { title: targetTitle })}
                              </p>
                            )}
                            {fb.body && (
                              <p className="break-words whitespace-pre-line text-xs text-foreground">{fb.body}</p>
                            )}
                            {fb.replyBody && fb.repliedAt && (
                              <p className="text-xs text-muted-foreground">
                                {t('feedbackRepliedMeta', {
                                  author: fb.repliedByName ?? t('unknownCreator'),
                                  date: formatDay(fb.repliedAt),
                                })}
                              </p>
                            )}
                            {isResolved && (fb.resolvedAt || fb.resolutionNote) && (
                              <div
                                className="space-y-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                                data-testid={`portal-feedback-resolution-info-${fb.id}`}
                              >
                                {fb.resolvedAt && (
                                  <p>
                                    {t('feedbackResolvedMeta', {
                                      author: fb.resolvedByName ?? t('unknownCreator'),
                                      date: formatDay(fb.resolvedAt),
                                    })}
                                  </p>
                                )}
                                {fb.resolutionNote && (
                                  <p
                                    className="break-words whitespace-pre-line text-foreground"
                                    data-testid={`portal-feedback-resolution-note-${fb.id}`}
                                  >
                                    {fb.resolutionNote}
                                  </p>
                                )}
                              </div>
                            )}
                            {canWrite && (
                              <div
                                className="flex flex-wrap items-center gap-2 pt-0.5"
                                data-testid={`portal-feedback-actions-${fb.id}`}
                              >
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11 md:min-h-8"
                                  data-testid={`portal-feedback-share-comms-${fb.id}`}
                                  disabled={sharingFeedbackIds.has(fb.id)}
                                  onClick={() => {
                                    setSharingFeedbackIds((prev) => new Set(prev).add(fb.id));
                                    shareFeedbackToComms.mutate({
                                      projectId,
                                      feedbackId: fb.id,
                                      idempotencyKey: crypto.randomUUID(),
                                    });
                                  }}
                                >
                                  <ProjectIcon name="cornerDownRight" className="mr-1.5 size-4" />
                                  {t('feedbackShareToCommsBtn')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11 md:min-h-8"
                                  data-testid={`portal-feedback-convert-task-${fb.id}`}
                                  disabled={convertingFeedbackIds.has(fb.id)}
                                  onClick={() => {
                                    setConvertingFeedbackIds((prev) => new Set(prev).add(fb.id));
                                    convertFeedbackToTask.mutate({
                                      projectId,
                                      feedbackId: fb.id,
                                      idempotencyKey: crypto.randomUUID(),
                                    });
                                  }}
                                >
                                  <ProjectIcon name="checklist" className="mr-1.5 size-4" />
                                  {t('feedbackConvertToTaskBtn')}
                                </Button>
                                {!isResolved ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11 md:min-h-8"
                                    data-testid={`portal-feedback-resolve-open-${fb.id}`}
                                    disabled={resolvingIds.has(fb.id)}
                                    onClick={() =>
                                      setResolvingFeedbackId((prev) => (prev === fb.id ? null : fb.id))
                                    }
                                  >
                                    <ProjectIcon name="check" className="mr-1.5 size-4" />
                                    {t('feedbackResolveBtn')}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11 md:min-h-8"
                                    data-testid={`portal-feedback-reopen-btn-${fb.id}`}
                                    disabled={reopeningIds.has(fb.id)}
                                    onClick={() => {
                                      setReopeningIds((prev) => new Set(prev).add(fb.id));
                                      reopenFeedback.mutate({
                                        feedbackId: fb.id,
                                        idempotencyKey: crypto.randomUUID(),
                                      });
                                    }}
                                  >
                                    <ProjectIcon name="repeat" className="mr-1.5 size-4" />
                                    {t('feedbackReopenBtn')}
                                  </Button>
                                )}
                              </div>
                            )}

                            {canWrite && !isResolved && isResolvingOpen && (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  setResolvingIds((prev) => new Set(prev).add(fb.id));
                                  resolveFeedback.mutate({
                                    feedbackId: fb.id,
                                    resolutionNote: resolutionNoteValue.trim() ? resolutionNoteValue.trim() : null,
                                    idempotencyKey: crypto.randomUUID(),
                                  });
                                }}
                                className="space-y-2 rounded-md border border-border bg-muted/25 p-3"
                                data-testid={`portal-feedback-resolve-form-${fb.id}`}
                              >
                                <div className="space-y-1">
                                  <Label htmlFor={`portal-feedback-resolution-note-${fb.id}`}>
                                    {t('feedbackResolutionNoteLabel')}
                                  </Label>
                                  <Input
                                    id={`portal-feedback-resolution-note-${fb.id}`}
                                    data-testid={`portal-feedback-resolution-note-input-${fb.id}`}
                                    value={resolutionNoteValue}
                                    maxLength={PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX}
                                    placeholder={t('feedbackResolutionNotePlaceholder')}
                                    onChange={(e) =>
                                      setResolutionNoteDrafts((prev) => ({ ...prev, [fb.id]: e.target.value }))
                                    }
                                    className="min-h-11"
                                  />
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <Button
                                    type="submit"
                                    size="sm"
                                    className="min-h-11"
                                    data-testid={`portal-feedback-resolve-confirm-${fb.id}`}
                                    disabled={resolvingIds.has(fb.id)}
                                  >
                                    {t('feedbackResolveConfirmBtn')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="min-h-11"
                                    onClick={() => setResolvingFeedbackId(null)}
                                  >
                                    {tc('cancel')}
                                  </Button>
                                </div>
                              </form>
                            )}

                            {canMutateActive && (
                              <div className="space-y-2" data-testid={`portal-feedback-reply-slot-${fb.id}`}>
                                {renderFeedbackReplyAssist?.({
                                  feedback: fb,
                                  portalLinkId: activeLink.id,
                                  projectId,
                                  onInsertDraft: (draft) => {
                                    setReplyDrafts((prev) => ({ ...prev, [fb.id]: draft }));
                                  },
                                })}
                                <form
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    const trimmedReply = replyValue.trim();
                                    if (!trimmedReply) return;
                                    replyFeedback.mutate({
                                      feedbackId: fb.id,
                                      replyBody: trimmedReply,
                                      idempotencyKey: crypto.randomUUID(),
                                    });
                                  }}
                                  className="flex flex-col gap-2 sm:flex-row sm:items-end"
                                >
                                  <div className="flex-1 space-y-1">
                                    <Label htmlFor={`portal-feedback-reply-${fb.id}`}>{t('feedbackReplyLabel')}</Label>
                                    <Input
                                      id={`portal-feedback-reply-${fb.id}`}
                                      data-testid={`portal-feedback-reply-input-${fb.id}`}
                                      value={replyValue}
                                      maxLength={PROJECT_PORTAL_FEEDBACK_BODY_MAX}
                                      placeholder={t('feedbackReplyPlaceholder')}
                                      onChange={(e) =>
                                        setReplyDrafts((prev) => ({ ...prev, [fb.id]: e.target.value }))
                                      }
                                      className="min-h-11"
                                    />
                                  </div>
                                  <Button
                                    type="submit"
                                    variant="outline"
                                    className="min-h-11 shrink-0"
                                    data-testid={`portal-feedback-reply-btn-${fb.id}`}
                                    disabled={!replyValue.trim() || replyFeedback.isPending}
                                  >
                                    {t('feedbackReplyBtn')}
                                  </Button>
                                </form>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      )}

      {createOpen && (
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) {
            createLink.reset();
            setCreateEmailError(null);
            setNewWikiNotebookId('');
          }
        }}
      >
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('createDialogTitle')}</DialogTitle>
            <DialogDescription>{t('createDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="portal-create-label">{t('labelField')}</Label>
              <Input
                id="portal-create-label"
                data-testid="portal-create-label"
                value={newLabel}
                maxLength={PROJECT_PORTAL_LABEL_MAX}
                required
                placeholder={t('labelPlaceholder')}
                onChange={(e) => setNewLabel(e.target.value)}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="portal-create-expiry">{t('expiryDaysField')}</Label>
              <Input
                id="portal-create-expiry"
                data-testid="portal-create-expiry"
                type="number"
                min={PROJECT_PORTAL_EXPIRY_DAYS_MIN}
                max={PROJECT_PORTAL_EXPIRY_DAYS_MAX}
                value={newExpiryDays}
                onChange={(e) => setNewExpiryDays(e.target.value)}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={createAllowedEmailsField.id}>
                {t('allowedEmailsTitle', { max: PROJECT_PORTAL_EMAILS_MAX })}
              </Label>
              {createEmailError && (
                <ErrorText id={fieldErrorId(createAllowedEmailsField.id)}>{createEmailError}</ErrorText>
              )}
              <Textarea
                {...createAllowedEmailsField}
                data-testid="portal-create-allowed-emails"
                rows={2}
                value={newAllowedEmailsText}
                placeholder={t('allowedEmailsPlaceholder')}
                onChange={(e) => {
                  setNewAllowedEmailsText(e.target.value);
                  if (createEmailError) setCreateEmailError(null);
                }}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                <Checkbox
                  checked={newShowDueDate}
                  onCheckedChange={(checked) => setNewShowDueDate(checked === true)}
                />
                <span>{t('showDueDateLabel')}</span>
              </label>
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                <Checkbox
                  data-testid="portal-create-feedback-toggle"
                  checked={newAllowFeedback}
                  onCheckedChange={(checked) => setNewAllowFeedback(checked === true)}
                />
                <span>{t('allowClientFeedbackLabel')}</span>
              </label>
              {canManageProject && (
                <>
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                    <Checkbox
                      data-testid="portal-create-csat-toggle"
                      checked={newAllowHandoverCsat}
                      onCheckedChange={(checked) => setNewAllowHandoverCsat(checked === true)}
                    />
                    <span>{t('allowHandoverCsatLabel')}</span>
                  </label>
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                    <Checkbox
                      data-testid="portal-create-warranty-card-toggle"
                      checked={newShowWarrantyCard}
                      onCheckedChange={(checked) => setNewShowWarrantyCard(checked === true)}
                    />
                    <span>{t('showWarrantyCardLabel')}</span>
                  </label>
                  <div className="space-y-0.5">
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                      <Checkbox
                        data-testid="portal-create-defect-intake-toggle"
                        checked={projectVisibility === 'private' ? false : newAllowDefectIntake}
                        disabled={projectVisibility === 'private'}
                        onCheckedChange={(checked) => setNewAllowDefectIntake(checked === true)}
                      />
                      <span>{t('allowDefectIntakeLabel')}</span>
                    </label>
                    {projectVisibility === 'private' && (
                      <p className="pl-7 text-xs text-muted-foreground">
                        {t('allowDefectIntakePrivateHint')}
                      </p>
                    )}
                  </div>
                </>
              )}
              {canManageProject && projectBillingMode === 'retainer' && (
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                  <Checkbox
                    data-testid="portal-create-retainer-toggle"
                    checked={newShowRetainerStatement}
                    onCheckedChange={(checked) => setNewShowRetainerStatement(checked === true)}
                  />
                  <span>{t('showRetainerStatementLabel')}</span>
                </label>
              )}
              {isOrgAdmin && (
                <div className="space-y-2 rounded-lg border border-border bg-muted/25 p-3">
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                    <Checkbox
                      data-testid="portal-create-payment-strip-toggle"
                      checked={newShowPaymentStrip}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        setNewShowPaymentStrip(next);
                        if (!next) {
                          setNewPaymentBankAccountId('');
                        }
                      }}
                    />
                    <span>{t('showPaymentStripLabel')}</span>
                  </label>
                  {newShowPaymentStrip && (
                    <div className="space-y-1.5">
                      <Label htmlFor="portal-create-payment-bank">{t('paymentBankLabel')}</Label>
                      <NativeSelect
                        id="portal-create-payment-bank"
                        data-testid="portal-create-payment-bank"
                        value={newPaymentBankAccountId}
                        disabled={paymentBankOptions?.financeAvailable === false}
                        onChange={(e) => setNewPaymentBankAccountId(e.target.value)}
                        className="w-full [&>select]:min-h-11"
                      >
                        <NativeSelectOption value="">{t('paymentBankNoneOption')}</NativeSelectOption>
                        {(paymentBankOptions?.banks ?? []).map((bank) => {
                          const bankLabel = [
                            bank.bankName || bank.bankCode || bank.bankAccount,
                            bank.accountNumber,
                            !bank.vietQrSupported ? t('paymentBankNoVietQrTag') : null,
                          ]
                            .filter(Boolean)
                            .join(' - ');
                          return (
                            <NativeSelectOption key={bank.id} value={bank.id}>
                              {bankLabel}
                            </NativeSelectOption>
                          );
                        })}
                      </NativeSelect>
                      {paymentBankOptions && !paymentBankOptions.financeAvailable && (
                        <p className="text-xs text-muted-foreground">{t('paymentBankFinanceOffHint')}</p>
                      )}
                      {paymentBankOptions &&
                        paymentBankOptions.financeAvailable &&
                        !paymentBankOptions.banks.some((bank) => bank.vietQrSupported) && (
                          <p className="text-xs text-muted-foreground">{t('paymentBankEmptyHint')}</p>
                        )}
                    </div>
                  )}
                </div>
              )}
            </div>
            {(notesAvailable || (sharedNotebooks && sharedNotebooks.length > 0)) && (
              <div className="space-y-1.5">
                <Label htmlFor="portal-create-wiki-guide">{t('wikiGuideLabel')}</Label>
                <NativeSelect
                  id="portal-create-wiki-guide"
                  data-testid="portal-create-wiki-guide"
                  value={newWikiNotebookId}
                  onChange={(e) => setNewWikiNotebookId(e.target.value)}
                  className="min-h-11"
                >
                  <NativeSelectOption value="">{t('wikiGuideNoneOption')}</NativeSelectOption>
                  {(sharedNotebooks ?? []).map((nb) => (
                    <NativeSelectOption key={nb.id} value={nb.id}>
                      {nb.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <p className="text-xs text-muted-foreground">{t('wikiGuideHint')}</p>
              </div>
            )}
            {Boolean(createLink.error) && (
              <div data-testid="portal-create-link-error">
                <ErrorText>{errorMessage(createLink.error)}</ErrorText>
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => {
                  createLink.reset();
                  setCreateEmailError(null);
                  setNewShowPaymentStrip(false);
                  setNewPaymentBankAccountId('');
                  setNewShowRetainerStatement(false);
                  setNewAllowHandoverCsat(false);
                  setNewShowWarrantyCard(false);
                  setNewAllowDefectIntake(false);
                  setNewWikiNotebookId('');
                  setCreateOpen(false);
                }}
              >
                {tc('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" disabled={createLink.isPending || !newLabel.trim()}>
                {t('createSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      )}

      {tokenDialog !== null && (
      <Dialog open={tokenDialog !== null} onOpenChange={(open) => !open && setTokenDialog(null)}>
        <DialogContent closeLabel={tc('close')} data-testid="portal-one-time-token-dialog">
          <DialogHeader>
            <DialogTitle>
              {tokenDialog.rotated ? t('tokenDialogRotatedTitle') : t('tokenDialogCreatedTitle')}
            </DialogTitle>
            <DialogDescription>{t('tokenDialogWarning')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-xs font-medium text-muted-foreground">{tokenDialog.label}</p>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
              <Input
                ref={tokenFieldRef}
                readOnly
                value={tokenDialog.url}
                data-testid="portal-one-time-url"
                className="min-h-11 min-w-0 flex-1 font-mono text-xs sm:min-w-48"
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  className="min-h-11 shrink-0"
                  data-testid="portal-copy-url-btn"
                  onClick={() => void handleCopyToken()}
                >
                  <ProjectIcon name={copied ? 'check' : 'template'} className="mr-1.5 size-4" />
                  {copied ? t('copiedBtn') : t('copyBtn')}
                </Button>
                <ProjectNativeShareButton
                  url={tokenDialog.url}
                  title={tokenDialog.label}
                  label={t('shareBtn')}
                  ariaLabel={t('shareAriaLabel', { label: tokenDialog.label })}
                  sharedToast={t('sharedToast')}
                  copiedToast={t('copiedToast')}
                  failedToast={t('shareFailedToast')}
                  testId="portal-share-url-btn"
                  onShared={() => setCopied(false)}
                  onCopied={() => setCopied(true)}
                  createStaleCheck={() => {
                    const ctx = capturePortalOrgEpochContext(queryClient);
                    return () => !isSamePortalOrgEpochContext(queryClient, ctx);
                  }}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setTokenDialog(null)}>
              {tc('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {editingPortalTask !== null && (
      <Dialog
        open={editingPortalTask !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditingPortalTask(null);
            updateTask.reset();
          }
        }}
      >
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('editDialogTitle')}</DialogTitle>
            <DialogDescription>{t('editDialogDesc')}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateTask.mutate({
                portalTaskId: editingPortalTask.id,
                clientTitle: editClientTitle.trim() ? editClientTitle.trim() : null,
                clientSummary: editClientSummary.trim() ? editClientSummary.trim() : null,
                approvalRequired: editApprovalRequired,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <Label htmlFor="portal-edit-client-title">{t('clientTitleLabel')}</Label>
              <Input
                id="portal-edit-client-title"
                value={editClientTitle}
                maxLength={PROJECT_PORTAL_TASK_TITLE_MAX}
                placeholder={editingPortalTask.taskTitle ?? t('clientTitlePlaceholder')}
                aria-describedby="portal-edit-client-sees"
                onChange={(e) => setEditClientTitle(e.target.value)}
                className="min-h-11"
              />
              <p id="portal-edit-client-sees" className="text-xs text-foreground/80 empty:hidden" data-testid="portal-edit-client-sees">
                {editClientTitle.trim()
                  ? t('clientSeesTitle', { title: editClientTitle.trim() })
                  : clientTitleRequired.has(editingPortalTask.taskId)
                    ? t('clientTitleRequiredNote')
                    : editingPortalTask.taskTitle
                      ? t('clientSeesTitle', { title: editingPortalTask.taskTitle })
                      : ''}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="portal-edit-client-summary">{t('clientSummaryLabel')}</Label>
              <Textarea
                id="portal-edit-client-summary"
                value={editClientSummary}
                maxLength={PROJECT_PORTAL_TASK_SUMMARY_MAX}
                rows={4}
                placeholder={t('clientSummaryPlaceholder')}
                onChange={(e) => setEditClientSummary(e.target.value)}
              />
            </div>
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                data-testid="portal-edit-approval-required-toggle"
                checked={editApprovalRequired}
                onCheckedChange={(checked) => setEditApprovalRequired(checked === true)}
              />
              <span>{t('approvalRequiredLabel')}</span>
            </label>
            {Boolean(updateTask.error) && (
              <div data-testid="portal-edit-task-error">
                <ErrorText>{errorMessage(updateTask.error)}</ErrorText>
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => {
                  setEditingPortalTask(null);
                  updateTask.reset();
                }}
              >
                {tc('cancel')}
              </Button>
              <Button type="submit" className="min-h-11" disabled={updateTask.isPending}>
                {t('saveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      )}

      {publishTarget !== null && (
      <Dialog open={publishTarget !== null} onOpenChange={(open) => !open && setPublishTarget(null)}>
        <DialogContent closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('publishConfirmTitle')}</DialogTitle>
            <DialogDescription>{t('publishConfirmBody')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3" data-testid="portal-update-publish-preview">
            <p className="break-words text-sm font-medium text-foreground">{publishTarget.title}</p>
            <p
              className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-sm text-foreground"
              role="region"
              aria-label={t('publishConfirmBodyLabel')}
              tabIndex={0}
            >
              {publishTarget.bodyMd}
            </p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setPublishTarget(null)}>
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              data-testid="portal-update-publish-confirm"
              disabled={publishUpdate.isPending}
              onClick={() => {
                publishUpdate.mutate({ updateId: publishTarget.id, expectedUpdatedAt: publishTarget.updatedAt, idempotencyKey: crypto.randomUUID() });
                setPublishTarget(null);
              }}
            >
              {t('updatePublishBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}

      {rotateTarget !== null && (
      <ConfirmDialog
        open={rotateTarget !== null}
        onOpenChange={(open) => !open && setRotateTarget(null)}
        title={t('rotateConfirmTitle')}
        description={t('rotateConfirmBody', { label: rotateTarget.label })}
        confirm={t('rotateBtn')}
        onConfirm={() => {
          rotateLink.mutate({
            portalLinkId: rotateTarget.id,
          });
        }}
      />
      )}

      {revokeTarget !== null && (
      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        title={t('revokeConfirmTitle')}
        description={t('revokeConfirmBody', { label: revokeTarget.label })}
        confirm={t('revokeBtn')}
        destructive
        onConfirm={() => {
          revokeLink.mutate({
            portalLinkId: revokeTarget.id,
            idempotencyKey: crypto.randomUUID(),
          });
        }}
      />
      )}

      {pendingReplyOverwrite !== null && (
      <Dialog
        open={pendingReplyOverwrite !== null}
        onOpenChange={(open) => !open && setPendingReplyOverwrite(null)}
      >
        <DialogContent closeLabel={tc('close')} data-testid="portal-feedback-reply-overwrite-dialog">
          <DialogHeader>
            <DialogTitle>{t('feedbackDigestReplaceReplyTitle')}</DialogTitle>
            <DialogDescription>{t('feedbackDigestReplaceReplyBody')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              data-testid="portal-feedback-reply-overwrite-cancel"
              onClick={() => setPendingReplyOverwrite(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              data-testid="portal-feedback-reply-overwrite-confirm"
              onClick={() => {
                const target = pendingReplyOverwrite;
                setPendingReplyOverwrite(null);
                if (!target) return;
                setReplyDrafts((prev) => ({ ...prev, [target.feedbackId]: target.draftReply }));
                const inputEl = document.getElementById(`portal-feedback-reply-${target.feedbackId}`);
                if (inputEl instanceof HTMLInputElement || inputEl instanceof HTMLTextAreaElement) inputEl.focus();
                toast(t('feedbackDigestReplyPrefilledToast'), 'success');
              }}
            >
              {t('feedbackDigestReplaceReplyConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      )}
    </div>
  );
}

export function ProjectPortalPanel({
  projectId,
  projectName,
  orgName,
  projectStatus,
  slug,
  tasks,
  onOpenTask,
  isOrgAdmin = false,
  projectBillingMode = null,
  projectVisibility = 'org',
}: {
  projectId: string;
  projectName?: string | undefined;
  orgName?: string | undefined;
  projectStatus: ProjectStatus;
  slug?: string | undefined;
  tasks: readonly ProjectTaskCard[];
  onOpenTask?: ((taskId: string) => void) | undefined;
  isOrgAdmin?: boolean | undefined;
  projectBillingMode?: ProjectBillingMode | null | undefined;
  projectVisibility?: ProjectVisibility | undefined;
}) {
  const query = useQuery(orpc.projects.portal.linkList.queryOptions({ input: { projectId } }));
  const hasNotes = notesInstalled();
  const notebooksQuery = useQuery({
    ...orpc.notes.notebooks.list.queryOptions({ input: {} }),
    enabled: hasNotes,
  });
  const bankOptionsQuery = useQuery({
    ...orpc.projects.portal.paymentBankOptions.queryOptions({ input: { projectId } }),
    enabled: Boolean(isOrgAdmin) && Boolean(projectId),
  });
  const sharedNotebooks = useMemo(
    () => (notebooksQuery.data?.notebooks ?? []).filter((nb) => nb.visibility === 'org'),
    [notebooksQuery.data?.notebooks],
  );
  return (
    <ProjectPortalPanelView
      projectId={projectId}
      projectName={projectName}
      orgName={orgName}
      projectStatus={projectStatus}
      slug={slug}
      data={query.data}
      isPending={query.isPending}
      error={query.error}
      tasks={tasks}
      sharedNotebooks={sharedNotebooks}
      notesAvailable={hasNotes}
      isOrgAdmin={isOrgAdmin}
      projectBillingMode={projectBillingMode}
      projectVisibility={projectVisibility}
      paymentBankOptions={isOrgAdmin ? bankOptionsQuery.data : undefined}
      onRefresh={() => void query.refetch()}
      onOpenTask={onOpenTask}
      renderFeedbackReplyAssist={({ feedback, onInsertDraft }) => (
        <PortalFeedbackVyReplyBar
          projectId={projectId}
          feedbackId={feedback.id}
          slug={slug}
          disabled={projectStatus === 'archived'}
          onPrefillReply={onInsertDraft}
        />
      )}
      renderNotificationAiDraft={({
        projectId: slotProjectId,
        portalLinkId: slotPortalLinkId,
        targetKind,
        targetId,
        channel,
        onApplyDraft,
      }) => (
        <PortalNotificationVyBar
          slug={slug}
          projectId={slotProjectId}
          portalLinkId={slotPortalLinkId}
          targetKind={targetKind}
          targetId={targetId}
          channel={channel}
          disabled={projectStatus === 'archived'}
          onApplyDraft={onApplyDraft}
        />
      )}
    />
  );
}
