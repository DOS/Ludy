// SPDX-License-Identifier: AGPL-3.0-only
// Web Smart Post-Meeting Share & Audience Suggestions card (Issue #12525, ADR-0047 Safe):
// Hidden for viewers (0 RPCs), blocked on draft-only or tainted minutes, deterministic 4 VI/EN formats
// working 100% with AI off, redaction marker warning banner, explicit Copy / Quick Share / Vy-only Polish.

import { useQueries, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import type {
  MeetingLanguage,
  MeetingLink,
  MeetingResults,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { orpc } from '../lib/api.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { execCopyFallback } from '../lib/meeting-recap-digest-workbench.ts';
import {
  SMART_SHARE_FORMATS,
  SMART_SHARE_LOCALES,
  buildSmartSharePack,
  buildSmartShareVyPolishPrompt,
  canShowSmartShare,
  extractSmartShareAudiences,
  getSmartShareCopy,
  recommendSmartShareFormat,
  resolveSmartShareLocale,
  type SmartShareAudienceChip,
  type SmartShareAudienceKind,
  type SmartShareFormat,
  type SmartShareLocale,
  type SmartShareMember,
} from '../lib/meeting-smart-share.ts';
import { copyText } from '../lib/minutes-link.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import type { QuickShareTab } from './meeting-quick-share.tsx';

export interface MeetingSmartShareCardProps {
  slug: string;
  meetingId: string;
  meetingTitle: string;
  meetingOccurredAtLabel?: string | null | undefined;
  meetingLanguage?: MeetingLanguage | undefined;
  meetingVisibility?: 'attendees' | 'org' | undefined;
  isRecorder: boolean;
  orgRole: string | null | undefined;
  readers: readonly string[];
  orgMembers: readonly SmartShareMember[];
  results: MeetingResults | undefined;
  isActive?: boolean | undefined;
  onOpenQuickShare?: ((tab: QuickShareTab) => void) | undefined;
}

const EMPTY_LINKS: readonly MeetingLink[] = [];

function formatResolvedDealLabel(title: string | null | undefined, partyName: string | null | undefined): string | null {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanParty = typeof partyName === 'string' ? partyName.trim() : '';
  if (cleanTitle !== '' && cleanParty !== '') return `${cleanTitle} (${cleanParty})`;
  if (cleanTitle !== '') return cleanTitle;
  if (cleanParty !== '') return cleanParty;
  return null;
}

function audienceKindBadge(kind: SmartShareAudienceKind, copy: ReturnType<typeof getSmartShareCopy>): string {
  switch (kind) {
    case 'party':
      return copy.audienceKindParty;
    case 'deal':
      return copy.audienceKindDeal;
    case 'project':
      return copy.audienceKindProject;
    case 'reader':
      return copy.audienceKindReader;
    case 'followup_external':
      return copy.audienceKindExternal;
    case 'followup_internal':
      return copy.audienceKindInternal;
  }
}

function quickShareTabForFormat(format: SmartShareFormat): QuickShareTab {
  switch (format) {
    case 'zalo_quick':
      return 'zalo';
    case 'followup_email':
      return 'email';
    case 'client_safe':
      return 'link';
    case 'internal_team':
      return 'email';
  }
}

export function MeetingSmartShareCard({
  slug,
  meetingId,
  meetingTitle,
  meetingOccurredAtLabel,
  meetingLanguage,
  meetingVisibility,
  isRecorder,
  orgRole,
  readers,
  orgMembers,
  results,
  isActive = true,
  onOpenQuickShare,
}: MeetingSmartShareCardProps) {
  const uiLocaleRaw = useLocale();
  const uiLocale = resolveSmartShareLocale(uiLocaleRaw);
  const copy = getSmartShareCopy(uiLocale);
  const idPrefix = useId();
  const previewId = `${idPrefix}-smart-share-preview`;

  const gate = useMemo(
    () => canShowSmartShare({ role: orgRole, results }),
    [orgRole, results],
  );

  const linksQueryEnabled = gate.allowed && isActive;
  // Strictly 0 RPCs when gate is closed (viewer, unpublished, or tainted) or tab is inactive.
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: linksQueryEnabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const linksLoading = linksQueryEnabled && linksQuery.isPending && !linksQuery.isError;
  const linksError = linksQueryEnabled && linksQuery.isError;

  // Recorder-only published follow-up recipients: NEVER fetched for non-recorders, viewers, or while tab is hidden (sensitive audited read).
  const followupDraftQuery = useQuery({
    ...orpc.meetings.followup.draft.queryOptions({
      input: { meetingId, stage: 'published' },
    }),
    enabled: gate.allowed && isRecorder && isActive,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const links = gate.allowed ? (linksQuery.data ?? EMPTY_LINKS) : EMPTY_LINKS;

  // `meetings.links.list` only names parties and calendar events; resolve linked deals and projects
  // via module-gated queries matching `meeting-links.tsx` so chips and internal recaps show real names.
  useModulesVersion();
  const modules = installedModules();
  const crmOn = modules.includes('crm');
  const projectsOn = modules.includes('projects');

  const unresolvedDealIds = useMemo(
    () =>
      Array.from(
        new Set(
          links
            .filter((l) => l.kind === 'deal' && !(typeof l.label === 'string' && l.label.trim() !== ''))
            .map((l) => l.targetId),
        ),
      ),
    [links],
  );
  const unresolvedProjectIds = useMemo(
    () =>
      Array.from(
        new Set(
          links
            .filter((l) => l.kind === 'project' && !(typeof l.label === 'string' && l.label.trim() !== ''))
            .map((l) => l.targetId),
        ),
      ),
    [links],
  );

  const dealQueries = useQueries({
    queries: unresolvedDealIds.map((dealId) => ({
      ...orpc.crm.deals.get.queryOptions({ input: { dealId } }),
      enabled: gate.allowed && isActive && crmOn,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });

  const projectQueries = useQueries({
    queries: unresolvedProjectIds.map((projectId) => ({
      ...orpc.projects.get.queryOptions({ input: { id: projectId } }),
      enabled: gate.allowed && isActive && projectsOn,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      retry: false,
    })),
  });

  const dealLabelsSig = unresolvedDealIds
    .map((_, i) => {
      const data = crmOn ? dealQueries[i]?.data : undefined;
      return data ? (formatResolvedDealLabel(data.title, data.partyName) ?? '') : '';
    })
    .join('\u0000');

  const projectLabelsSig = unresolvedProjectIds
    .map((_, i) => {
      const data = projectsOn ? projectQueries[i]?.data : undefined;
      return typeof data?.name === 'string' ? data.name.trim() : '';
    })
    .join('\u0000');

  const resolvedLinks = useMemo<readonly MeetingLink[]>(() => {
    const dealLabels = dealLabelsSig === '' ? [] : dealLabelsSig.split('\u0000');
    const projectLabels = projectLabelsSig === '' ? [] : projectLabelsSig.split('\u0000');
    const dealLabelById = new Map<string, string>();
    for (let i = 0; i < unresolvedDealIds.length; i += 1) {
      const label = dealLabels[i];
      if (label) dealLabelById.set(unresolvedDealIds[i]!, label);
    }
    const projectLabelById = new Map<string, string>();
    for (let i = 0; i < unresolvedProjectIds.length; i += 1) {
      const label = projectLabels[i];
      if (label) projectLabelById.set(unresolvedProjectIds[i]!, label);
    }
    if (dealLabelById.size === 0 && projectLabelById.size === 0) return links;
    return links.map((link) => {
      if (link.kind === 'deal' && !(typeof link.label === 'string' && link.label.trim() !== '')) {
        const label = dealLabelById.get(link.targetId);
        return label ? { ...link, label } : link;
      }
      if (link.kind === 'project' && !(typeof link.label === 'string' && link.label.trim() !== '')) {
        const label = projectLabelById.get(link.targetId);
        return label ? { ...link, label } : link;
      }
      return link;
    });
  }, [links, unresolvedDealIds, unresolvedProjectIds, dealLabelsSig, projectLabelsSig]);

  const followupRecipients =
    gate.allowed && isRecorder && followupDraftQuery.data?.stage !== 'draft'
      ? followupDraftQuery.data?.recipients
      : undefined;

  const audiences = useMemo(
    () =>
      gate.allowed
        ? extractSmartShareAudiences({
            links: resolvedLinks,
            readers,
            orgMembers,
            followupRecipients,
            publishedItems: results?.items,
            visibility: meetingVisibility,
            locale: uiLocale,
          })
        : [],
    [gate.allowed, resolvedLinks, readers, orgMembers, followupRecipients, results?.items, meetingVisibility, uiLocale],
  );

  const defaultOutputLocale: SmartShareLocale = useMemo(
    () => (meetingLanguage ? resolveSmartShareLocale(meetingLanguage) : uiLocale),
    [meetingLanguage, uiLocale],
  );

  const [outputLocale, setOutputLocale] = useState<SmartShareLocale>(defaultOutputLocale);
  const [format, setFormat] = useState<SmartShareFormat>(() => recommendSmartShareFormat(audiences));
  const [formatTouched, setFormatTouched] = useState(false);
  const [selectedAudienceIds, setSelectedAudienceIds] = useState<readonly string[]>([]);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);

  const previewRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyState = useCallback(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (mountedRef.current) {
      setCopyState('idle');
      setCopying(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Reset meeting-scoped selection and copy status when navigating across orgs or meetings.
  const scopeKey = `${slug}:${meetingId}`;
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    setOutputLocale(defaultOutputLocale);
    setFormat(recommendSmartShareFormat(audiences));
    setFormatTouched(false);
    setSelectedAudienceIds([]);
    clearCopyState();
  }, [scopeKey, defaultOutputLocale, audiences, clearCopyState]);

  // If user has not explicitly picked a format yet, adapt to newly arrived external/internal links.
  useEffect(() => {
    if (formatTouched) return;
    setFormat(recommendSmartShareFormat(audiences));
  }, [audiences, formatTouched]);

  // Drop stale selected IDs if audience list changed.
  useEffect(() => {
    setSelectedAudienceIds((prev) => {
      if (prev.length === 0) return prev;
      const valid = new Set(audiences.map((a) => a.id));
      const next = prev.filter((id) => valid.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [audiences]);

  const selectedAudiences = useMemo<SmartShareAudienceChip[]>(
    () => audiences.filter((a) => selectedAudienceIds.includes(a.id)),
    [audiences, selectedAudienceIds],
  );

  const linkedContext = useMemo(
    () => ({
      parties: resolvedLinks.filter((l) => l.kind === 'party' && l.label).map((l) => l.label as string),
      deals: resolvedLinks.filter((l) => l.kind === 'deal' && l.label).map((l) => l.label as string),
      projects: resolvedLinks.filter((l) => l.kind === 'project' && l.label).map((l) => l.label as string),
    }),
    [resolvedLinks],
  );

  const pack = useMemo(
    () =>
      buildSmartSharePack({
        role: orgRole,
        results,
        format,
        locale: outputLocale,
        title: meetingTitle,
        occurredAtLabel: meetingOccurredAtLabel,
        orgMembers,
        selectedAudiences,
        linkedContext,
      }),
    [
      orgRole,
      results,
      format,
      outputLocale,
      meetingTitle,
      meetingOccurredAtLabel,
      orgMembers,
      selectedAudiences,
      linkedContext,
    ],
  );

  // Hard ADR-0047 guard: never render card for viewer, unpublished, or tainted minutes.
  if (!gate.allowed) {
    return null;
  }

  const toggleAudience = (chipId: string) => {
    clearCopyState();
    setSelectedAudienceIds((prev) =>
      prev.includes(chipId) ? prev.filter((id) => id !== chipId) : [...prev, chipId],
    );
  };

  const handleSelectFormat = (next: SmartShareFormat) => {
    setFormatTouched(true);
    if (next !== format) {
      setFormat(next);
      clearCopyState();
    }
  };

  const handleSelectOutputLocale = (next: SmartShareLocale) => {
    if (next !== outputLocale) {
      setOutputLocale(next);
      clearCopyState();
    }
  };

  const handleCopy = () => {
    if (!pack.ok || copying) return;
    setCopying(true);
    const seq = ++copySeqRef.current;
    const payload = pack.text;
    let pending: Promise<boolean>;
    try {
      pending = Promise.resolve(
        copyText(payload, {
          clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
          execCopy: () => execCopyFallback(payload, previewRef.current),
        }),
      );
    } catch {
      pending = Promise.resolve(false);
    }
    void pending
      .catch(() => false)
      .then((ok) => {
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        setCopying(false);
        setCopyState(ok ? 'copied' : 'failed');
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
        if (ok) {
          copyTimerRef.current = setTimeout(() => {
            if (!mountedRef.current || copySeqRef.current !== seq) return;
            setCopyState('idle');
            copyTimerRef.current = null;
          }, 2500);
        } else {
          try {
            previewRef.current?.focus?.();
            previewRef.current?.select?.();
          } catch {
            // Ignore selection errors in non-interactive test environments.
          }
        }
      });
  };

  const handlePolishWithVy = () => {
    if (!pack.ok) return;
    const prompt = buildSmartShareVyPolishPrompt({
      pack,
      title: meetingTitle,
      locale: outputLocale,
    });
    dispatchOpenVyDrawer({ prompt });
  };

  return (
    <Card data-testid="meeting-smart-share-card" className="min-w-0">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle role="heading" aria-level={2} className="text-base font-semibold">
              {copy.title}
            </CardTitle>
            <CardDescription className="text-xs">{copy.subtitle}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" data-testid="smart-share-published-badge">
              {copy.publishedOnlyBadge}
            </Badge>
            <Badge variant="outline">{copy.aiOffBadge}</Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Audience suggestion chips */}
        <div className="space-y-2" data-testid="smart-share-audiences">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">{copy.audiencesHeading}</span>
            {selectedAudiences.length > 0 && (
              <span className="text-xs text-muted-foreground" data-testid="smart-share-selected-count">
                {copy.selectedCount(selectedAudiences.length)}
              </span>
            )}
          </div>
          {linksLoading ? (
            <p className="text-xs text-muted-foreground" data-testid="smart-share-audiences-loading">
              {uiLocale === 'en'
                ? 'Loading linked contacts and projects...'
                : 'Đang tải gợi ý khách hàng và dự án liên kết...'}
            </p>
          ) : null}
          {linksError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
              data-testid="smart-share-audiences-error"
            >
              <span>
                {uiLocale === 'en'
                  ? 'Could not load linked contacts and projects.'
                  : 'Không tải được gợi ý khách hàng và dự án liên kết.'}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void linksQuery.refetch()}
                className="min-h-11 text-xs focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="smart-share-audiences-retry"
              >
                {uiLocale === 'en' ? 'Retry' : 'Thử lại'}
              </Button>
            </div>
          ) : null}
          {audiences.length > 0 ? (
            <>
              <p className="text-xs text-muted-foreground">{copy.audiencesHint}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-label={copy.audiencesHeading}>
                {audiences.map((chip) => {
                  const selected = selectedAudienceIds.includes(chip.id);
                  return (
                    <Button
                      key={chip.id}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      aria-pressed={selected}
                      onClick={() => toggleAudience(chip.id)}
                      className="min-h-11 gap-1.5 text-xs focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`smart-share-audience-chip-${chip.kind}`}
                      data-audience-id={chip.id}
                    >
                      <span>{chip.label}</span>
                      <span className="rounded bg-background/20 px-1.5 py-0.5 text-[11px] font-normal">
                        {audienceKindBadge(chip.kind, copy)}
                      </span>
                      {chip.alreadySent && (
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-normal">
                          {copy.alreadySentBadge}
                        </span>
                      )}
                    </Button>
                  );
                })}
              </div>
            </>
          ) : !linksLoading && !linksError ? (
            <p className="text-xs text-muted-foreground" data-testid="smart-share-audiences-empty">
              {copy.audiencesEmpty}
            </p>
          ) : null}
        </div>

        {/* Format selector + VI/EN output language switch */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="group"
            aria-label={copy.formatsLabel}
            className="flex flex-wrap gap-2"
            data-testid="smart-share-format-group"
          >
            {SMART_SHARE_FORMATS.map((itemFormat) => (
              <Button
                key={itemFormat}
                type="button"
                size="sm"
                variant={format === itemFormat ? 'default' : 'outline'}
                aria-pressed={format === itemFormat}
                onClick={() => handleSelectFormat(itemFormat)}
                className="min-h-11 text-xs focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`smart-share-format-${itemFormat}`}
              >
                {copy.formatLabels[itemFormat]}
              </Button>
            ))}
          </div>

          <div
            role="group"
            aria-label={copy.outputLocaleLabel}
            className="flex items-center gap-1.5"
            data-testid="smart-share-locale-group"
          >
            {SMART_SHARE_LOCALES.map((loc) => (
              <Button
                key={loc}
                type="button"
                size="sm"
                variant={outputLocale === loc ? 'secondary' : 'ghost'}
                aria-pressed={outputLocale === loc}
                onClick={() => handleSelectOutputLocale(loc)}
                className="min-h-11 px-3 text-xs focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`smart-share-locale-${loc}`}
              >
                {loc === 'vi' ? copy.localeVi : copy.localeEn}
              </Button>
            ))}
          </div>
        </div>

        <p className="text-xs text-muted-foreground" data-testid="smart-share-format-hint">
          {copy.formatHints[format]}
        </p>

        {/* Redaction warning banner */}
        {pack.ok && pack.redaction.hasRedactionMarks && (
          <Alert variant="destructive" role="alert" data-testid="smart-share-redaction-banner">
            <AlertDescription className="space-y-1 text-xs">
              <p className="font-semibold">{copy.redactionWarningTitle}</p>
              <p>{copy.redactionWarningBody(pack.redaction.marks)}</p>
            </AlertDescription>
          </Alert>
        )}

        {/* Live preview */}
        {pack.ok ? (
          <div className="space-y-2">
            {pack.subject && (
              <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs" data-testid="smart-share-subject">
                <span className="font-medium text-muted-foreground">{copy.subjectLabel}: </span>
                <span className="text-foreground">{pack.subject}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={previewId} className="text-xs font-medium text-foreground">
                {copy.previewLabel}
              </Label>
              <Badge variant="outline" className="tabular-nums text-xs" data-testid="smart-share-char-count">
                {pack.maxChars !== null
                  ? copy.zaloBudget(pack.charCount, pack.maxChars)
                  : copy.charCount(pack.charCount)}
              </Badge>
            </div>

            {pack.truncated && (
              <p className="text-xs text-amber-700 dark:text-amber-400" role="status" data-testid="smart-share-zalo-truncated">
                {copy.zaloTruncatedNotice}
              </p>
            )}

            <Textarea
              ref={previewRef}
              id={previewId}
              readOnly
              rows={8}
              value={pack.text}
              className="font-sans text-xs leading-relaxed"
              data-testid="smart-share-preview"
            />
          </div>
        ) : (
          <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground" role="status" data-testid="smart-share-empty">
            {copy.emptyNotice}
          </p>
        )}

        {/* Explicit user-click actions (never auto-sends) */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!pack.ok || copying}
            onClick={handleCopy}
            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="smart-share-copy-btn"
          >
            {copy.copyButton}
          </Button>

          {onOpenQuickShare && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!pack.ok}
              onClick={() => onOpenQuickShare(quickShareTabForFormat(format))}
              className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="smart-share-quick-share-btn"
            >
              {copy.quickShareButton}
            </Button>
          )}

          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!pack.ok}
            onClick={handlePolishWithVy}
            title={copy.vyPolishHint}
            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="smart-share-vy-polish-btn"
          >
            {copy.vyPolishButton}
          </Button>
        </div>

        {copyState !== 'idle' && (
          <p
            role={copyState === 'failed' ? 'alert' : 'status'}
            aria-live={copyState === 'failed' ? 'assertive' : 'polite'}
            className={
              copyState === 'failed'
                ? 'text-xs font-medium text-destructive'
                : 'text-xs font-medium text-emerald-700 dark:text-emerald-400'
            }
            data-testid="smart-share-copy-status"
          >
            {copyState === 'copied' ? copy.copiedStatus : copy.copyFailedStatus}
          </p>
        )}

        <p className="text-[11px] text-muted-foreground">{copy.manualSendNotice}</p>
      </CardContent>
    </Card>
  );
}
