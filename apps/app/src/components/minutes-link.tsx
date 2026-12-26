// SPDX-License-Identifier: AGPL-3.0-only
// The link to the published minutes for people outside the org (Meetings, #4822). Two parts:
//   MinutesLinkSwitchCard  in the Meetings settings, for every member to read and an owner or admin to change: "Chia sẻ biên bản ra ngoài", off by default. While it is off no link can be made or opened.
//                          For an owner or admin (#4952), also lists the org's live minutes links with safe title hiding for unreadable attendees-only meetings and a Revoke action.
//   MinutesLinkPanel       on the recorder's meeting page (and, for an owner or admin who is not the recorder, a manager view: the same list and "Thu hồi", no create button; #4947), under the published minutes: "Tạo liên kết" makes a read-only link and shows the full address ONCE with a Copy button (the server keeps only a hash of
//                          the token and cannot show it again); the list says which links are live, expired or revoked and how often each was opened, never a token; "Thu hồi" ends a live link after a confirm.
// No money and no AI part here: a person decides what to share and with whom, and the core works with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { MINUTES_LINKS_MAX, MINUTES_LINK_DAYS, type MinutesLinkItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing } from '../lib/ime.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  MINUTES_LINK_FILTERS,
  countMinutesLinks,
  filterMinutesLinks,
  filterOrgMinutesLinks,
  formatMinutesLinkInviteMessage,
  sanitizeShareCopyText,
  type MinutesLinkFilter,
} from '../lib/meeting-share-governance-workbench.ts';
import { copyText, minutesShareUrl } from '../lib/minutes-link.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { MeetingShareCheck } from './meeting-share-check.tsx';
import { ErrorText, LoadError } from './ui.tsx';

// True when focus dropped to body/null/disconnected (or optionally remained inside a closing dialog), so focus recovery never steals focus the user moved elsewhere.
function shouldRecoverFocus(allowInsideDialog = false): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (active === null || active === document.body || !active.isConnected) return true;
  return allowInsideDialog && typeof Element !== 'undefined' && active instanceof Element && active.closest('[data-slot="dialog-content"]') !== null;
}

const COPY_FEEDBACK_MS = 4000;

// A check that the org and the query cache are still the ones a mutation started in: a late answer never touches another org.
function captureOrgScope(): () => boolean {
  const org = getCurrentOrg();
  const epoch = getCacheEpoch(queryClient);
  return () => getCurrentOrg() === org && getCacheEpoch(queryClient) === epoch;
}

// One line of text typed by people: no control, bidi or invisible characters, NFC.
function cleanLabel(value: string | null): string {
  return value === null ? '' : sanitizeShareCopyText(value).replace(/\s+/g, ' ');
}

function safeViews(views: number): number {
  return Number.isFinite(views) && views > 0 ? Math.trunc(views) : 0;
}

function useSafeDateTime(): (value: string) => string {
  const f = useFormat();
  return (value) => (Number.isNaN(Date.parse(value)) ? '-' : f.dateTime(value));
}

// ---------------------------------------------------------------------------
// The org setting (Meetings settings)
// ---------------------------------------------------------------------------
export function MinutesLinkSwitchCard({ slug }: { slug?: string | undefined } = {}) {
  return <MinutesLinkSwitchCardInner key={slug ?? ''} slug={slug} />;
}

function MinutesLinkSwitchCardInner({ slug }: { slug?: string | undefined }) {
  const t = useTranslations('meetings.minutesLinkSwitch');
  const tLink = useTranslations('meetings.minutesLink');
  const dateTime = useSafeDateTime();
  const searchId = useId();
  const query = useQuery(orpc.meetings.minutesLink.switch.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const orgListQuery = useQuery({ ...orpc.meetings.minutesLink.orgList.queryOptions({ input: {} }), enabled: canEdit, refetchOnWindowFocus: false });
  const enabled = query.data?.enabled === true;
  const orgHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRevokeIdRef = useRef<string | null>(null);
  const pendingRestoreIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const flipInFlightRef = useRef(false);
  const revokeInFlightRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const getOrgFocusTarget = () => orgHeadingRef.current ?? toggleRef.current;
  const flip = useMutation({
    mutationFn: (next: boolean) => orpc.meetings.minutesLink.switch.set.call({ enabled: next }),
    onMutate: () => ({ sameScope: captureOrgScope() }),
    onSuccess: async (_data, _next, context) => {
      if (!context.sameScope()) return;
      // The panels of the meeting pages read the setting through their own list.
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesLink.key() });
      if (!mountedRef.current || !context.sameScope()) return;
      toast(t('saved'), 'success');
    },
    onSettled: () => {
      flipInFlightRef.current = false;
    },
  });
  const revoke = useMutation({
    mutationFn: (args: { meetingId: string; linkId: string }) => orpc.meetings.minutesLink.revoke.call(args),
    onMutate: () => ({ sameScope: captureOrgScope() }),
    onError: (_err, _args, context) => {
      if (context?.sameScope()) void queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesLink.key() });
    },
    onSuccess: async (_data, _args, context) => {
      if (!context.sameScope()) return;
      if (mountedRef.current) toast(tLink('revoked'), 'success');
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesLink.key() });
    },
    onSettled: () => {
      revokeInFlightRef.current = false;
    },
  });
  const mutationBusy = flip.isPending || revoke.isPending;
  const orgItems = orgListQuery.data?.items ?? [];
  const [orgFilter, setOrgFilter] = useState<MinutesLinkFilter>('all');
  const [orgSearch, setOrgSearch] = useState('');
  const orgCounts = countMinutesLinks(orgItems);
  const filteredOrgItems = filterOrgMinutesLinks(orgItems, orgFilter, orgSearch);
  useEffect(() => {
    const id = pendingRestoreIdRef.current;
    if (!id || revoke.isPending) return;
    if (revoke.isError) {
      pendingRestoreIdRef.current = null;
      return;
    }
    if (!orgItems.some((item) => item.id === id)) {
      pendingRestoreIdRef.current = null;
      if (shouldRecoverFocus()) getOrgFocusTarget()?.focus();
    }
  }, [orgItems, revoke.isPending, revoke.isError]);

  if (query.isPending) return null;
  return (
    <Card data-testid="minutes-link-switch-card">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>{t('title')}</CardTitle>
        <CardDescription>{t('hint', { days: MINUTES_LINK_DAYS })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.data ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={enabled ? 'default' : 'outline'} data-testid="minutes-link-switch-state">
                {enabled ? t('stateOn') : t('stateOff')}
              </Badge>
              {canEdit ? (
                <Button
                  ref={toggleRef}
                  size="sm"
                  variant="outline"
                  className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`}
                  loading={flip.isPending}
                  disabled={mutationBusy}
                  onClick={() => {
                    if (flipInFlightRef.current || revokeInFlightRef.current || flip.isPending || revoke.isPending) return;
                    flipInFlightRef.current = true;
                    flip.mutate(!enabled);
                  }}
                  data-testid="minutes-link-switch-toggle"
                >
                  {enabled ? t('turnOff') : t('turnOn')}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
              )}
            </div>
            {query.error ? <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} /> : null}
            {flip.error ? <ErrorText>{errorMessage(flip.error)}</ErrorText> : null}
          </>
        ) : query.error ? (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        ) : null}
        {orgQuery.error ? <LoadError error={orgQuery.error} refetch={orgQuery.refetch} isFetching={orgQuery.isFetching} /> : null}
        {canEdit && (orgListQuery.data !== undefined || orgListQuery.error) ? (
          <div className="space-y-2 border-t pt-3" data-testid="org-minutes-links">
            <h3 ref={orgHeadingRef} tabIndex={-1} className="text-xs font-medium text-muted-foreground outline-none">
              {t('orgListTitle')}
            </h3>
            {orgListQuery.error ? (
              <LoadError error={orgListQuery.error} refetch={orgListQuery.refetch} isFetching={orgListQuery.isFetching} />
            ) : orgItems.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="org-minutes-links-empty">
                {t('orgListEmpty')}
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground" data-testid="org-minutes-links-counts">
                  {tLink('countsSummary', {
                    live: String(orgCounts.live),
                    viewed: String(orgCounts.viewed),
                    neverViewed: String(orgCounts.never_viewed),
                    expiringSoon: String(orgCounts.expiring_soon),
                    ended: String(orgCounts.ended),
                  })}
                </p>
                <div className="space-y-1">
                  <Label htmlFor={searchId} className="sr-only">
                    {t('orgSearchLabel')}
                  </Label>
                  <Input
                    id={searchId}
                    type="search"
                    className="max-md:min-h-11"
                    value={orgSearch}
                    placeholder={t('orgSearchPlaceholder')}
                    aria-label={t('orgSearchLabel')}
                    onChange={(e) => setOrgSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && !isImeComposing(e) && orgSearch !== '') {
                        e.preventDefault();
                        e.stopPropagation();
                        e.nativeEvent?.stopPropagation?.();
                        setOrgSearch('');
                      }
                    }}
                    data-testid="org-minutes-links-search"
                  />
                </div>
                <div role="group" aria-label={t('orgFilterLabel')} className="flex flex-wrap items-center gap-1" data-testid="org-minutes-links-filters">
                  {MINUTES_LINK_FILTERS.map((key) => (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={orgFilter === key ? 'default' : 'outline'}
                      aria-pressed={orgFilter === key}
                      className={PHONE_TARGET}
                      onClick={() => setOrgFilter(key)}
                      data-testid={`org-minutes-links-filter-${key}`}
                    >
                      {`${tLink(`filter.${key}`)} (${orgCounts[key]})`}
                    </Button>
                  ))}
                </div>
                {filteredOrgItems.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" data-testid="org-minutes-links-filter-empty">
                    <p className="text-xs text-muted-foreground">{t('orgFilterEmpty')}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setOrgFilter('all');
                        setOrgSearch('');
                      }}
                      data-testid="org-minutes-links-filter-reset"
                    >
                      {t('orgFilterReset')}
                    </Button>
                  </div>
                ) : (
                  <ul className="divide-y rounded-lg border text-sm" data-testid="org-minutes-links-list">
                    {filteredOrgItems.map((l) => {
                      const title = cleanLabel(l.meetingTitle) || '-';
                      const createdByName = cleanLabel(l.createdByName);
                      const meetingLabel = l.canOpenMeeting && l.meetingTitle !== null ? title : t('orgListPrivate');
                      return (
                        <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2" data-testid="org-minutes-link-item">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="min-w-0">
                              {l.canOpenMeeting && l.meetingTitle !== null ? (
                                slug ? (
                                  <Link
                                    to="/$slug/meetings/$id"
                                    params={{ slug, id: l.meetingId }}
                                    className="inline-flex min-h-11 items-center font-medium text-link underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 sm:min-h-0"
                                    data-testid="org-minutes-link-meeting"
                                  >
                                    <span className="min-w-0 break-words">{title}</span>
                                  </Link>
                                ) : (
                                  <span className="font-medium text-foreground break-words" data-testid="org-minutes-link-meeting">
                                    {title}
                                  </span>
                                )
                              ) : (
                                <span className="italic text-muted-foreground" data-testid="org-minutes-link-private">
                                  {t('orgListPrivate')}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              {[
                                createdByName ? t('orgListCreatedBy', { name: createdByName }) : null,
                                l.views !== null ? tLink('views', { count: safeViews(l.views) }) : null,
                                tLink('created', { at: dateTime(l.createdAt) }),
                                tLink('expires', { at: dateTime(l.expiresAt) }),
                                l.canOpenMeeting && l.views !== null
                                  ? l.firstViewedAt
                                    ? tLink('firstViewed', { at: dateTime(l.firstViewedAt) })
                                    : tLink('neverViewed')
                                  : null,
                              ]
                                .filter((part): part is string => part !== null)
                                .join(' · ')}
                            </p>
                          </div>
                          <ConfirmDialog
                            disabled={mutationBusy}
                            onOpenChange={(nextOpen) => {
                              if (nextOpen) confirmedRevokeIdRef.current = null;
                            }}
                            finalFocus={() => {
                              if (confirmedRevokeIdRef.current !== l.id) return true;
                              if (!shouldRecoverFocus(true)) return false;
                              return getOrgFocusTarget() ?? true;
                            }}
                            render={
                              <Button
                                variant="ghost"
                                size="sm"
                                className="min-h-11 shrink-0"
                                loading={revoke.isPending && revoke.variables?.linkId === l.id}
                                disabled={mutationBusy}
                                aria-label={t('orgListRevokeFor', { meeting: meetingLabel, at: dateTime(l.createdAt) })}
                                data-testid="org-minutes-link-revoke"
                              />
                            }
                            destructive
                            title={tLink('revokeTitle')}
                            description={tLink('revokeConfirmManager')}
                            confirm={tLink('revoke')}
                            onConfirm={() => {
                              if (revokeInFlightRef.current || flipInFlightRef.current || revoke.isPending || flip.isPending) return;
                              confirmedRevokeIdRef.current = l.id;
                              pendingRestoreIdRef.current = l.id;
                              revokeInFlightRef.current = true;
                              revoke.mutate({ meetingId: l.meetingId, linkId: l.id });
                            }}
                          >
                            {tLink('revoke')}
                          </ConfirmDialog>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
            {revoke.error ? <ErrorText>{errorMessage(revoke.error)}</ErrorText> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The recorder's panel
// ---------------------------------------------------------------------------
export type CopyOutcome = 'idle' | 'copied' | 'failed';

export interface MinutesLinkViewProps {
  slug: string | undefined;
  enabled: boolean;
  items: readonly MinutesLinkItem[];
  // An owner or admin can turn the org setting on; the others are told whom to ask.
  canEnable: boolean;
  // False for an owner or admin who is not the recorder (#4947): they see the links and can end one, they cannot make one.
  canCreate?: boolean | undefined;
  // The address of the link made a moment ago, kept in this page only until it is hidden or left.
  made: { linkId?: string | undefined; url: string; expiresAt: string } | null;
  copy: CopyOutcome;
  creating: boolean;
  revokingId: string | null;
  error: unknown;
  urlRef?: RefObject<HTMLInputElement | null> | undefined;
  onCreate: () => void;
  onRevoke: (linkId: string) => void;
  onCopy: () => void;
  onDismiss: () => void;
  idPrefix?: string | undefined;
}

function CreatedMinutesLinkBanner({
  made,
  copy,
  urlRef,
  idPrefix,
  onCopy,
  onDismiss,
}: {
  made: { url: string; expiresAt: string };
  copy: CopyOutcome;
  urlRef?: RefObject<HTMLInputElement | null> | undefined;
  idPrefix: string;
  onCopy: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations('meetings.minutesLink');
  const dateTime = useSafeDateTime();
  const inviteCopy = useCopyFeedback(copyInsightsText);
  const expiresFormatted = dateTime(made.expiresAt);
  return (
    <div className="space-y-2 rounded-lg border border-primary/40 p-3" data-testid="minutes-link-made">
      <h4 className="text-sm font-medium text-foreground">{t('madeTitle')}</h4>
      <p className="text-xs font-medium text-warning" data-testid="minutes-link-once">
        {t('madeWarn')}
      </p>
      <p className="text-xs text-muted-foreground">{t('madeUntil', { at: expiresFormatted })}</p>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}minutes-link-url`}>{t('linkLabel')}</Label>
        <div className="flex flex-wrap gap-2">
          <Input id={`${idPrefix}minutes-link-url`} ref={urlRef} readOnly value={made.url} className="min-w-0 flex-1" autoComplete="off" spellCheck={false} onFocus={(e) => e.target.select()} data-testid="minutes-link-url" />
          <Button type="button" size="sm" variant="outline" className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`} onClick={onCopy} data-testid="minutes-link-copy">
            {t('copy')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`}
            onClick={() => {
              const message = formatMinutesLinkInviteMessage({
                url: made.url,
                labels: {
                  intro: t('inviteIntro'),
                  expiresLine: t('inviteExpiry', { at: expiresFormatted }),
                },
              });
              inviteCopy.run(message);
            }}
            data-testid="minutes-link-copy-invite"
          >
            {t('copyInvite')}
          </Button>
        </div>
        {/* Always in the page, so a screen reader reads the words when they appear. */}
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="minutes-link-copy-status">
          {copy === 'copied' ? t('copied') : copy === 'failed' ? t('copyFailed') : ''}
        </p>
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="minutes-link-invite-copy-status">
          {inviteCopy.state === 'copied' ? t('inviteCopied') : inviteCopy.state === 'failed' ? t('inviteCopyFailed') : ''}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`}
        onClick={onDismiss}
        data-testid="minutes-link-dismiss"
      >
        {t('dismiss')}
      </Button>
    </div>
  );
}

export function MinutesLinkView({
  slug,
  enabled,
  items,
  canEnable,
  canCreate = true,
  made,
  copy,
  creating,
  revokingId,
  error,
  urlRef,
  onCreate,
  onRevoke,
  onCopy,
  onDismiss,
  idPrefix = '',
}: MinutesLinkViewProps) {
  const t = useTranslations('meetings.minutesLink');
  const dateTime = useSafeDateTime();
  const [filter, setFilter] = useState<MinutesLinkFilter>('all');
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const createRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRevokeIdRef = useRef<string | null>(null);
  const pendingRestoreIdRef = useRef<string | null>(null);
  const prevMadeRef = useRef(made);
  const getPanelFocusTarget = () => (createRef.current && !createRef.current.disabled ? createRef.current : headingRef.current);
  const live = items.filter((i) => i.state === 'live').length;
  const full = live >= MINUTES_LINKS_MAX;
  const revokeDisabled = revokingId !== null || creating;
  const counts = countMinutesLinks(items);
  const filteredItems = filterMinutesLinks(items, filter);

  useEffect(() => {
    const id = pendingRestoreIdRef.current;
    if (!id || revokingId === id) return;
    const item = items.find((entry) => entry.id === id);
    if (!item || item.state !== 'live') {
      pendingRestoreIdRef.current = null;
      if (shouldRecoverFocus()) getPanelFocusTarget()?.focus();
    } else if (revokingId === null) {
      pendingRestoreIdRef.current = null;
    }
  }, [items, revokingId]);

  useEffect(() => {
    const hadMade = prevMadeRef.current !== null;
    prevMadeRef.current = made;
    if (!hadMade || made !== null) return;
    if (shouldRecoverFocus()) getPanelFocusTarget()?.focus();
  }, [made]);

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby={`${idPrefix}minutes-link-title`} data-testid="minutes-link">
      <div className="space-y-1">
        <h3 id={`${idPrefix}minutes-link-title`} ref={headingRef} tabIndex={-1} className="text-sm font-medium text-foreground outline-none">
          {t('title')}
        </h3>
        <p className="text-xs text-muted-foreground">{canCreate ? t('hint') : t('managerHint')}</p>
      </div>

      {!canCreate ? null : !enabled ? (
        <div className="space-y-1 text-sm text-muted-foreground" data-testid="minutes-link-off">
          <p>{t('offNote')}</p>
          {canEnable ? (
            <p>
              {t('offAdmin')}{' '}
              {slug && (
                <Link to="/$slug/meetings" params={{ slug }} className="inline-flex min-h-11 items-center text-link underline sm:min-h-0">
                  {t('offAdminLink')}
                </Link>
              )}
            </p>
          ) : (
            <p>{t('offMember')}</p>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button ref={createRef} size="sm" className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`} loading={creating} disabled={full || revokingId !== null} onClick={onCreate} data-testid="minutes-link-create">
              {t('create')}
            </Button>
          </div>
          {full && (
            <p className="text-xs text-warning" role="status" data-testid="minutes-link-limit">
              {t('limit', { max: MINUTES_LINKS_MAX })}
            </p>
          )}
        </div>
      )}

      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}

      {made && (
        <CreatedMinutesLinkBanner
          key={made.linkId ?? 'made'}
          made={made}
          copy={copy}
          urlRef={urlRef}
          idPrefix={idPrefix}
          onCopy={onCopy}
          onDismiss={onDismiss}
        />
      )}

      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="minutes-link-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-muted-foreground">{t('listTitle')}</h4>
          <p className="text-xs text-muted-foreground" data-testid="minutes-link-counts">
            {t('countsSummary', {
              live: String(counts.live),
              viewed: String(counts.viewed),
              neverViewed: String(counts.never_viewed),
              expiringSoon: String(counts.expiring_soon),
              ended: String(counts.ended),
            })}
          </p>
          <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap items-center gap-1" data-testid="minutes-link-filters">
            {MINUTES_LINK_FILTERS.map((key) => (
              <Button
                key={key}
                type="button"
                size="sm"
                variant={filter === key ? 'default' : 'outline'}
                aria-pressed={filter === key}
                className={PHONE_TARGET}
                onClick={() => setFilter(key)}
                data-testid={`minutes-link-filter-${key}`}
              >
                {`${t(`filter.${key}`)} (${counts[key]})`}
              </Button>
            ))}
          </div>
          {filteredItems.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" data-testid="minutes-link-filter-empty">
              <p className="text-xs text-muted-foreground">{t('filterEmpty')}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => setFilter('all')}
                data-testid="minutes-link-filter-reset"
              >
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ul className="divide-y rounded-lg border text-sm" data-testid="minutes-link-list">
              {filteredItems.map((l) => (
                <li key={l.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="minutes-link-item">
                  <Badge variant={l.state === 'live' ? 'default' : 'outline'}>{t(`state.${l.state}`)}</Badge>
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block text-foreground">{t('created', { at: dateTime(l.createdAt) })}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[
                        l.state === 'revoked' && l.revokedAt ? t('revokedAt', { at: dateTime(l.revokedAt) }) : t('expires', { at: dateTime(l.expiresAt) }),
                        t('views', { count: safeViews(l.views) }),
                        l.firstViewedAt ? t('firstViewed', { at: dateTime(l.firstViewedAt) }) : t('neverViewed'),
                      ].join(' · ')}
                    </span>
                  </span>
                  {l.state === 'live' && (
                    <ConfirmDialog
                      disabled={revokeDisabled}
                      onOpenChange={(nextOpen) => {
                        if (nextOpen) confirmedRevokeIdRef.current = null;
                      }}
                      finalFocus={() => {
                        if (confirmedRevokeIdRef.current !== l.id) return true;
                        if (!shouldRecoverFocus(true)) return false;
                        return getPanelFocusTarget() ?? true;
                      }}
                      render={
                        <Button
                          variant="ghost"
                          size="sm"
                          className={`min-h-11 sm:min-h-0 ${PHONE_TARGET}`}
                          loading={revokingId === l.id}
                          disabled={revokeDisabled}
                          aria-label={t('revokeFor', { at: dateTime(l.createdAt) })}
                          data-testid="minutes-link-revoke"
                        />
                      }
                      destructive
                      title={t('revokeTitle')}
                      description={canCreate ? t('revokeConfirm') : t('revokeConfirmManager')}
                      confirm={t('revoke')}
                      onConfirm={() => {
                        if (revokeDisabled) return;
                        confirmedRevokeIdRef.current = l.id;
                        pendingRestoreIdRef.current = l.id;
                        onRevoke(l.id);
                      }}
                    >
                      {t('revoke')}
                    </ConfirmDialog>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted-foreground">{t('listNote')}</p>
        </div>
      )}
    </section>
  );
}

// Rendered for the recorder of a meeting with published minutes (the page decides); the list is the recorder's own and holds no token. With `manager` it is the view of an owner or admin who is not
// the recorder (#4947): nothing is asked or drawn for anyone else, there is no create button, and a meeting with no link draws nothing (an owner or admin sees a panel only when there is a link to end).
export function MinutesLinkPanel({
  meetingId,
  slug,
  manager = false,
  idPrefix = '',
}: {
  meetingId: string;
  slug?: string | undefined;
  manager?: boolean | undefined;
  idPrefix?: string | undefined;
}) {
  return <MinutesLinkPanelInner key={`${slug ?? ''}:${meetingId}`} meetingId={meetingId} slug={slug} manager={manager} idPrefix={idPrefix} />;
}

function MinutesLinkPanelInner({
  meetingId,
  slug,
  manager = false,
  idPrefix = '',
}: {
  meetingId: string;
  slug?: string | undefined;
  manager?: boolean | undefined;
  idPrefix?: string | undefined;
}) {
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const isAdmin = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  // A reader who is neither recorder nor owner or admin would be refused (403): the list is not even asked for.
  const list = useQuery({ ...orpc.meetings.minutesLink.list.queryOptions({ input: { meetingId } }), enabled: !manager || isAdmin });
  const [made, setMade] = useState<{ linkId: string; url: string; expiresAt: string } | null>(null);
  const [copy, setCopy] = useState<CopyOutcome>('idle');
  const urlRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const createInFlightRef = useRef(false);
  const revokeInFlightRef = useRef(false);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [urlError, setUrlError] = useState(false);
  const madeRef = useRef<{ linkId: string; url: string; expiresAt: string } | null>(null);
  const seenMadeInListRef = useRef(false);
  const t = useTranslations('meetings.minutesLink');
  const tCommon = useTranslations('common');

  const resetCopy = useCallback(() => {
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = null;
  }, []);

  const clearMade = useCallback(() => {
    resetCopy();
    seenMadeInListRef.current = false;
    madeRef.current = null;
    setMade(null);
    setCopy('idle');
  }, [resetCopy]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetCopy();
    };
  }, [resetCopy]);

  useEffect(() => {
    if (!made || !list.data) return;
    if (!list.data.enabled) {
      clearMade();
      return;
    }
    const entry = list.data.items.find((item) => item.id === made.linkId);
    if (entry) {
      if (entry.state === 'live') {
        seenMadeInListRef.current = true;
      } else {
        clearMade();
      }
      return;
    }
    if (seenMadeInListRef.current) {
      clearMade();
    }
  }, [made, list.data, clearMade]);

  const refresh = (targetMeetingId: string) =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesLink.list.queryKey({ input: { meetingId: targetMeetingId } }) }),
      queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesLink.orgList.key() }),
    ]);
  const create = useMutation({
    // The answer holds the one-time address: the cache keeps nothing of it once nobody observes the mutation.
    gcTime: 0,
    mutationFn: ({ meetingId: targetMeetingId }: { meetingId: string }) =>
      orpc.meetings.minutesLink.create.call({ meetingId: targetMeetingId }),
    onMutate: () => {
      setUrlError(false);
      return { sameScope: captureOrgScope() };
    },
    onSuccess: async (r, { meetingId: startedMeetingId }, context) => {
      if (!context.sameScope()) return;
      if (mountedRef.current) {
        // The only time the address exists on this screen: built from the path the command answered, kept in this component only.
        let url: string | null = null;
        try {
          url = minutesShareUrl(window.location.origin, r.path);
        } catch {
          setUrlError(true);
        }
        if (url !== null) {
          const nextMade = { linkId: r.linkId, url, expiresAt: r.expiresAt };
          resetCopy();
          seenMadeInListRef.current = false;
          madeRef.current = nextMade;
          setMade(nextMade);
          setCopy('idle');
        }
      }
      await refresh(startedMeetingId);
    },
    // A refusal (the switch went off, ten live links) is read again, so the panel shows how things stand now.
    onError: (_err, { meetingId: startedMeetingId }, context) => {
      if (context?.sameScope()) void refresh(startedMeetingId);
    },
    onSettled: () => {
      createInFlightRef.current = false;
    },
  });
  const revoke = useMutation({
    mutationFn: ({ meetingId: targetMeetingId, linkId }: { meetingId: string; linkId: string }) =>
      orpc.meetings.minutesLink.revoke.call({ meetingId: targetMeetingId, linkId }),
    onMutate: () => ({ sameScope: captureOrgScope() }),
    // A refusal (the link is gone, the org changed) is read again, so the list shows how things stand now.
    onError: (_err, { meetingId: startedMeetingId }, context) => {
      if (context?.sameScope()) void refresh(startedMeetingId);
    },
    onSuccess: async (_data, { meetingId: startedMeetingId, linkId }, context) => {
      if (!context.sameScope()) return;
      if (mountedRef.current) {
        toast(t('revoked'), 'success');
        // A refusal of an earlier create (ten live links) no longer stands once a link is ended.
        create.reset();
        setUrlError(false);
        if (madeRef.current?.linkId === linkId) {
          clearMade();
        }
      }
      await refresh(startedMeetingId);
    },
    onSettled: () => {
      revokeInFlightRef.current = false;
    },
  });
  // Where the address appears the keyboard goes with it, ready to copy.
  useEffect(() => {
    if (made) urlRef.current?.focus();
  }, [made]);

  if (manager && !isAdmin) return null;
  if (list.isPending) return null;
  // A failed re-read keeps what is already on screen, the one-time address included.
  if (!list.data) return <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />;
  if (manager && list.data.items.length === 0) return null;
  return (
    <>
      {!manager && <MeetingShareCheck meetingId={meetingId} />}
      {list.error ? <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} /> : null}
      <MinutesLinkView
        slug={slug}
        enabled={list.data.enabled}
        items={list.data.items}
        canEnable={isAdmin}
        canCreate={!manager}
        made={made}
        copy={copy}
        creating={create.isPending}
        revokingId={revoke.isPending ? (revoke.variables?.linkId ?? null) : null}
        error={create.error ?? revoke.error ?? (urlError ? new Error(tCommon('error')) : null)}
        urlRef={urlRef}
        onCreate={() => {
          if (createInFlightRef.current || revokeInFlightRef.current || create.isPending || revoke.isPending) return;
          createInFlightRef.current = true;
          create.mutate({ meetingId });
        }}
        onRevoke={(linkId) => {
          if (revokeInFlightRef.current || createInFlightRef.current || revoke.isPending || create.isPending) return;
          revokeInFlightRef.current = true;
          revoke.mutate({ meetingId, linkId });
        }}
        onCopy={() => {
          const currentMade = madeRef.current;
          if (!currentMade || copyInFlightRef.current) return;
          resetCopy();
          copyInFlightRef.current = true;
          setCopy('idle');
          const seq = copySeqRef.current;
          const isCurrentCopy = () =>
            mountedRef.current &&
            copySeqRef.current === seq &&
            madeRef.current?.linkId === currentMade.linkId;
          void copyText(currentMade.url, {
            clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
            execCopy: () => {
              if (!isCurrentCopy()) return false;
              try {
                urlRef.current?.select();
                return document.execCommand('copy');
              } catch {
                return false;
              }
            },
          }).then((ok) => {
            if (!isCurrentCopy()) return;
            copyInFlightRef.current = false;
            setCopy(ok ? 'copied' : 'failed');
            if (ok) copyTimerRef.current = setTimeout(() => setCopy('idle'), COPY_FEEDBACK_MS);
          });
        }}
        onDismiss={() => {
          create.reset();
          clearMade();
        }}
        idPrefix={idPrefix}
      />
    </>
  );
}
