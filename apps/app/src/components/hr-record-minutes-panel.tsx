// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): HR record panel (candidate or employee) displaying frozen
// published meeting minutes copies, consent metadata, Vy provenance, source status notes,
// and detach/remove action. Restricted to org owners and admins; sensitive read audited.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_MINUTES_COPY_CONSENT_METHODS,
  HR_MINUTES_COPY_KINDS,
  HR_MINUTES_COPY_SOURCE_STATUSES,
  type HrMinutesCopyConsentMethod,
  type HrMinutesCopyKind,
  type HrMinutesCopySourceStatus,
  type HrMinutesCopyView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText, retryFocus, retryLoad } from './ui.tsx';

type HrRecordMinutesPanelProps =
  | { candidateId: string; employeeId?: never }
  | { employeeId: string; candidateId?: never };

interface RemoveMutationVars {
  copyId: string;
  startedOrg: string | null;
  startedOrgId: string;
  startedCacheEpoch: number;
  startedRecordKey: string;
  startedScopeKey: string;
  startedScopeEpoch: number;
  attempt: number;
}

const KNOWN_KINDS: ReadonlySet<string> = new Set(HR_MINUTES_COPY_KINDS);
const KNOWN_SOURCE_STATUSES: ReadonlySet<string> = new Set(HR_MINUTES_COPY_SOURCE_STATUSES);
const KNOWN_CONSENT_METHODS: ReadonlySet<string> = new Set(HR_MINUTES_COPY_CONSENT_METHODS);

const RAW_UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const PAREN_UUID_RE = /\(\s*(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])\s*\)/gi;

function isKnownKind(value: unknown): value is HrMinutesCopyKind {
  return typeof value === 'string' && KNOWN_KINDS.has(value);
}

function isKnownSourceStatus(value: unknown): value is HrMinutesCopySourceStatus {
  return typeof value === 'string' && KNOWN_SOURCE_STATUSES.has(value);
}

function isKnownConsentMethod(value: unknown): value is HrMinutesCopyConsentMethod {
  return typeof value === 'string' && KNOWN_CONSENT_METHODS.has(value);
}

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  const unified = value.replace(/\r\n?/g, '\n');
  let out = '';
  for (const ch of unified) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || code === 0x2028 || code === 0x2029) {
      out += preserveNewline ? '\n' : ' ';
      continue;
    }
    if (ch === '\t') {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isInvisibleFormat =
      code === 0x00ad ||
      code === 0x200b ||
      code === 0x200c ||
      code === 0x200d ||
      code === 0x2060 ||
      code === 0xfeff ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isLoneSurrogate && !isBidi && !isInvisibleFormat) {
      out += ch;
    }
  }
  return out.replace(/\p{Cf}+/gu, '').normalize('NFC');
}

/**
 * Sanitizes single-line PDPL consent and minutes metadata text:
 * strips C0/C1 controls, Unicode BiDi/invisible format chars, lone UTF-16 surrogates,
 * normalizes Vietnamese diacritics to NFC, and optionally scrubs raw UUID tokens.
 */
export function sanitizeHrMinutesInline(
  value: string | null | undefined,
  options: { stripUuids?: boolean } = {},
): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = stripUnsafeChars(value, false).replace(/\p{White_Space}+/gu, ' ');
  if (options.stripUuids) {
    out = out.replace(PAREN_UUID_RE, '').replace(RAW_UUID_RE, '');
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

/**
 * Sanitizes multiline minutes summary text while preserving intentional line breaks:
 * strips C0/C1 controls, Unicode BiDi/invisible format chars, lone UTF-16 surrogates,
 * and normalizes Vietnamese diacritics to NFC.
 */
export function sanitizeHrMinutesMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeChars(value, true)
    .split('\n')
    .map((line) => line.replace(/\p{White_Space}+/gu, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Formats the PDPL consent confirmer name without ever exposing raw UUIDs or blank strings. */
export function formatConsentConfirmedBy(name: string | null | undefined): string {
  const cleaned = sanitizeHrMinutesInline(name, { stripUuids: true });
  return cleaned !== '' ? cleaned : '-';
}

/** Validates a consent timestamp before formatting so corrupt timestamps never render literal "Invalid Date". */
export function formatSafeConsentDateTime(
  value: string | null | undefined,
  formatDateTime: (date: string) => string,
): string {
  if (typeof value !== 'string') return '-';
  const trimmed = sanitizeHrMinutesInline(value);
  if (trimmed === '' || !Number.isFinite(Date.parse(trimmed))) return '-';
  try {
    const formatted = sanitizeHrMinutesInline(formatDateTime(trimmed));
    if (formatted === '' || /invalid\s+date/i.test(formatted)) return '-';
    return formatted;
  } catch {
    return '-';
  }
}

export function HrRecordMinutesPanel(props: HrRecordMinutesPanelProps) {
  const t = useTranslations('hrMinutesCopy');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const currentOrg = getCurrentOrg();
  const orgId = typeof orgQuery.data?.orgId === 'string' ? orgQuery.data.orgId : '';
  const role = orgQuery.data?.role ?? '';
  const isManager = role === 'owner' || role === 'admin';
  const recordKey =
    props.candidateId !== undefined ? `candidate:${props.candidateId}` : `employee:${props.employeeId}`;
  const scopeKey = `${currentOrg ?? ''}\u0000${orgId}\u0000${role}\u0000${recordKey}`;
  const input =
    props.candidateId !== undefined ? { candidateId: props.candidateId } : { employeeId: props.employeeId };

  const [removeError, setRemoveError] = useState<unknown>(null);
  const [scopeState, setScopeState] = useState({ scopeKey, epoch: 0 });
  let activeScopeEpoch = scopeState.epoch;
  if (scopeState.scopeKey !== scopeKey) {
    activeScopeEpoch = scopeState.epoch + 1;
    setScopeState({ scopeKey, epoch: activeScopeEpoch });
    setRemoveError(null);
  }

  const mountedRef = useRef(true);
  const removingRef = useRef(false);
  const removeAttemptRef = useRef(0);
  const activeOrgIdRef = useRef(orgId);
  const activeRecordKeyRef = useRef(recordKey);
  const activeScopeKeyRef = useRef(scopeKey);
  const activeScopeEpochRef = useRef(activeScopeEpoch);
  const lastScopeKeyRef = useRef(scopeKey);
  const retryButtonRef = useRef<HTMLButtonElement>(null);

  const listQuery = useQuery({
    ...orpc.hr.minutesCopy.list.queryOptions({ input }),
    enabled: isManager,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const isCurrentRemove = (vars: RemoveMutationVars): boolean =>
    mountedRef.current &&
    getCurrentOrg() === vars.startedOrg &&
    getCacheEpoch(queryClient) === vars.startedCacheEpoch &&
    (vars.startedOrgId === '' || activeOrgIdRef.current === vars.startedOrgId) &&
    activeRecordKeyRef.current === vars.startedRecordKey &&
    activeScopeKeyRef.current === vars.startedScopeKey &&
    activeScopeEpochRef.current === vars.startedScopeEpoch &&
    removeAttemptRef.current === vars.attempt;

  const remove = useMutation<unknown, unknown, RemoveMutationVars>({
    mutationFn: ({ copyId }) => orpc.hr.minutesCopy.delete.call({ copyId }),
    onSuccess: async (_res, vars) => {
      if (!isCurrentRemove(vars)) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.minutesCopy.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() }),
      ]);
      if (!isCurrentRemove(vars)) return;
      setRemoveError(null);
      toast(t('removed'), 'success');
    },
    onError: (err, vars) => {
      if (!isCurrentRemove(vars)) return;
      const resolvedError = err ?? new Error('Failed to remove minutes copy');
      setRemoveError(resolvedError);
      toast(t('removeFailed', { message: errorMessage(resolvedError) }), 'error');
    },
    onSettled: (_data, _err, vars) => {
      if (removeAttemptRef.current === vars.attempt) {
        removingRef.current = false;
      }
    },
  });

  const removeResetRef = useRef(remove.reset);
  useEffect(() => {
    removeResetRef.current = remove.reset;
  }, [remove.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      removeAttemptRef.current += 1;
      removingRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeOrgIdRef.current = orgId;
    activeRecordKeyRef.current = recordKey;
    activeScopeKeyRef.current = scopeKey;
    activeScopeEpochRef.current = activeScopeEpoch;
    if (lastScopeKeyRef.current === scopeKey) return;
    lastScopeKeyRef.current = scopeKey;
    removeAttemptRef.current += 1;
    removingRef.current = false;
    setRemoveError(null);
    removeResetRef.current();
  }, [orgId, recordKey, scopeKey, activeScopeEpoch]);

  useEffect(() => {
    if (retryFocus.pending && !listQuery.isFetching && listQuery.error) {
      retryFocus.pending = false;
      retryButtonRef.current?.focus();
    }
  }, [listQuery.isFetching, listQuery.error]);

  if (!isManager) return null;

  const items: readonly HrMinutesCopyView[] = listQuery.data?.items ?? [];
  const isRemoving =
    remove.isPending &&
    remove.variables?.startedScopeKey === scopeKey &&
    remove.variables?.startedScopeEpoch === activeScopeEpoch;
  const removingCopyId = isRemoving ? (remove.variables?.copyId ?? null) : null;

  const handleRemove = (copyId: string) => {
    if (removingRef.current || isRemoving) return;
    removingRef.current = true;
    const attempt = ++removeAttemptRef.current;
    setRemoveError(null);
    const vars: RemoveMutationVars = {
      copyId,
      startedOrg: getCurrentOrg(),
      startedOrgId: orgId,
      startedCacheEpoch: getCacheEpoch(queryClient),
      startedRecordKey: recordKey,
      startedScopeKey: scopeKey,
      startedScopeEpoch: activeScopeEpoch,
      attempt,
    };
    try {
      remove.mutate(vars);
    } catch (err) {
      if (removeAttemptRef.current === attempt) {
        removingRef.current = false;
      }
      if (
        mountedRef.current &&
        activeRecordKeyRef.current === recordKey &&
        activeScopeKeyRef.current === scopeKey &&
        activeScopeEpochRef.current === activeScopeEpoch
      ) {
        const resolvedError = err ?? new Error('Failed to remove minutes copy');
        setRemoveError(resolvedError);
        toast(t('removeFailed', { message: errorMessage(resolvedError) }), 'error');
      }
    }
  };

  return (
    <section className="mt-4 border-t pt-4" data-testid="hr-record-minutes-panel">
      <div className="mb-2 space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>

      {listQuery.error ? (
        <div className="space-y-2">
          <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
          <Button
            ref={retryButtonRef}
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={listQuery.isFetching}
            disabled={listQuery.isFetching}
            onClick={() => void retryLoad(() => listQuery.refetch())}
            data-testid="hr-record-minutes-retry"
          >
            {tCommon('retry')}
          </Button>
        </div>
      ) : listQuery.isPending ? (
        <div
          className="space-y-2 rounded-md bg-muted/30 p-3"
          aria-busy="true"
          data-testid="hr-record-minutes-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-10 rounded-full" />
              <Skeleton className="h-5 w-28 rounded-full" />
            </div>
            <Skeleton className="h-7 w-20 rounded-md" />
          </div>
          <Skeleton className="h-3.5 w-72 max-w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
      ) : items.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="hr-record-minutes-empty">
          {t('empty')}
        </p>
      ) : (
        <>
          {removeError ? <ErrorText>{errorMessage(removeError)}</ErrorText> : null}
          <div className="divide-y divide-border rounded-md bg-muted/30">
            {items.map((item) => {
              const isErased = item.erasedAt !== null && item.erasedAt !== undefined;
              const kindLabel = isKnownKind(item.kind) ? t(`kinds.${item.kind}`) : '-';
              const safeSourceStatus: HrMinutesCopySourceStatus = isKnownSourceStatus(item.sourceStatus)
                ? item.sourceStatus
                : 'unknown';
              const consentMethodLabel = isKnownConsentMethod(item.consentMethod)
                ? t(`consentMethods.${item.consentMethod}`)
                : '-';
              const safeLanguage = sanitizeHrMinutesInline(item.language, { stripUuids: true }).toUpperCase();
              const safeSubject = sanitizeHrMinutesInline(item.consentSubjectName, { stripUuids: true }) || '-';
              const safeNoticeVersion = sanitizeHrMinutesInline(item.consentNoticeVersion, { stripUuids: true }) || '-';
              const safeConfirmedBy = formatConsentConfirmedBy(item.consentConfirmedByName);
              const safeConfirmedAt = formatSafeConsentDateTime(item.consentConfirmedAt, f.dateTime);
              const safeSummary = sanitizeHrMinutesMultiline(item.summary);
              const safeDecisions = (Array.isArray(item.decisions) ? item.decisions : [])
                .map((decision) => sanitizeHrMinutesInline(decision))
                .filter((decision) => decision !== '');
              const safeActionItems = (Array.isArray(item.actionItems) ? item.actionItems : [])
                .map((act) => ({
                  title: sanitizeHrMinutesInline(act?.title),
                  who: sanitizeHrMinutesInline(act?.who, { stripUuids: true }),
                  when: sanitizeHrMinutesInline(act?.when),
                }))
                .filter((act) => act.title !== '' || act.who !== '' || act.when !== '');

              return (
                <article
                  key={`${recordKey}:${item.id}`}
                  className="space-y-2 p-3 text-sm"
                  data-testid="hr-record-minutes-card"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{kindLabel}</Badge>
                      {safeLanguage !== '' && <Badge variant="secondary">{safeLanguage}</Badge>}
                      {item.feature !== 'manual' && <Badge variant="outline">{t('vyBadge')}</Badge>}
                      {isErased ? (
                        <Badge variant="destructive" data-testid="hr-record-minutes-erased-badge">
                          {t('erasedBadge')}
                        </Badge>
                      ) : (
                        <Badge
                          variant={safeSourceStatus === 'current' ? 'secondary' : 'warning'}
                          data-testid="hr-record-minutes-source-status"
                        >
                          {t(`sourceStatus.${safeSourceStatus}`)}
                        </Badge>
                      )}
                    </div>
                    <ConfirmDialog
                      title={t('removeAction')}
                      description={t('removeConfirmText')}
                      confirm={t('removeConfirmButton')}
                      cancel={t('cancel')}
                      destructive
                      disabled={isRemoving}
                      onConfirm={() => handleRemove(item.id)}
                      render={
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="max-md:min-h-11"
                          loading={removingCopyId === item.id}
                          disabled={isRemoving}
                          data-testid={`hr-record-minutes-remove-${item.id}`}
                        />
                      }
                    >
                      {t('removeAction')}
                    </ConfirmDialog>
                  </div>

                  <p className="text-xs text-muted-foreground" data-testid="hr-record-minutes-consent">
                    {t('consentSummary', {
                      subject: safeSubject,
                      method: consentMethodLabel,
                      version: safeNoticeVersion,
                      by: safeConfirmedBy,
                      at: safeConfirmedAt,
                    })}
                  </p>

                  {!isErased && (
                    <div className="space-y-2">
                      <div>
                        <p className="text-xs font-medium text-muted-foreground">{t('summaryLabel')}</p>
                        <p className="whitespace-pre-wrap text-foreground" data-testid="hr-record-minutes-summary">
                          {safeSummary}
                        </p>
                      </div>

                      {safeDecisions.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground">{t('decisionsLabel')}</p>
                          <ul className="list-disc space-y-0.5 pl-5 text-foreground">
                            {safeDecisions.map((decision, idx) => (
                              <li key={`${item.id}-d-${idx}`}>{decision}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {safeActionItems.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-muted-foreground">{t('actionItemsLabel')}</p>
                          <ul className="list-disc space-y-0.5 pl-5 text-foreground">
                            {safeActionItems.map((act, idx) => {
                              const meta = [act.who, act.when].filter(Boolean).join(' · ');
                              return (
                                <li key={`${item.id}-a-${idx}`}>
                                  {act.title}
                                  {meta ? (act.title ? ` (${meta})` : meta) : ''}
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
