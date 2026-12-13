// SPDX-License-Identifier: AGPL-3.0-only
// Template library tidy-up panel for /o/$slug/sign/templates (eSign Slice 80, #8502). On request it reads the active
// and draft templates, the sign analytics summary by template (90 or 365 days) and, for a bounded number of templates,
// their roles and fields, then lists the templates worth a look: unused in the window, low completion, near-duplicate
// titles, or a signing role with no signature field (Slice 74's per-role check). The person keeps or archives each one;
// archive is one-way, so every archive asks its own confirmation and the result shows per template. On a kept template
// Vy can run Slice 74's field check (neutral title, existing AI meter); every flag works with AI off. A viewer who may
// not read analytics still sees the title and role flags.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import type { SignAnalyticsSummaryResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  TIDY_LIST_LIMIT,
  TIDY_COMPARE_CAP,
  TIDY_ROLE_CHECK_CAP,
  TIDY_WINDOWS,
  buildTidyReport,
  isTidyForbiddenError,
  mapWithConcurrency,
  type TidyFlag,
  type TidyRow,
  type TidyTemplateInput,
  type TidyWindowDays,
} from '../../lib/sign-template-tidy.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';
import {
  missingSuggestedTemplateFields,
  pickSuggestionTargetRole,
  type SaveAsTemplateFieldLike,
  type SaveAsTemplateSuggestion,
} from './save-as-template-dialog.tsx';

const ROLE_CHECK_CONCURRENCY = 4;
const ROLE_CHECK_STALE_MS = 60_000;
const DUPLICATES_SHOWN = 3;
const EMPTY_GAPS: ReadonlyMap<string, readonly string[]> = new Map();
// A programmatic focus target (tabIndex -1) still shows a ring to keyboard users.
const FOCUS_TARGET_CLASS = 'rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';

function signingProbe(fieldType: 'signature' | 'stamp'): SaveAsTemplateSuggestion {
  // A key no real field uses and no label, so only Slice 74's per-role type check decides.
  return {
    fieldKey: `ludy_tidy_${fieldType}_probe`,
    fieldType,
    pageNumber: 1,
    xNorm: 0,
    yNorm: 0,
    wNorm: 0.1,
    hNorm: 0.05,
    label: '',
    required: true,
    confidence: null,
    proposedByAi: false,
  };
}

const SIGNING_PROBES: readonly SaveAsTemplateSuggestion[] = [signingProbe('signature'), signingProbe('stamp')];

export interface TidyRoleLike {
  id: string;
  signerRole: string;
  roleLabel: string;
}

/**
 * Labels of the signer roles with neither a signature nor a stamp field, through Slice 74's per-role field check (the
 * same rule the send check uses: approvers and CC copies need no signature field).
 */
export function rolesWithoutSignatureField(detail: {
  roles: readonly TidyRoleLike[];
  fields: readonly SaveAsTemplateFieldLike[];
}): string[] {
  const out: string[] = [];
  for (const role of detail.roles) {
    if (role.signerRole !== 'signer') continue;
    const missing = missingSuggestedTemplateFields(detail.fields, SIGNING_PROBES, role.id);
    if (missing.length === SIGNING_PROBES.length) out.push(role.roleLabel.trim() || role.id);
  }
  return out;
}

type AnalyticsState =
  | { status: 'loading' }
  | { status: 'forbidden' }
  | { status: 'error' }
  | { status: 'ready'; summary: Pick<SignAnalyticsSummaryResult, 'byTemplate' | 'truncated' | 'scannedCount'> };

interface RoleCheckState {
  status: 'loading' | 'ready';
  gaps: ReadonlyMap<string, readonly string[]>;
  truncated: boolean;
  failedCount: number;
}

type VyCheckState =
  | { phase: 'loading' }
  | { phase: 'ready'; source: 'ai' | 'deterministic'; missing: SaveAsTemplateSuggestion[] }
  | { phase: 'error'; error: unknown };

type ArchiveResult = { kind: 'archived'; title: string } | { kind: 'failed'; title: string; error: unknown };

export interface SignTemplateTidyViewProps {
  windowDays: TidyWindowDays;
  onWindowChange: (days: TidyWindowDays) => void;
  templates: readonly TidyTemplateInput[];
  listTruncated: boolean;
  analytics: AnalyticsState;
  onRetryAnalytics?: (() => void) | undefined;
  roleCheck: RoleCheckState;
  now: Date;
  canWrite: boolean;
  keptIds: ReadonlySet<string>;
  archivingId: string | null;
  results: Readonly<Record<string, ArchiveResult>>;
  /** The template whose archive settled last; its result is read out in the persistent status line. */
  lastResultId?: string | null | undefined;
  vyChecks: Readonly<Record<string, VyCheckState>>;
  onKeep: (row: TidyRow) => void;
  onArchive: (row: TidyRow) => void;
  onOpenTemplate: (templateId: string) => void;
  onVyCheck: (row: TidyRow) => void;
}

/** The panel body: flags, usage (when readable), per-row actions and archive results. Pure props, so SSR can test it. */
export function SignTemplateTidyView(props: SignTemplateTidyViewProps) {
  const t = useTranslations('sign.templateTidy');
  const idPrefix = useId();
  // The meter is read only when a kept row can show Vy's check.
  const aiAvailability = useAiAvailability('sign', { enabled: props.canWrite && props.keptIds.size > 0 });
  const { analytics, roleCheck, windowDays } = props;

  const report = useMemo(
    () =>
      buildTidyReport({
        templates: props.templates.filter((tpl) => !props.results[tpl.id] || props.results[tpl.id]!.kind === 'failed'),
        analytics: analytics.status === 'ready' ? { summary: analytics.summary, windowDays } : null,
        rolesWithoutSignature: roleCheck.gaps,
        now: props.now,
      }),
    [props.templates, props.results, analytics, roleCheck.gaps, props.now, windowDays],
  );
  const showUsage = analytics.status === 'ready';
  const archived = Object.entries(props.results).filter(
    (entry): entry is [string, Extract<ArchiveResult, { kind: 'archived' }>] => entry[1].kind === 'archived',
  );

  const lastResult = props.lastResultId ? props.results[props.lastResultId] : undefined;
  const announcement = !lastResult
    ? ''
    : lastResult.kind === 'archived'
      ? t('archivedResult', { title: lastResult.title })
      : t('archiveFailed', { title: lastResult.title, reason: errorMessage(lastResult.error) || t('archiveFailedGeneric') });

  const flagLabel = (flag: TidyFlag): string => {
    if (flag === 'unused') return t('flagUnused', { days: String(windowDays) });
    if (flag === 'lowCompletion') return t('flagLowCompletion');
    if (flag === 'nearDuplicate') return t('flagNearDuplicate');
    return t('flagRoleNoSignature');
  };

  return (
    <div className="space-y-4" data-testid="sign-template-tidy-body">
      {/* Always rendered, so a screen reader hears each archive result when the text changes. */}
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="sign-template-tidy-announce">
        {announcement}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-window`}>{t('windowLabel')}</Label>
          <NativeSelect
            id={`${idPrefix}-window`}
            value={String(windowDays)}
            onChange={(event) => {
              const next = Number(event.target.value);
              if ((TIDY_WINDOWS as readonly number[]).includes(next)) props.onWindowChange(next as TidyWindowDays);
            }}
            className="min-h-11 md:min-h-9"
            data-testid="sign-template-tidy-window"
          >
            {TIDY_WINDOWS.map((days) => (
              <NativeSelectOption key={days} value={String(days)}>
                {t('windowOption', { days: String(days) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-2" aria-live="polite">
        {analytics.status === 'loading' ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-analytics-loading">
            {t('analyticsLoading')}
          </p>
        ) : null}
        {analytics.status === 'forbidden' ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-analytics-forbidden">
            {t('analyticsForbidden')}
          </p>
        ) : null}
        {analytics.status === 'error' ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="sign-template-tidy-analytics-error">
            <p className="text-sm text-muted-foreground">{t('analyticsError')}</p>
            {props.onRetryAnalytics ? (
              <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={props.onRetryAnalytics}>
                {t('retry')}
              </Button>
            ) : null}
          </div>
        ) : null}
        {analytics.status === 'ready' ? (
          <p className="text-sm text-muted-foreground">{t('visibilityHint')}</p>
        ) : null}
        {analytics.status === 'ready' && analytics.summary.truncated ? (
          <p className="text-sm text-warning" data-testid="sign-template-tidy-analytics-truncated">
            {t('analyticsTruncated', { count: String(analytics.summary.scannedCount), days: String(windowDays) })}
          </p>
        ) : null}
        {props.listTruncated ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-list-truncated">
            {t('listTruncated', { count: String(TIDY_LIST_LIMIT) })}
          </p>
        ) : null}
        {report.compareTruncated ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-compare-truncated">
            {t('compareTruncated', { count: String(TIDY_COMPARE_CAP) })}
          </p>
        ) : null}
        {roleCheck.status === 'loading' ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-roles-loading">
            {t('roleCheckLoading')}
          </p>
        ) : null}
        {roleCheck.status === 'ready' && roleCheck.truncated ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-roles-truncated">
            {t('roleCheckTruncated', { count: String(TIDY_ROLE_CHECK_CAP) })}
          </p>
        ) : null}
        {roleCheck.status === 'ready' && roleCheck.failedCount > 0 ? (
          <p className="text-sm text-muted-foreground">{t('roleCheckFailed', { count: roleCheck.failedCount })}</p>
        ) : null}
        {!props.canWrite ? (
          <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-viewer">
            {t('viewerHint')}
          </p>
        ) : null}
      </div>

      {archived.length > 0 ? (
        <section aria-labelledby={`${idPrefix}-results`} className="space-y-1" data-testid="sign-template-tidy-results">
          <h3 id={`${idPrefix}-results`} className="text-sm font-semibold text-foreground">
            {t('resultsHeading')}
          </h3>
          <ul className="space-y-1">
            {archived.map(([id, result]) => (
              <li key={id} className="text-sm text-foreground" data-testid={`sign-template-tidy-archived-${id}`}>
                {t('archivedResult', { title: result.title })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {props.templates.length === 0 ? (
        <p
          tabIndex={-1}
          className={`text-sm text-muted-foreground ${FOCUS_TARGET_CLASS}`}
          data-tidy-focus-fallback=""
          data-testid="sign-template-tidy-empty"
        >
          {t('emptyLibrary')}
        </p>
      ) : report.rows.length === 0 ? (
        <p
          tabIndex={-1}
          className={`text-sm text-foreground ${FOCUS_TARGET_CLASS}`}
          data-tidy-focus-fallback=""
          data-testid="sign-template-tidy-none"
        >
          {t('noneFlagged')}
        </p>
      ) : (
        <>
          <p
            tabIndex={-1}
            className={`text-sm font-medium text-foreground ${FOCUS_TARGET_CLASS}`}
            data-tidy-focus-fallback=""
            data-testid="sign-template-tidy-summary"
          >
            {t('summary', { count: report.rows.length })}
          </p>
          <ul className="space-y-3" data-testid="sign-template-tidy-rows">
            {report.rows.map((row) => {
              const kept = props.keptIds.has(row.id);
              const failed = props.results[row.id]?.kind === 'failed' ? props.results[row.id] : undefined;
              const vy = props.vyChecks[row.id];
              const shown = row.nearDuplicates.slice(0, DUPLICATES_SHOWN).map((ref) => ref.title);
              const more = row.nearDuplicates.length - shown.length;
              const headingId = `${idPrefix}-row-${row.id}`;
              return (
                <li
                  key={row.id}
                  className="space-y-2 rounded-md border border-border p-3"
                  aria-labelledby={headingId}
                  data-testid={`sign-template-tidy-row-${row.id}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h3
                      id={headingId}
                      tabIndex={-1}
                      className={`min-w-0 break-words text-sm font-semibold text-foreground ${FOCUS_TARGET_CLASS}`}
                      data-tidy-row-heading={row.id}
                    >
                      {row.title}
                    </h3>
                    <Badge variant="outline">{row.status === 'draft' ? t('statusDraft') : t('statusActive')}</Badge>
                    {kept ? <Badge variant="secondary">{t('keptBadge')}</Badge> : null}
                  </div>
                  <ul className="flex flex-wrap gap-1.5" aria-label={t('flagsLabel')}>
                    {row.flags.map((flag) => (
                      <li key={flag}>
                        <Badge variant="warning" data-testid={`sign-template-tidy-flag-${flag}`}>
                          {flagLabel(flag)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                  {row.flags.includes('lowCompletion') ? (
                    <p className="text-xs text-muted-foreground" data-testid="sign-template-tidy-low-completion-hint">
                      {t('flagLowCompletionHint')}
                    </p>
                  ) : null}
                  {showUsage && row.usage ? (
                    <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm" data-testid="sign-template-tidy-usage">
                      <div className="flex gap-1">
                        <dt className="text-muted-foreground">{t('sentLabel', { days: String(windowDays) })}</dt>
                        <dd className="text-foreground">{row.usage.sentCount}</dd>
                      </div>
                      <div className="flex gap-1">
                        <dt className="text-muted-foreground">{t('completionLabel')}</dt>
                        <dd className="text-foreground">
                          {row.usage.completionRatePct !== null ? `${row.usage.completionRatePct}%` : t('completionNone')}
                        </dd>
                      </div>
                    </dl>
                  ) : null}
                  {row.nearDuplicates.length > 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('duplicateOf', { titles: shown.join(', ') })}
                      {more > 0 ? ` ${t('duplicateMore', { count: more })}` : ''}
                    </p>
                  ) : null}
                  {row.rolesWithoutSignature.length > 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('rolesWithoutSignature', { roles: row.rolesWithoutSignature.join(', ') })}
                    </p>
                  ) : null}
                  {failed && failed.kind === 'failed' ? (
                    <ErrorText>
                      {t('archiveFailed', { title: failed.title, reason: errorMessage(failed.error) || t('archiveFailedGeneric') })}
                    </ErrorText>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="max-md:min-h-11"
                      aria-label={t('openTemplateAria', { title: row.title })}
                      onClick={() => props.onOpenTemplate(row.id)}
                    >
                      {t('openTemplate')}
                    </Button>
                    {props.canWrite && !kept ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        aria-label={t('keepAria', { title: row.title })}
                        disabled={props.archivingId === row.id}
                        onClick={() => props.onKeep(row)}
                        data-testid={`sign-template-tidy-keep-${row.id}`}
                      >
                        {t('keepButton')}
                      </Button>
                    ) : null}
                    {props.canWrite && !kept ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        className="max-md:min-h-11"
                        aria-label={t('archiveAria', { title: row.title })}
                        loading={props.archivingId === row.id}
                        disabled={props.archivingId !== null}
                        onClick={() => props.onArchive(row)}
                        data-testid={`sign-template-tidy-archive-${row.id}`}
                      >
                        {props.archivingId === row.id ? t('archiving') : t('archiveButton')}
                      </Button>
                    ) : null}
                  </div>
                  {kept && props.canWrite ? (
                    <div className="space-y-2 rounded-md bg-muted/40 p-2" data-testid={`sign-template-tidy-kept-${row.id}`}>
                      <p
                        tabIndex={-1}
                        className={`text-sm text-muted-foreground ${FOCUS_TARGET_CLASS}`}
                        data-tidy-kept-focus={row.id}
                      >
                        {t('keptHint')}
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <AiActionButton
                          type="button"
                          size="sm"
                          variant="secondary"
                          aiModule="sign"
                          // The screen decides: with AI off or the budget spent the server answers with the rule-based
                          // field set, so the check stays usable (the hint below says which one runs).
                          blockedReason={null}
                          className="max-md:min-h-11"
                          loading={vy?.phase === 'loading'}
                          disabled={vy?.phase === 'loading'}
                          onClick={() => props.onVyCheck(row)}
                          data-testid={`sign-template-tidy-vy-${row.id}`}
                        >
                          {vy?.phase === 'ready' ? t('vyCheckAgain') : t('vyCheckButton')}
                        </AiActionButton>
                        {vy?.phase === 'ready' ? (
                          <Badge variant={vy.source === 'ai' ? 'proposal' : 'outline'}>
                            {vy.source === 'ai' ? t('vySourceVy') : t('vySourceRules')}
                          </Badge>
                        ) : null}
                      </div>
                      {aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop' ? (
                        <p className="text-sm text-muted-foreground" data-testid="sign-template-tidy-ai-off">
                          {t('vyAiOff')}
                        </p>
                      ) : null}
                      {vy?.phase === 'error' ? <ErrorText>{errorMessage(vy.error) || t('vyFailed')}</ErrorText> : null}
                      {vy?.phase === 'ready' && vy.missing.length === 0 ? (
                        <p className="text-sm text-foreground">{t('vyNoneMissing')}</p>
                      ) : null}
                      {vy?.phase === 'ready' && vy.missing.length > 0 ? (
                        <div className="space-y-1" data-testid={`sign-template-tidy-vy-missing-${row.id}`}>
                          <p className="text-sm text-foreground">{t('vyMissing', { count: vy.missing.length })}</p>
                          <ul className="list-disc space-y-0.5 pl-5 text-sm text-foreground">
                            {vy.missing.map((field) => (
                              <li key={field.fieldKey}>{field.label || field.fieldKey}</li>
                            ))}
                          </ul>
                          <p className="text-xs text-muted-foreground">{t('vyMissingHint')}</p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

export interface SignTemplateTidyPanelProps {
  orgSlug?: string | undefined;
  canWrite: boolean;
  onOpenTemplate: (templateId: string) => void;
  /** Tests open the panel straight away; on the page it opens on request so nothing is read until asked. */
  defaultOpen?: boolean | undefined;
}

export function SignTemplateTidyPanel({ orgSlug, canWrite, onOpenTemplate, defaultOpen = false }: SignTemplateTidyPanelProps) {
  const t = useTranslations('sign.templateTidy');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const bodyId = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [windowDays, setWindowDays] = useState<TidyWindowDays>(90);
  const [keptIds, setKeptIds] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Record<string, ArchiveResult>>({});
  const [archiveTarget, setArchiveTarget] = useState<TidyRow | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const archivingRef = useRef(false);
  const [vyChecks, setVyChecks] = useState<Record<string, VyCheckState>>({});
  const [lastResultId, setLastResultId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // The template just confirmed for archive: the dialog returns focus to its row heading, not the busy button.
  const confirmedArchiveIdRef = useRef<string | null>(null);
  // Where focus goes once React has rendered the change: a kept row's hint, or after an archive the next row.
  const pendingFocusRef = useRef<{ kind: 'kept'; id: string } | { kind: 'heading'; id: string | null } | null>(null);
  const now = useMemo(() => new Date(), []);
  const activeSlugRef = useRef(orgSlug);
  activeSlugRef.current = orgSlug;

  // A different org: forget everything this panel decided for the previous one.
  const previousSlugRef = useRef(orgSlug);
  useEffect(() => {
    if (previousSlugRef.current === orgSlug) return;
    previousSlugRef.current = orgSlug;
    setKeptIds(new Set());
    setResults({});
    setArchiveTarget(null);
    setVyChecks({});
    setLastResultId(null);
    pendingFocusRef.current = null;
  }, [orgSlug]);

  const findInPanel = (selector: string): HTMLElement | null =>
    panelRef.current?.querySelector<HTMLElement>(selector) ?? null;
  const rowHeading = (id: string): HTMLElement | null => findInPanel(`[data-tidy-row-heading="${CSS.escape(id)}"]`);

  // Runs after each render that may have moved or removed the focused control (Keep unmounts its button, an archived
  // row leaves the list).
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    const target =
      pending.kind === 'kept'
        ? findInPanel(`[data-tidy-kept-focus="${CSS.escape(pending.id)}"]`)
        : ((pending.id ? rowHeading(pending.id) : null) ?? findInPanel('[data-tidy-focus-fallback]'));
    target?.focus();
  });

  const templatesQuery = useQuery({
    queryKey: ['sign', 'templates', 'tidy', 'list', orgSlug ?? ''],
    enabled: open,
    queryFn: async () => {
      const [active, draft] = await Promise.all([
        signApi.listTemplates({ status: 'active', limit: TIDY_LIST_LIMIT }),
        signApi.listTemplates({ status: 'draft', limit: TIDY_LIST_LIMIT }),
      ]);
      const templates: TidyTemplateInput[] = [...active.items, ...draft.items].map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        createdAt: item.createdAt,
      }));
      // Newest first across both statuses, so the role check cap keeps the newest templates.
      const roleCandidates = [...active.items, ...draft.items]
        .filter((item) => item.nonCcRoleCount > 0)
        .sort((a, b) =>
          a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        )
        .map((item) => item.id);
      return {
        templates,
        roleCandidates,
        listTruncated: active.items.length >= TIDY_LIST_LIMIT || draft.items.length >= TIDY_LIST_LIMIT,
      };
    },
  });

  // Same cache entry as the analytics drawer on the contracts page.
  const analyticsQuery = useQuery({
    queryKey: ['sign', 'analytics', 'summary', orgSlug, windowDays],
    enabled: open,
    retry: false,
    queryFn: () => signApi.getAnalyticsSummary({ windowDays }),
  });

  const roleCandidates = templatesQuery.data?.roleCandidates ?? [];
  const checkedIds = roleCandidates.slice(0, TIDY_ROLE_CHECK_CAP);
  const roleQuery = useQuery({
    queryKey: ['sign', 'templates', 'tidy', 'roles', orgSlug ?? '', checkedIds.join(',')],
    enabled: open && templatesQuery.isSuccess,
    staleTime: ROLE_CHECK_STALE_MS,
    // After an archive the checked set changes; keep showing the last gaps while the new set resolves from cache.
    placeholderData: keepPreviousData,
    queryFn: async () => {
      // Each template's gaps are cached on their own, so a list change (an archive) reads only the templates new to
      // the checked set, not all of them again.
      const settled = await mapWithConcurrency(checkedIds, ROLE_CHECK_CONCURRENCY, (id) =>
        queryClient.fetchQuery({
          queryKey: ['sign', 'templates', 'tidy', 'role', orgSlug ?? '', id],
          staleTime: ROLE_CHECK_STALE_MS,
          queryFn: async () => rolesWithoutSignatureField(await signApi.getTemplate(id)),
        }),
      );
      const gaps = new Map<string, string[]>();
      let failedCount = 0;
      settled.forEach((result, index) => {
        if (result.status === 'rejected') {
          failedCount += 1;
          return;
        }
        if (result.value.length > 0) gaps.set(checkedIds[index]!, result.value);
      });
      return { gaps, failedCount };
    },
  });

  // Stable objects, so the report memo in the view only recomputes when the data changes.
  const analyticsData = analyticsQuery.data;
  const analyticsStatus = analyticsQuery.status;
  const analyticsError = analyticsQuery.error;
  const analyticsState = useMemo<AnalyticsState>(() => {
    if (analyticsStatus === 'success' && analyticsData) return { status: 'ready', summary: analyticsData };
    if (analyticsStatus === 'error') {
      return isTidyForbiddenError(analyticsError) ? { status: 'forbidden' } : { status: 'error' };
    }
    return { status: 'loading' };
  }, [analyticsStatus, analyticsData, analyticsError]);

  const roleCheck: RoleCheckState = {
    status: roleQuery.isSuccess || roleQuery.isError ? 'ready' : 'loading',
    gaps: roleQuery.data?.gaps ?? EMPTY_GAPS,
    truncated: roleCandidates.length > checkedIds.length,
    failedCount: roleQuery.isError ? checkedIds.length : (roleQuery.data?.failedCount ?? 0),
  };

  const runArchive = async (row: TidyRow) => {
    // A ref, not state: a fast double click never sends two archives.
    if (archivingRef.current) return;
    archivingRef.current = true;
    setArchivingId(row.id);
    const slugAtStart = orgSlug;
    try {
      await signApi.archiveTemplate(row.id);
      // The person switched org meanwhile: the result belongs to the old org's panel, not this one.
      if (activeSlugRef.current !== slugAtStart) return;
      // The archived row leaves the list: focus the next row's heading (or the one before), else the summary line.
      const headings = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[data-tidy-row-heading]') ?? []);
      const ids = headings.map((el) => el.dataset.tidyRowHeading ?? '');
      const index = ids.indexOf(row.id);
      const nextId = index === -1 ? null : (ids[index + 1] ?? ids[index - 1] ?? null);
      pendingFocusRef.current = { kind: 'heading', id: nextId };
      setResults((prev) => ({ ...prev, [row.id]: { kind: 'archived', title: row.title } }));
      setLastResultId(row.id);
      // Narrow on purpose: the page list, this panel's list and that template's detail; the cached role checks of
      // the other templates stay valid.
      void queryClient.invalidateQueries({ queryKey: ['sign', 'templates', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'templates', 'tidy', 'list'] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'templates', 'detail', row.id] });
    } catch (error) {
      if (activeSlugRef.current !== slugAtStart) return;
      // The row stays with its error; focus stays on (or returns to) its heading.
      pendingFocusRef.current = { kind: 'heading', id: row.id };
      setResults((prev) => ({ ...prev, [row.id]: { kind: 'failed', title: row.title, error } }));
      setLastResultId(row.id);
    } finally {
      archivingRef.current = false;
      setArchivingId(null);
    }
  };

  const runVyCheck = async (row: TidyRow) => {
    if (vyChecks[row.id]?.phase === 'loading') return;
    setVyChecks((prev) => ({ ...prev, [row.id]: { phase: 'loading' } }));
    const slugAtStart = orgSlug;
    try {
      const [suggested, detail] = await Promise.all([
        // omitTitle: a title saved from a sent contract can name the counterparty, so Vy gets a neutral one (#8426).
        signApi.suggestTemplateFields({ templateId: row.id, language, omitTitle: true }),
        signApi.getTemplate(row.id),
      ]);
      // AI output is tainted: it only fills a read-only list; the person adds fields in the template editor.
      // The person switched org meanwhile: the answer belongs to the old org's template.
      if (activeSlugRef.current !== slugAtStart) return;
      const targetRole = pickSuggestionTargetRole(detail.roles);
      const missing = missingSuggestedTemplateFields(detail.fields, suggested.fields, targetRole?.id ?? null);
      setVyChecks((prev) => ({ ...prev, [row.id]: { phase: 'ready', source: suggested.source, missing } }));
    } catch (error) {
      if (activeSlugRef.current !== slugAtStart) return;
      setVyChecks((prev) => ({ ...prev, [row.id]: { phase: 'error', error } }));
    }
  };

  return (
    <Card ref={panelRef} data-testid="sign-template-tidy-panel">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 space-y-0">
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-11"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          onClick={() => setOpen((prev) => !prev)}
          data-testid="sign-template-tidy-toggle"
        >
          {open ? t('hideButton') : t('openButton')}
        </Button>
      </CardHeader>
      {open ? (
        <CardContent id={bodyId}>
          {templatesQuery.isLoading ? (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">{t('loading')}</p>
              <ListSkeleton rows={3} />
            </div>
          ) : templatesQuery.isError ? (
            <div className="space-y-2">
              <ErrorText>{t('loadError')}</ErrorText>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => void templatesQuery.refetch()}
              >
                {t('retry')}
              </Button>
            </div>
          ) : templatesQuery.data ? (
            <SignTemplateTidyView
              windowDays={windowDays}
              onWindowChange={setWindowDays}
              templates={templatesQuery.data.templates}
              listTruncated={templatesQuery.data.listTruncated}
              analytics={analyticsState}
              onRetryAnalytics={() => void analyticsQuery.refetch()}
              roleCheck={roleCheck}
              now={now}
              canWrite={canWrite}
              keptIds={keptIds}
              archivingId={archivingId}
              results={results}
              lastResultId={lastResultId}
              vyChecks={vyChecks}
              onKeep={(row) => {
                // The Keep button unmounts: move focus to the kept row's hint, right before Vy's check.
                pendingFocusRef.current = { kind: 'kept', id: row.id };
                setKeptIds((prev) => new Set(prev).add(row.id));
              }}
              onArchive={(row) => setArchiveTarget(row)}
              onOpenTemplate={onOpenTemplate}
              onVyCheck={(row) => void runVyCheck(row)}
            />
          ) : null}
        </CardContent>
      ) : null}
      {/* One confirmation per template: archive is one-way (there is no restore command). */}
      <ConfirmDialog
        open={archiveTarget !== null}
        onOpenChange={(next) => {
          if (!next) setArchiveTarget(null);
        }}
        finalFocus={() => {
          // Confirmed: the Archive button is busy and its row may leave, so focus the row heading; cancelled: default.
          // A row already gone means the archive settled first and focus has moved on, so leave it there.
          const id = confirmedArchiveIdRef.current;
          confirmedArchiveIdRef.current = null;
          if (!id) return true;
          return rowHeading(id) ?? false;
        }}
        title={archiveTarget ? t('archiveConfirmTitle', { title: archiveTarget.title }) : ''}
        description={
          // Flagged only as unused: usage counts only the contracts this person can see, so say it before a one-way step.
          archiveTarget && archiveTarget.flags.length === 1 && archiveTarget.flags[0] === 'unused'
            ? `${t('archiveConfirmDescription')} ${t('archiveConfirmUnusedHint')}`
            : t('archiveConfirmDescription')
        }
        confirm={t('archiveConfirm')}
        destructive
        onConfirm={() => {
          const target = archiveTarget;
          confirmedArchiveIdRef.current = target?.id ?? null;
          setArchiveTarget(null);
          if (target) void runArchive(target);
        }}
      />
    </Card>
  );
}
