// SPDX-License-Identifier: AGPL-3.0-only
// "Ký biên bản họp" (Meetings, #4703): the org setting that lets recorders send published minutes for eSign. Off by default; every member reads it (the minutes page shows the "Gửi ký" handoff only
// while it is on), an owner or admin turns it on or off. The server refuses a new minutes envelope while it is off (SIGN_MINUTES_SIGNING_OFF), so this screen only hides the handoff and says why.
// Envelopes made earlier stay readable and signed ones downloadable. No AI part: the core works with AI off, and a person still presses "Gửi ký" for every envelope.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText } from './ui.tsx';

type MinutesEsignMutationVars = {
  next: boolean;
  orgKey: string;
  seq: number;
};

function resolveMinutesEsignOrgKey(orgData: unknown): string {
  const currentOrg = (getCurrentOrg() ?? '').trim();
  if (orgData !== null && typeof orgData === 'object') {
    const record = orgData as { slug?: unknown; orgId?: unknown; id?: unknown };
    const slug = typeof record.slug === 'string' ? record.slug.trim() : '';
    const id =
      typeof record.orgId === 'string' && record.orgId.trim() !== ''
        ? record.orgId.trim()
        : typeof record.id === 'string' && record.id.trim() !== ''
          ? record.id.trim()
          : '';
    if (slug !== '') return currentOrg !== '' && currentOrg !== slug ? `${slug}\u0000${currentOrg}` : slug;
    if (id !== '') return currentOrg !== '' ? `${id}\u0000${currentOrg}` : id;
  }
  return currentOrg;
}

// Whether the org lets minutes be sent for eSign; false while it loads or when it cannot be read (the server decides in any case).
export function useMinutesEsign(): boolean {
  const query = useQuery(orpc.meetings.minutesEsign.get.queryOptions({ input: {} }));
  return !query.isError && query.data?.enabled === true;
}

export function MinutesEsignCard() {
  const t = useTranslations('meetings.minutesEsign');
  const query = useQuery(orpc.meetings.minutesEsign.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgKey = resolveMinutesEsignOrgKey(orgQuery.data);
  const canEdit =
    !orgQuery.isPending &&
    !orgQuery.isError &&
    (orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin');
  const enabled = !query.isError && query.data?.enabled === true;

  const [trackedOrgKey, setTrackedOrgKey] = useState(orgKey);
  const [pendingOrgKey, setPendingOrgKey] = useState<string | null>(null);
  const [visibleError, setVisibleError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  const activeOrgKeyRef = useRef(orgKey);
  activeOrgKeyRef.current = orgKey;
  const prevEffectOrgKeyRef = useRef(orgKey);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);

  const isCurrentRequest = (vars: MinutesEsignMutationVars): boolean =>
    mountedRef.current && activeOrgKeyRef.current === vars.orgKey && reqSeqRef.current === vars.seq;

  const flip = useMutation<unknown, unknown, MinutesEsignMutationVars>({
    mutationFn: (vars) => orpc.meetings.minutesEsign.set.call({ enabled: vars.next }),
    onSuccess: async (_data, vars) => {
      if (!isCurrentRequest(vars)) return;
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesEsign.key() });
      if (!isCurrentRequest(vars)) return;
      toast(t('saved'), 'success');
    },
    onError: (err, vars) => {
      if (!isCurrentRequest(vars)) return;
      setVisibleError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (reqSeqRef.current === vars.seq && activeOrgKeyRef.current === vars.orgKey) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setPendingOrgKey(null);
        }
      }
    },
  });

  const resetFlipRef = useRef(flip.reset);
  resetFlipRef.current = flip.reset;

  if (trackedOrgKey !== orgKey) {
    setTrackedOrgKey(orgKey);
    setPendingOrgKey(null);
    setVisibleError(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevEffectOrgKeyRef.current === orgKey) return;
    prevEffectOrgKeyRef.current = orgKey;
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    resetFlipRef.current();
    setPendingOrgKey(null);
    setVisibleError(null);
  }, [orgKey]);

  const isPending = pendingOrgKey === orgKey;

  const handleToggle = () => {
    if (
      !mountedRef.current ||
      inFlightRef.current ||
      isPending ||
      !canEdit ||
      query.isPending ||
      query.isError ||
      orgQuery.isPending ||
      orgQuery.isError
    ) {
      return;
    }
    if (activeOrgKeyRef.current !== orgKey) return;
    const reqOrgKey = orgKey;
    const next = !enabled;
    const seq = ++reqSeqRef.current;
    inFlightRef.current = true;
    setPendingOrgKey(reqOrgKey);
    setVisibleError(null);
    try {
      flip.mutate({ next, orgKey: reqOrgKey, seq });
    } catch (err) {
      if (reqSeqRef.current === seq && activeOrgKeyRef.current === reqOrgKey) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setPendingOrgKey(null);
          setVisibleError(err);
        }
      }
    }
  };

  if (query.isPending) return null;
  if (query.isError) {
    return (
      <Card data-testid="minutes-esign-card">
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('hint')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ErrorText>{errorMessage(query.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }
  if (orgQuery.isPending) return null;
  if (orgQuery.isError) {
    return (
      <Card data-testid="minutes-esign-card">
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('hint')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ErrorText>{errorMessage(orgQuery.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid="minutes-esign-card">
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={enabled ? 'default' : 'outline'} data-testid="minutes-esign-state">
            {enabled ? t('stateOn') : t('stateOff')}
          </Badge>
          {canEdit ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={isPending}
              aria-busy={isPending}
              onClick={handleToggle}
              data-testid="minutes-esign-toggle"
            >
              {enabled ? t('turnOff') : t('turnOn')}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
          )}
        </div>
        {visibleError !== null ? <ErrorText>{errorMessage(visibleError)}</ErrorText> : null}
      </CardContent>
    </Card>
  );
}
