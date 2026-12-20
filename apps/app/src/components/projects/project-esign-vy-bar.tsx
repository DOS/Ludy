// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 3 (#10710): Standalone metered @Vy eSign Handoff Drafter bar.
// Supports 3 read-only, draft-only modes:
//   - addendum_clauses: polishes Change Order legal addendum clauses (explicit Insert into draft button)
//   - handover_clauses: polishes client-safe handover acceptance & warranty terms (explicit Insert button)
//   - unsigned_followup: drafts copy-only reminder message (subject + body) for pending envelopes (zero outbound RPCs)
// Zero queries on mount; triggers projects.esignHandoff.vyDraft only on explicit manager click.
// Strictly discards stale responses across org switch, project switch, target ID change, cache-epoch bump,
// newer request sequence, or unmount.
import { useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_ESIGN_HANDOFF_BODY_MAX,
  PROJECT_ESIGN_HANDOFF_SUBJECT_MAX,
  type ProjectEsignHandoffAiState,
  type ProjectEsignHandoffDraftMode,
  type ProjectEsignHandoffVyDraftResult,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import * as apiModule from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  captureCurrentOrg,
  isSameProjectOrgEpoch,
  type ProjectOrgEpochGuard,
} from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export const PROJECT_ESIGN_DIALOG_NOTE_MAX = 2000;

export interface ProjectEsignVyBarProps {
  mode: ProjectEsignHandoffDraftMode;
  slug: string;
  projectId: string;
  changeOrderId?: string | undefined;
  packId?: string | undefined;
  envelopeId?: string | undefined;
  existingNotes?: string | undefined;
  disabled?: boolean | undefined;
  onInsertClauses?: ((clausesText: string) => void) | undefined;
  testIdPrefix?: string | undefined;
}

type EsignVyFallbackNoticeKey =
  | 'fallbackEmpty'
  | 'fallbackForbidden'
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackUnavailable';

export function resolveEsignVyFallbackNoticeKey(
  aiState: ProjectEsignHandoffAiState,
): EsignVyFallbackNoticeKey | null {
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

export function mergeInsertedClausesNote(
  currentNote: string,
  insertedClauses: string,
  maxLen: number = PROJECT_ESIGN_DIALOG_NOTE_MAX,
): string {
  const trimmedCurrent = currentNote.trim();
  const clauseLines = insertedClauses
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (clauseLines.length === 0) return trimmedCurrent;

  const fitted: string[] = [];
  let total = trimmedCurrent.length;
  for (const line of clauseLines) {
    const separatorLen = total > 0 ? 1 : 0;
    if (total + separatorLen + line.length > maxLen) break;
    fitted.push(line);
    total += separatorLen + line.length;
  }

  if (fitted.length === 0) {
    if (trimmedCurrent.length > 0) return trimmedCurrent.slice(0, maxLen);
    return (clauseLines[0] ?? '').slice(0, maxLen);
  }
  return trimmedCurrent.length > 0
    ? `${trimmedCurrent}\n${fitted.join('\n')}`
    : fitted.join('\n');
}

export function formatEsignFollowupForClipboard(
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

interface LooseEsignVyApiBindings {
  client?: typeof apiModule.client;
  clientForOrg?: typeof apiModule.clientForOrg;
  errorMessage?: typeof apiModule.errorMessage;
}

function readVyApiBinding<K extends keyof LooseEsignVyApiBindings>(
  key: K,
): LooseEsignVyApiBindings[K] | undefined {
  try {
    return (apiModule as unknown as LooseEsignVyApiBindings)[key];
  } catch {
    return undefined;
  }
}

function resolveEsignVyClient(slug: string): typeof apiModule.client {
  const clientForOrgFn = readVyApiBinding('clientForOrg');
  if (slug && typeof clientForOrgFn === 'function') {
    return clientForOrgFn(slug);
  }
  const fallbackClient = readVyApiBinding('client');
  if (fallbackClient) {
    return fallbackClient;
  }
  throw new Error('API_CLIENT_UNAVAILABLE');
}

function safeVyErrorMessage(err: unknown): string {
  const formatter = readVyApiBinding('errorMessage');
  if (typeof formatter === 'function') {
    return formatter(err);
  }
  return err instanceof Error ? err.message : String(err);
}

export function ProjectEsignVyBar({
  mode,
  slug,
  projectId,
  changeOrderId,
  packId,
  envelopeId,
  existingNotes,
  disabled = false,
  onInsertClauses,
  testIdPrefix,
}: ProjectEsignVyBarProps) {
  const t = useTranslations('projects.esignVy');
  const locale = useLocale();
  const resolvedLocale: 'vi' | 'en' = locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const ids = useId();
  const subjectInputId = `${ids}-subject`;
  const bodyInputId = `${ids}-body`;

  const prefix = testIdPrefix ?? `esign-vy-${mode}`;

  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectEsignHandoffVyDraftResult | null>(null);
  const [subjectDraft, setSubjectDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef({ slug, projectId, mode, changeOrderId, packId, envelopeId });
  scopeRef.current = { slug, projectId, mode, changeOrderId, packId, envelopeId };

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
    setSubjectDraft('');
    setBodyDraft('');
  }, [slug, projectId, mode, changeOrderId, packId, envelopeId]);

  const isTriggerDisabled = pending || disabled;

  const triggerLabel =
    mode === 'addendum_clauses'
      ? t('addendumTrigger')
      : mode === 'handover_clauses'
        ? t('handoverTrigger')
        : t('followupTrigger');

  const loadingLabel =
    mode === 'addendum_clauses'
      ? t('addendumLoading')
      : mode === 'handover_clauses'
        ? t('handoverLoading')
        : t('followupLoading');

  const proposalTitle =
    mode === 'addendum_clauses'
      ? t('addendumProposalTitle')
      : mode === 'handover_clauses'
        ? t('handoverProposalTitle')
        : t('followupProposalTitle');

  const handleDraft = async () => {
    if (isTriggerDisabled) return;
    const reqSeq = requestSeqRef.current + 1;
    requestSeqRef.current = reqSeq;

    const capturedSlug = slug;
    const capturedProjectId = projectId;
    const capturedMode = mode;
    const capturedCoId = changeOrderId;
    const capturedPackId = packId;
    const capturedEnvId = envelopeId;
    const guard: ProjectOrgEpochGuard = {
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(queryClient),
    };

    setPending(true);
    setErrorText(null);

    try {
      const trimmedNotes = existingNotes?.trim() ?? '';
      const orgClient = resolveEsignVyClient(capturedSlug);
      const response = await orgClient.projects.esignHandoff.vyDraft({
        projectId: capturedProjectId,
        mode: capturedMode,
        ...(capturedCoId ? { changeOrderId: capturedCoId } : {}),
        ...(capturedPackId ? { packId: capturedPackId } : {}),
        ...(capturedEnvId ? { envelopeId: capturedEnvId } : {}),
        ...(trimmedNotes.length > 0 ? { existingNotes: trimmedNotes.slice(0, 1000) } : {}),
        locale: resolvedLocale,
      });

      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.mode === capturedMode &&
        scopeRef.current.changeOrderId === capturedCoId &&
        scopeRef.current.packId === capturedPackId &&
        scopeRef.current.envelopeId === capturedEnvId &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setResult(response);
      setSubjectDraft(response.subject ?? '');
      setBodyDraft(response.body ?? '');
      setPending(false);
    } catch (err: unknown) {
      const isFresh =
        mountedRef.current &&
        requestSeqRef.current === reqSeq &&
        scopeRef.current.slug === capturedSlug &&
        scopeRef.current.projectId === capturedProjectId &&
        scopeRef.current.mode === capturedMode &&
        scopeRef.current.changeOrderId === capturedCoId &&
        scopeRef.current.packId === capturedPackId &&
        scopeRef.current.envelopeId === capturedEnvId &&
        isSameProjectOrgEpoch(queryClient, guard);

      if (!isFresh) {
        if (mountedRef.current && requestSeqRef.current === reqSeq) {
          setPending(false);
        }
        return;
      }

      setErrorText(safeVyErrorMessage(err));
      setPending(false);
    }
  };

  const handleInsert = () => {
    if (!result || result.clauses.length === 0 || !onInsertClauses || disabled) return;
    const clampedText = mergeInsertedClausesNote('', result.clauses.join('\n'));
    onInsertClauses(clampedText);
    toast(t('insertedToast'), 'success');
  };

  const handleCopyFollowup = async () => {
    const formatted = formatEsignFollowupForClipboard(
      t('followupSubjectCopyPrefix'),
      subjectDraft,
      bodyDraft,
    );
    if (!formatted) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(formatted);
        toast(t('copiedFollowupToast'), 'success');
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
    setSubjectDraft('');
    setBodyDraft('');
  };

  const fallbackKey = result ? resolveEsignVyFallbackNoticeKey(result.aiState) : null;
  const hasClauses =
    result !== null &&
    (mode === 'addendum_clauses' || mode === 'handover_clauses') &&
    result.aiState !== 'forbidden' &&
    result.clauses.length > 0;
  const hasFollowupFields =
    result !== null &&
    mode === 'unsigned_followup' &&
    result.aiState !== 'forbidden' &&
    result.aiState !== 'empty' &&
    (result.subject !== null || result.body !== null);

  return (
    <div
      className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
      data-testid={`${prefix}-bar`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {mode === 'addendum_clauses'
            ? t('addendumHint')
            : mode === 'handover_clauses'
              ? t('handoverHint')
              : t('followupHint')}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 gap-1.5 px-3 text-xs"
          loading={pending}
          disabled={isTriggerDisabled}
          data-testid={`${prefix}-trigger`}
          onClick={() => {
            void handleDraft();
          }}
        >
          <ProjectIcon name="sparkles" className="size-4" />
          <span>{pending ? loadingLabel : triggerLabel}</span>
        </Button>
      </div>

      {errorText && (
        <div data-testid={`${prefix}-error`}>
          <ErrorText>{errorText}</ErrorText>
        </div>
      )}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid={`${prefix}-surface`}
          className="space-y-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1.5">
              <CoworkerAttribution
                coworker="gm"
                title={proposalTitle}
                titleAs="h3"
                badgeLabel={result.aiState === 'used' ? t('badgeAi') : t('badgeDeterministic')}
                badgeVariant={result.aiState === 'used' ? 'proposal' : 'secondary'}
                badgeTestId={`${prefix}-provenance-badge`}
                tag={result.aiState === 'used' ? 'ai' : 'rule'}
              />
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline" data-testid={`${prefix}-tainted-badge`}>
                  {t('taintedReviewBadge')}
                </Badge>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 px-3 text-xs"
              data-testid={`${prefix}-dismiss`}
              onClick={handleDismiss}
            >
              {t('dismissBtn')}
            </Button>
          </div>

          {fallbackKey && (
            <p
              className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
              role="status"
              data-testid={`${prefix}-fallback-notice`}
            >
              {t(fallbackKey)}
            </p>
          )}

          {result.followupStats && (
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid={`${prefix}-followup-stats`}
            >
              <Badge variant="warning">
                {t('statDaysWaiting', { days: result.followupStats.daysWaiting })}
              </Badge>
              <Badge variant="outline">
                {t('statPendingSigners', { count: result.followupStats.pendingSignerCount })}
              </Badge>
              <Badge variant="secondary">
                {t('statSignedProgress', {
                  signed: result.followupStats.signedCount,
                  total: result.followupStats.totalSigners,
                })}
              </Badge>
              {result.followupStats.expiresOn && (
                <Badge variant="outline">
                  {t('statExpiresOn', { date: result.followupStats.expiresOn })}
                </Badge>
              )}
            </div>
          )}

          {hasClauses && (
            <div className="space-y-2.5">
              {result.summary && (
                <p className="text-xs text-foreground" data-testid={`${prefix}-summary`}>
                  {result.summary}
                </p>
              )}
              <ul
                className="space-y-1.5 rounded-md border border-border bg-card p-2.5 text-xs text-foreground"
                data-testid={`${prefix}-clauses`}
              >
                {result.clauses.map((clause, index) => (
                  <li key={index} className="leading-relaxed">
                    {clause}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground" data-testid={`${prefix}-clauses-safety-hint`}>
                {t('clausesSafetyHint')}
              </p>
              {onInsertClauses && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="min-h-11 px-3 text-xs"
                    disabled={disabled}
                    data-testid={`${prefix}-insert`}
                    onClick={handleInsert}
                  >
                    {t('insertClausesBtn')}
                  </Button>
                </div>
              )}
            </div>
          )}

          {hasFollowupFields && (
            <div className="space-y-2.5">
              <p className="text-xs text-muted-foreground" data-testid={`${prefix}-followup-safety-hint`}>
                {t('followupSafetyHint')}
              </p>
              <div className="space-y-1">
                <Label htmlFor={subjectInputId} className="text-xs font-medium text-foreground">
                  {t('followupSubjectLabel')}
                </Label>
                <Input
                  id={subjectInputId}
                  value={subjectDraft}
                  maxLength={PROJECT_ESIGN_HANDOFF_SUBJECT_MAX}
                  onChange={(e) => setSubjectDraft(e.target.value)}
                  data-testid={`${prefix}-subject-input`}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={bodyInputId} className="text-xs font-medium text-foreground">
                  {t('followupBodyLabel')}
                </Label>
                <Textarea
                  id={bodyInputId}
                  rows={4}
                  value={bodyDraft}
                  maxLength={PROJECT_ESIGN_HANDOFF_BODY_MAX}
                  onChange={(e) => setBodyDraft(e.target.value)}
                  data-testid={`${prefix}-body-input`}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="min-h-11 px-3 text-xs"
                  data-testid={`${prefix}-copy`}
                  onClick={() => {
                    void handleCopyFollowup();
                  }}
                >
                  {t('copyFollowupBtn')}
                </Button>
              </div>
            </div>
          )}
        </ProposalSurface>
      )}
    </div>
  );
}
