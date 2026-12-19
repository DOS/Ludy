// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32B Slice 3 (#10331): Standalone metered @Vy Missing-Docs Reminder Drafter card
// for the Project Client Portal tab.
// - Zero queries on mount; calls projects.portal.docRequests.reminderDraft only on explicit click.
// - Renders ProposalSurface + CoworkerAttribution (coworker="gm"), provenance badge, editable Zalo & Email
//   fields, and explicit copy buttons. Zero DB writes and zero auto-send.
// - Strictly discards stale responses across org switch, project switch, link change, cache-epoch bump,
//   newer request sequence, or unmount.
import { useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_PORTAL_DOC_REMINDER_EMAIL_BODY_MAX,
  PROJECT_PORTAL_DOC_REMINDER_EMAIL_SUBJECT_MAX,
  PROJECT_PORTAL_DOC_REMINDER_ZALO_MAX,
  type ProjectPortalDocReminderAiState,
  type ProjectPortalDocReminderTone,
  type ProjectPortalDocRequestReminderDraftResult,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  captureCurrentOrg,
  isSameProjectOrgEpoch,
  type ProjectOrgEpochGuard,
} from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface ProjectPortalDocReminderVyCardProps {
  slug: string;
  projectId: string;
  projectStatus: ProjectStatus;
  portalLinkId?: string | undefined;
  canWrite?: boolean | undefined;
}

type DocReminderFallbackNoticeKey =
  | 'fallbackEmpty'
  | 'fallbackForbidden'
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackUnavailable';

export function resolveDocReminderFallbackNoticeKey(
  aiState: ProjectPortalDocReminderAiState,
): DocReminderFallbackNoticeKey | null {
  switch (aiState) {
    case 'empty':
      return 'fallbackEmpty';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'refused':
      return 'fallbackRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'used':
      return null;
  }
}

export function formatReminderEmailForClipboard(
  subjectLabel: string,
  subject: string,
  body: string,
): string {
  const cleanSubject = subject.trim();
  const cleanBody = body.trim();
  if (!cleanSubject) return cleanBody;
  if (!cleanBody) return `${subjectLabel}: ${cleanSubject}`;
  return `${subjectLabel}: ${cleanSubject}\n\n${cleanBody}`;
}

export function ProjectPortalDocReminderVyCard({
  slug,
  projectId,
  projectStatus,
  portalLinkId,
  canWrite = true,
}: ProjectPortalDocReminderVyCardProps) {
  const t = useTranslations('projects.portal.docReminder');
  const locale = useLocale();
  const resolvedLocale: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const ids = useId();
  const zaloInputId = `${ids}-zalo`;
  const emailSubjectId = `${ids}-email-subject`;
  const emailBodyId = `${ids}-email-body`;

  const [tone, setTone] = useState<ProjectPortalDocReminderTone>('polite');
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectPortalDocRequestReminderDraftResult | null>(null);
  const [zaloDraft, setZaloDraft] = useState('');
  const [emailSubjectDraft, setEmailSubjectDraft] = useState('');
  const [emailBodyDraft, setEmailBodyDraft] = useState('');

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef({ slug, projectId, portalLinkId });
  scopeRef.current = { slug, projectId, portalLinkId };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
    setZaloDraft('');
    setEmailSubjectDraft('');
    setEmailBodyDraft('');
  }, [slug, projectId, portalLinkId]);

  const isArchived = projectStatus === 'archived';
  const isDisabled = pending || isArchived || !canWrite;

  const handleDraft = async () => {
    if (isDisabled) return;
    const reqSeq = requestSeqRef.current + 1;
    requestSeqRef.current = reqSeq;

    const capturedSlug = slug;
    const capturedProjectId = projectId;
    const capturedPortalLinkId = portalLinkId;
    const guard: ProjectOrgEpochGuard = {
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(queryClient),
    };

    setPending(true);
    setErrorText(null);

    try {
      const response = await clientForOrg(capturedSlug).projects.portal.docRequests.reminderDraft({
        projectId: capturedProjectId,
        ...(capturedPortalLinkId ? { portalLinkId: capturedPortalLinkId } : {}),
        tone,
        locale: resolvedLocale,
      });

      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.portalLinkId === capturedPortalLinkId &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setResult(response);
      setZaloDraft(response.zaloMessage);
      setEmailSubjectDraft(response.emailSubject);
      setEmailBodyDraft(response.emailBody);
      setPending(false);
    } catch (err: unknown) {
      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.portalLinkId === capturedPortalLinkId &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setErrorText(errorMessage(err));
      setPending(false);
    }
  };

  const handleCopyZalo = async () => {
    const text = zaloDraft.trim();
    if (!text) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast(t('copiedZaloToast'), 'success');
      } else {
        toast(t('copyFailedToast'), 'error');
      }
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleCopyEmail = async () => {
    const formatted = formatReminderEmailForClipboard(
      t('emailSubjectCopyPrefix'),
      emailSubjectDraft,
      emailBodyDraft,
    );
    if (!formatted) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(formatted);
        toast(t('copiedEmailToast'), 'success');
      } else {
        toast(t('copyFailedToast'), 'error');
      }
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleDismiss = () => {
    requestSeqRef.current += 1;
    setPending(false);
    setErrorText(null);
    setResult(null);
    setZaloDraft('');
    setEmailSubjectDraft('');
    setEmailBodyDraft('');
  };

  const fallbackKey = result ? resolveDocReminderFallbackNoticeKey(result.aiState) : null;
  const hasDraftFields =
    result !== null &&
    result.aiState !== 'forbidden' &&
    (zaloDraft.length > 0 || emailSubjectDraft.length > 0 || emailBodyDraft.length > 0);

  return (
    <section
      aria-label={t('regionLabel')}
      data-testid="portal-doc-reminder-vy-card"
      className="space-y-3 rounded-xl border border-border bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('toneGroupLabel')}
            className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
          >
            <Button
              type="button"
              size="sm"
              variant={tone === 'polite' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3 text-xs"
              aria-pressed={tone === 'polite'}
              disabled={pending}
              data-testid="portal-doc-reminder-tone-polite"
              onClick={() => setTone('polite')}
            >
              {t('tonePolite')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={tone === 'firm' ? 'secondary' : 'ghost'}
              className="min-h-11 px-3 text-xs"
              aria-pressed={tone === 'firm'}
              disabled={pending}
              data-testid="portal-doc-reminder-tone-firm"
              onClick={() => setTone('firm')}
            >
              {t('toneFirm')}
            </Button>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 px-3"
            loading={pending}
            disabled={isDisabled}
            data-testid="portal-doc-reminder-trigger"
            onClick={() => {
              void handleDraft();
            }}
          >
            <ProjectIcon name="sparkles" className="size-4" />
            <span>{pending ? t('loading') : t('triggerButton')}</span>
          </Button>
        </div>
      </div>

      {isArchived && (
        <p className="text-xs text-muted-foreground" data-testid="portal-doc-reminder-archived-hint">
          {t('archivedHint')}
        </p>
      )}

      {!isArchived && !canWrite && (
        <p className="text-xs text-muted-foreground" data-testid="portal-doc-reminder-viewer-hint">
          {t('viewerHint')}
        </p>
      )}

      {errorText && (
        <div data-testid="portal-doc-reminder-error">
          <ErrorText>{errorText}</ErrorText>
        </div>
      )}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid="portal-doc-reminder-surface"
          className="space-y-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <CoworkerAttribution
              coworker="gm"
              title={t('proposalTitle')}
              titleAs="h3"
              badgeLabel={result.aiState === 'used' ? t('badgeAi') : t('badgeDeterministic')}
              badgeVariant={result.aiState === 'used' ? 'proposal' : 'secondary'}
              badgeTestId="portal-doc-reminder-provenance-badge"
              tag={result.aiState === 'used' ? 'ai' : 'rule'}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 px-3 text-xs"
              data-testid="portal-doc-reminder-dismiss"
              onClick={handleDismiss}
            >
              {t('dismissButton')}
            </Button>
          </div>

          {fallbackKey && (
            <p
              className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
              role="status"
              data-testid="portal-doc-reminder-fallback-notice"
            >
              {t(fallbackKey)}
            </p>
          )}

          {result.missingCount > 0 && (
            <div className="flex flex-wrap items-center gap-2" data-testid="portal-doc-reminder-stats">
              <Badge variant="outline">{t('statMissing', { count: String(result.missingCount) })}</Badge>
              {result.overdueCount > 0 && (
                <Badge variant="warning">{t('statOverdue', { count: String(result.overdueCount) })}</Badge>
              )}
              {result.reuploadCount > 0 && (
                <Badge variant="secondary">{t('statReupload', { count: String(result.reuploadCount) })}</Badge>
              )}
            </div>
          )}

          {hasDraftFields && (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground" data-testid="portal-doc-reminder-safety-hint">
                {t('safetyHint')}
              </p>

              <div className="space-y-1.5">
                <Label htmlFor={zaloInputId} className="text-xs font-medium text-foreground">
                  {t('zaloLabel')}
                </Label>
                <Textarea
                  id={zaloInputId}
                  rows={4}
                  maxLength={PROJECT_PORTAL_DOC_REMINDER_ZALO_MAX}
                  value={zaloDraft}
                  onChange={(e) => setZaloDraft(e.target.value)}
                  data-testid="portal-doc-reminder-zalo-input"
                  className="bg-background text-sm text-foreground"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={emailSubjectId} className="text-xs font-medium text-foreground">
                  {t('emailSubjectLabel')}
                </Label>
                <Input
                  id={emailSubjectId}
                  maxLength={PROJECT_PORTAL_DOC_REMINDER_EMAIL_SUBJECT_MAX}
                  value={emailSubjectDraft}
                  onChange={(e) => setEmailSubjectDraft(e.target.value)}
                  data-testid="portal-doc-reminder-email-subject-input"
                  className="bg-background text-sm text-foreground"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={emailBodyId} className="text-xs font-medium text-foreground">
                  {t('emailBodyLabel')}
                </Label>
                <Textarea
                  id={emailBodyId}
                  rows={6}
                  maxLength={PROJECT_PORTAL_DOC_REMINDER_EMAIL_BODY_MAX}
                  value={emailBodyDraft}
                  onChange={(e) => setEmailBodyDraft(e.target.value)}
                  data-testid="portal-doc-reminder-email-body-input"
                  className="bg-background text-sm text-foreground"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="min-h-11 gap-1.5 px-4"
                  disabled={zaloDraft.trim().length === 0}
                  data-testid="portal-doc-reminder-copy-zalo"
                  onClick={() => {
                    void handleCopyZalo();
                  }}
                >
                  <ProjectIcon name="template" className="size-4" />
                  <span>{t('copyZaloButton')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 gap-1.5 px-4"
                  disabled={emailSubjectDraft.trim().length === 0 && emailBodyDraft.trim().length === 0}
                  data-testid="portal-doc-reminder-copy-email"
                  onClick={() => {
                    void handleCopyEmail();
                  }}
                >
                  <ProjectIcon name="file" className="size-4" />
                  <span>{t('copyEmailButton')}</span>
                </Button>
              </div>
            </div>
          )}
        </ProposalSurface>
      )}
    </section>
  );
}
