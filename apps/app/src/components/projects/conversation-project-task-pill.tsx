// SPDX-License-Identifier: AGPL-3.0-only
// Engage/Email thread header Live Task Status Pill & 1-Click Convert button (Wave 35B Slice 2, #10867).
// Mounted conditionally inside conversation-inbox.tsx ONLY when the projects module is installed and thread content is visible.
// Works 100% with AI off; "Mark client notified" strictly records manual follow-up and NEVER auto-sends any customer message.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ConversationKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { SendToTriageDialog } from '../send-to-triage-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { ProjectTriageResolutionDraftDialog } from './project-triage-resolution-draft-dialog.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  computeTriageSlaCountdown,
  invalidateTicketLoopQueries,
  linkedTaskIdOf,
  resolveTriagePillStatus,
  selectPrimaryConversationTriageItem,
  triageSlaBadgeVariant,
  triageSlaMessageKey,
  useProjectsModuleInstalled,
  type ChannelProvider,
} from '../../lib/project-triage-ticket-loop.ts';
import { toast } from '../../lib/toast.ts';

export interface ConversationProjectTaskPillProps {
  slug: string;
  conversationId: string;
  conversationKind?: ConversationKind | undefined;
  channelProvider?: ChannelProvider | undefined;
  defaultTitle: string;
  sourceMessageId?: string | undefined;
  canWrite: boolean;
  paused?: boolean | undefined;
  /** Optional clock override for deterministic tests. */
  nowMs?: number | undefined;
}

export function ConversationProjectTaskPill({
  slug,
  conversationId,
  conversationKind,
  channelProvider,
  defaultTitle,
  sourceMessageId,
  canWrite,
  paused = false,
  nowMs,
}: ConversationProjectTaskPillProps) {
  const t = useTranslations('projects.triage');
  const projectsEnabled = useProjectsModuleInstalled();
  const [resolutionDraftOpen, setResolutionDraftOpen] = useState(false);
  const notifyKeyRef = useRef<{ itemId: string; key: string } | null>(null);

  const byConvQuery = useQuery({
    ...orpc.projects.triage.byConversation.queryOptions({ input: { conversationId } }),
    enabled: projectsEnabled && !paused && Boolean(conversationId),
    retry: false,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });

  const markNotifiedMutation = useMutation(
    orpc.projects.triage.markClientNotified.mutationOptions({
      onSuccess: () => {
        notifyKeyRef.current = null;
        invalidateTicketLoopQueries(queryClient);
        toast(t('ticketLoop.toast.markedNotified'), 'success');
      },
    }),
  );

  const resetMarkNotifiedRef = useRef(markNotifiedMutation.reset);
  resetMarkNotifiedRef.current = markNotifiedMutation.reset;

  useEffect(() => {
    setResolutionDraftOpen(false);
    notifyKeyRef.current = null;
    resetMarkNotifiedRef.current();
  }, [conversationId]);

  if (!projectsEnabled) return null;
  if (byConvQuery.isError) return null;

  const items = byConvQuery.data?.items ?? [];
  const primary = selectPrimaryConversationTriageItem(items);

  if (!primary) {
    if (byConvQuery.isLoading || !canWrite) return null;
    return (
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="region"
        aria-label={t('ticketLoop.header.regionLabel')}
        data-testid="conversation-project-task-pill-empty"
      >
        <SendToTriageDialog
          slug={slug}
          sourceType="kernel.conversation"
          sourceId={conversationId}
          sourceMessageId={sourceMessageId}
          channelProvider={channelProvider}
          defaultTitle={defaultTitle}
          canWrite={canWrite}
          size="sm"
          variant="outline"
          triggerLabel={t('ticketLoop.header.convertBtn')}
          triggerClassName="min-h-11"
          buttonTestId="conversation-project-convert-btn"
        />
      </div>
    );
  }

  const statusInfo = resolveTriagePillStatus(primary);
  const slaCountdown = computeTriageSlaCountdown(primary, nowMs);
  const linkedTaskId = linkedTaskIdOf(primary);
  const extraCount = items.length - 1;
  const displayTitle = primary.linkedTask?.title ?? primary.title;

  const handleMarkNotified = () => {
    if (notifyKeyRef.current?.itemId !== primary.id) {
      notifyKeyRef.current = { itemId: primary.id, key: crypto.randomUUID() };
    }
    markNotifiedMutation.mutate({
      triageItemId: primary.id,
      idempotencyKey: notifyKeyRef.current.key,
    });
  };

  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      role="region"
      aria-label={t('ticketLoop.header.regionLabel')}
      data-testid="conversation-project-task-pill"
    >
      <Link
        to="/$slug/projects/$id"
        params={{ slug, id: primary.projectId }}
        search={(linkedTaskId ? { task: linkedTaskId } : { view: 'triage' }) as never}
        aria-label={
          linkedTaskId
            ? t('ticketLoop.header.openTaskAria', { title: displayTitle })
            : t('ticketLoop.header.openTriageAria', { title: displayTitle })
        }
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        data-testid="conversation-project-task-link"
      >
        <Badge variant="outline" data-testid="conversation-project-task-channel">
          {t(`ticketLoop.channels.${primary.sourceChannel}`)}
        </Badge>
        <Badge variant={statusInfo.variant} data-testid="conversation-project-task-status">
          {t(`ticketLoop.taskStatuses.${statusInfo.key}`)}
        </Badge>
        <span className="max-w-44 truncate font-medium">{displayTitle}</span>
        {extraCount > 0 && (
          <Badge variant="secondary" className="tabular-nums" data-testid="conversation-project-task-extra">
            {t('ticketLoop.header.moreCount', { count: String(extraCount) })}
          </Badge>
        )}
      </Link>

      {slaCountdown && (
        <Badge
          variant={triageSlaBadgeVariant(slaCountdown.state)}
          className="tabular-nums"
          data-testid="conversation-project-task-sla"
        >
          {t(`ticketLoop.sla.${triageSlaMessageKey(slaCountdown)}`, {
            count: String(slaCountdown.value),
          })}
        </Badge>
      )}

      {primary.readyToNotifyClient && canWrite && (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            onClick={() => setResolutionDraftOpen(true)}
            data-testid="conversation-draft-client-reply-btn"
          >
            {t('ticketLoop.resolutionDraft.openBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11 border border-success/40 bg-success/10 text-success hover:bg-success/20"
            loading={markNotifiedMutation.isPending}
            onClick={handleMarkNotified}
            data-testid="conversation-mark-client-notified-btn"
          >
            {t('ticketLoop.header.markNotifiedBtn')}
          </Button>
        </>
      )}

      {resolutionDraftOpen && (
        <ProjectTriageResolutionDraftDialog
          open={resolutionDraftOpen}
          onOpenChange={setResolutionDraftOpen}
          orgSlug={slug}
          triageItem={primary}
          mode="in-thread"
          conversationKind={conversationKind}
          canWrite={canWrite}
        />
      )}

      {canWrite && (
        <SendToTriageDialog
          slug={slug}
          sourceType="kernel.conversation"
          sourceId={conversationId}
          sourceMessageId={sourceMessageId}
          channelProvider={channelProvider}
          defaultTitle={defaultTitle}
          canWrite={canWrite}
          size="sm"
          variant="ghost"
          triggerLabel={t('ticketLoop.header.addAnotherBtn')}
          triggerClassName="min-h-11"
          buttonTestId="conversation-project-add-another-btn"
        />
      )}

      {markNotifiedMutation.error && <ErrorText>{errorMessage(markNotifiedMutation.error)}</ErrorText>}
    </div>
  );
}
