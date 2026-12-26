// SPDX-License-Identifier: AGPL-3.0-only
// The meetings linked to a contact or a deal (L1, #2587, upgraded #9550): the title, the day, who may see it and, as the project's card shows them (L47), how many decisions are published and how many published action items are still open, plus quick actions to link an existing recorded meeting or start a new recording pre-tagged to this deal/contact.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { MeetingLinkKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { formatSafeDate, resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import { getMeetingReelCopy, resolveReelLocale } from '../lib/meeting-reel.ts';
import { installedModules } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CrossMeetingRollup } from './cross-meeting-rollup.tsx';
import { DealMeetingStalledBanner } from './deal-meeting-stalled-banner.tsx';
import { MeetingAskCustomer } from './meeting-ask-customer.tsx';
import { ErrorText } from './ui.tsx';

export { formatSafeDate, resolveLinkedMeetingsSlug };
export const meetingsInstalled = (): boolean => installedModules().includes('meetings');

type LinkedMeetingTargetKind = Exclude<MeetingLinkKind, 'calendar_event'>;

type AddLinkVariables = {
  meetingId: string;
  kind: LinkedMeetingTargetKind;
  targetId: string;
  slug: string;
  orgId: string;
  scopeKey: string;
  epoch: number;
};

type AddLinkContext = {
  startedOrg: string | null;
  slug: string;
  orgId: string;
  kind: LinkedMeetingTargetKind;
  targetId: string;
  meetingId: string;
  scopeKey: string;
  epoch: number;
};

export function LinkedMeetings({
  kind,
  targetId,
  partyId,
}: {
  kind: LinkedMeetingTargetKind;
  targetId: string;
  partyId?: string;
}) {
  const t = useTranslations('meetings');
  const tc = useTranslations('common');
  const reelCopy = getMeetingReelCopy(resolveReelLocale(useLocale()));
  const f = useFormat();
  const baseId = useId();
  const pickerId = `${baseId}-picker`;
  const selectId = `${baseId}-select`;

  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const normalizedTargetId = typeof targetId === 'string' ? targetId.trim() : '';
  const normalizedPartyId = typeof partyId === 'string' ? partyId.trim() : '';
  const hasScope = meetingsInstalled() && slug !== null && normalizedTargetId !== '';

  const [linkOpen, setLinkOpen] = useState(false);
  const [selectedMeetingId, setSelectedMeetingId] = useState('');
  const [linkError, setLinkError] = useState<unknown>(null);

  // The server answers owners, admins and members only: a viewer gets no list (and no refusal shown on every panel).
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: hasScope });
  const allowed = hasScope && org.data !== undefined && org.data.role !== 'viewer';
  const orgId = typeof org.data?.orgId === 'string' && org.data.orgId.trim() !== '' ? org.data.orgId.trim() : '';
  const scopeKey = `${slug ?? ''}\u0000${orgId}\u0000${kind}\u0000${normalizedTargetId}`;

  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setLinkOpen(false);
    setSelectedMeetingId('');
    setLinkError(null);
  }

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const activeSlugRef = useRef<string | null>(slug);
  const activeOrgIdRef = useRef(orgId);
  const lastScopeRef = useRef(scopeKey);
  const submittingRef = useRef(false);
  const submitEpochRef = useRef(0);

  const meetings = useQuery({
    ...orpc.meetings.links.byTarget.queryOptions({ input: { kind, targetId: normalizedTargetId } }),
    enabled: allowed,
  });

  const me = useQuery({ ...orpc.me.get.queryOptions(), enabled: allowed && linkOpen });
  const listMeetings = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 100 } }),
    enabled: allowed && linkOpen,
  });

  const addLink = useMutation<unknown, unknown, AddLinkVariables, AddLinkContext>({
    mutationFn: ({ meetingId, kind: reqKind, targetId: reqTargetId }) =>
      client.meetings.links.add({ meetingId, kind: reqKind, targetId: reqTargetId }),
    onMutate: (vars) => ({
      startedOrg: getCurrentOrg(),
      slug: vars.slug,
      orgId: vars.orgId,
      kind: vars.kind,
      targetId: vars.targetId,
      meetingId: vars.meetingId,
      scopeKey: vars.scopeKey,
      epoch: vars.epoch,
    }),
    onSuccess: (_data, _vars, ctx) => {
      if (!ctx) return;
      const orgChanged =
        getCurrentOrg() !== ctx.startedOrg ||
        activeSlugRef.current !== ctx.slug ||
        (ctx.orgId !== '' && activeOrgIdRef.current !== ctx.orgId);
      if (orgChanged) return;

      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.byTarget.key({ input: { kind: ctx.kind, targetId: ctx.targetId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.list.key({ input: { meetingId: ctx.meetingId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.suggest.key({ input: { meetingId: ctx.meetingId } }),
      });
      if (ctx.kind === 'project') {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.links.projectCard.key({ input: { projectId: ctx.targetId } }),
        });
      }
      if (ctx.kind === 'deal') {
        void queryClient.invalidateQueries({
          queryKey: orpc.crm.deals.timeline.key({ input: { dealId: ctx.targetId } }),
        });
      }

      if (!mountedRef.current || activeScopeRef.current !== ctx.scopeKey || submitEpochRef.current !== ctx.epoch) return;
      setSelectedMeetingId('');
      setLinkError(null);
      setLinkOpen(false);
    },
    onError: (err, _vars, ctx) => {
      if (!ctx || !mountedRef.current) return;
      const orgChanged =
        getCurrentOrg() !== ctx.startedOrg ||
        activeSlugRef.current !== ctx.slug ||
        (ctx.orgId !== '' && activeOrgIdRef.current !== ctx.orgId);
      if (orgChanged || activeScopeRef.current !== ctx.scopeKey || submitEpochRef.current !== ctx.epoch) return;
      setLinkError(err ?? new Error('Failed to link meeting'));
    },
    onSettled: (_data, _err, _vars, ctx) => {
      if (!ctx || submitEpochRef.current === ctx.epoch) {
        submittingRef.current = false;
      }
    },
  });

  const addLinkResetRef = useRef(addLink.reset);
  useEffect(() => {
    addLinkResetRef.current = addLink.reset;
  }, [addLink.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitEpochRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
    activeSlugRef.current = slug;
    activeOrgIdRef.current = orgId;
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    submitEpochRef.current += 1;
    submittingRef.current = false;
    setLinkOpen(false);
    setSelectedMeetingId('');
    setLinkError(null);
    addLinkResetRef.current();
  }, [scopeKey, slug, orgId]);

  const availableToLink = useMemo(() => {
    const linkedIds = new Set((meetings.data ?? []).map((m) => m.meetingId));
    const currentUserId = me.data?.userId;
    if (currentUserId === undefined) return [];
    return (listMeetings.data ?? []).filter(
      (m) => !linkedIds.has(m.id) && m.recorderUserId === currentUserId,
    );
  }, [meetings.data, me.data?.userId, listMeetings.data]);

  const pickerLoading = listMeetings.isLoading || me.isLoading || meetings.isLoading;
  const pickerError = listMeetings.error ?? me.error;

  useEffect(() => {
    if (!selectedMeetingId || pickerLoading) return;
    if (!availableToLink.some((m) => m.id === selectedMeetingId)) {
      setSelectedMeetingId('');
    }
  }, [selectedMeetingId, availableToLink, pickerLoading]);

  if (!allowed || slug === null) return null;

  const canRecordOrLink = kind === 'deal' || kind === 'party';
  const recordSearch =
    kind === 'deal'
      ? { dealId: normalizedTargetId, ...(normalizedPartyId !== '' ? { partyId: normalizedPartyId } : {}) }
      : { partyId: normalizedTargetId };

  const isSubmitting = addLink.isPending && addLink.variables?.scopeKey === scopeKey;

  const handleLinkSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;
    if (!selectedMeetingId) return;
    if (!availableToLink.some((m) => m.id === selectedMeetingId)) {
      setSelectedMeetingId('');
      return;
    }
    submittingRef.current = true;
    const epoch = ++submitEpochRef.current;
    setLinkError(null);
    try {
      addLink.mutate({
        meetingId: selectedMeetingId,
        kind,
        targetId: normalizedTargetId,
        slug,
        orgId,
        scopeKey,
        epoch,
      });
    } catch (err) {
      if (submitEpochRef.current === epoch) {
        submittingRef.current = false;
      }
      if (mountedRef.current && activeScopeRef.current === scopeKey) {
        setLinkError(err ?? new Error('Failed to link meeting'));
      }
    }
  };

  return (
    <div data-testid="linked-meetings" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-muted-foreground">{t('links.forTarget')}</p>
        {canRecordOrLink && (
          <div className="flex flex-wrap items-center gap-2">
            {(meetings.data?.length ?? 0) > 0 && (
              <Link
                to="/$slug/meetings/reel"
                params={{ slug }}
                search={{ targetKind: kind, targetId: normalizedTargetId }}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                data-testid="linked-meetings-open-reel"
              >
                {reelCopy.entryButton}
              </Link>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              aria-expanded={linkOpen}
              aria-controls={linkOpen ? pickerId : undefined}
              onClick={() => {
                setLinkError(null);
                setLinkOpen((prev) => !prev);
              }}
              data-testid="linked-meetings-toggle-picker"
            >
              {linkOpen ? t('links.cancelLink') : t('links.linkExisting')}
            </Button>
            <Link
              to="/$slug/meetings/record"
              params={{ slug }}
              search={recordSearch}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
              data-testid="linked-meetings-record-new"
            >
              {t('links.recordNew')}
            </Link>
          </div>
        )}
      </div>

      {linkOpen && canRecordOrLink && (
        <form
          id={pickerId}
          onSubmit={handleLinkSubmit}
          aria-busy={pickerLoading || isSubmitting ? true : undefined}
          className="space-y-2 rounded-md border border-border/70 p-3"
          data-testid="linked-meetings-picker"
        >
          {!pickerLoading && !pickerError && availableToLink.length > 0 ? (
            <Label htmlFor={selectId}>{t('links.linkSelectLabel')}</Label>
          ) : (
            <p className="text-sm font-medium leading-none">{t('links.linkSelectLabel')}</p>
          )}
          <p className="text-xs text-muted-foreground">{t('links.linkRecorderHint')}</p>
          {pickerLoading ? (
            <p
              role="status"
              aria-live="polite"
              aria-busy="true"
              className="text-xs text-muted-foreground"
              data-testid="linked-meetings-picker-loading"
            >
              {tc('loading')}
            </p>
          ) : pickerError ? (
            <ErrorText>{errorMessage(pickerError)}</ErrorText>
          ) : availableToLink.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('links.linkNoAvailable')}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              <NativeSelect
                id={selectId}
                value={selectedMeetingId}
                onChange={(e) => {
                  setSelectedMeetingId(e.target.value);
                  setLinkError(null);
                }}
                className={`min-w-48 flex-1 ${PHONE_TARGET}`}
                data-testid="linked-meetings-select"
              >
                <NativeSelectOption value="">{t('links.linkSelectPlaceholder')}</NativeSelectOption>
                {availableToLink.map((m) => {
                  const dateLabel = formatSafeDate(m.startedAt, f.date);
                  return (
                    <NativeSelectOption key={m.id} value={m.id}>
                      {dateLabel !== null ? `${m.title} (${dateLabel})` : m.title}
                    </NativeSelectOption>
                  );
                })}
              </NativeSelect>
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                disabled={!selectedMeetingId || isSubmitting}
                data-testid="linked-meetings-add-btn"
              >
                {t('links.linkAddBtn')}
              </Button>
            </div>
          )}
          {linkError !== null && <ErrorText>{errorMessage(linkError)}</ErrorText>}
        </form>
      )}

      {kind === 'deal' && (meetings.data?.length ?? 0) > 0 && (
        <DealMeetingStalledBanner
          key={`${scopeKey}-stalled`}
          slug={slug}
          dealId={normalizedTargetId}
          partyId={normalizedPartyId || undefined}
          orgId={orgId || undefined}
          orgRole={org.data?.role}
          currentUserId={me.data?.userId}
          meetings={meetings.data ?? []}
        />
      )}

      {(meetings.data?.length ?? 0) > 0 && (
        <CrossMeetingRollup
          key={`${scopeKey}-rollup`}
          slug={slug}
          orgId={orgId || undefined}
          orgRole={org.data?.role}
          orgMembers={org.data?.members}
          kind={kind}
          targetId={normalizedTargetId}
          partyId={normalizedPartyId || undefined}
          canRecordNew={canRecordOrLink}
          meetings={meetings.data ?? []}
        />
      )}

      {meetings.isLoading ? null : meetings.error ? (
        <ErrorText>{errorMessage(meetings.error)}</ErrorText>
      ) : (meetings.data?.length ?? 0) === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('links.forTargetEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {meetings.data?.map((m) => {
            const dateLabel = formatSafeDate(m.startedAt, f.date);
            return (
              <li key={m.linkId} className="flex flex-wrap items-baseline gap-x-3" data-testid="linked-meeting">
                <Link
                  to="/$slug/meetings/$id"
                  params={{ slug, id: m.meetingId }}
                  className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                >
                  {m.title}
                </Link>
                {dateLabel !== null && <span className="text-xs text-muted-foreground">{dateLabel}</span>}
                <Badge variant="outline">{m.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')}</Badge>
                {/* The counts of the project's card (L47): what was decided and what is still open, so a customer's panel says it without opening each meeting. Absent or zero draws nothing. */}
                {(m.decisions ?? 0) > 0 && <Badge variant="outline">{t('links.projectDecisions', { count: String(m.decisions) })}</Badge>}
                {(m.openItems ?? 0) > 0 && <Badge variant="outline">{t('links.projectOpen', { count: String(m.openItems) })}</Badge>}
              </li>
            );
          })}
        </ul>
      )}
      {/* The question box (#5980): only for a party or a deal that has a meeting the member reads, since there is nothing to ask about otherwise. */}
      {(kind === 'party' || kind === 'deal') && (meetings.data?.length ?? 0) > 0 && (
        <div className="mt-3">
          <MeetingAskCustomer key={scopeKey} kind={kind} targetId={normalizedTargetId} />
        </div>
      )}
    </div>
  );
}
