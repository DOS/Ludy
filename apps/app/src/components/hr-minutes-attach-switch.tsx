// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C, O1): per-org settings card for attaching published interview or 1:1
// meeting minutes to an HR record. Off by default and locked until HR_MINUTES_APPROVED_NOTICE_VERSIONS
// records PDPL lawyer sign-off (#5916).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText, retryFocus, retryLoad } from './ui.tsx';

interface FlipMutationVars {
  next: boolean;
  startedOrg: string | null;
  startedOrgId: string;
  startedCacheEpoch: number;
  startedOrgKey: string;
  startedOrgEpoch: number;
  attempt: number;
}

export function HrMinutesAttachSwitchCard() {
  const t = useTranslations('meetings.hrMinutesAttachSwitch');
  const tCommon = useTranslations('common');
  const query = useQuery(orpc.org.hrMinutesAttach.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const currentOrg = getCurrentOrg();
  const orgId = typeof orgQuery.data?.orgId === 'string' ? orgQuery.data.orgId : '';
  const role = orgQuery.data?.role ?? '';
  const orgKey = `${currentOrg ?? ''}\u0000${orgId}\u0000${role}`;
  const canEdit = role === 'owner' || role === 'admin';
  const enabled = query.data?.enabled === true;
  const legalSignOffReady = query.data?.legalSignOffReady === true;

  const [flipError, setFlipError] = useState<unknown>(null);
  const [scopeState, setScopeState] = useState({ orgKey, epoch: 0 });
  let activeOrgEpoch = scopeState.epoch;
  if (scopeState.orgKey !== orgKey) {
    activeOrgEpoch = scopeState.epoch + 1;
    setScopeState({ orgKey, epoch: activeOrgEpoch });
    setFlipError(null);
  }

  const mountedRef = useRef(true);
  const flippingRef = useRef(false);
  const flipAttemptRef = useRef(0);
  const activeOrgIdRef = useRef(orgId);
  const activeOrgKeyRef = useRef(orgKey);
  const activeOrgEpochRef = useRef(activeOrgEpoch);
  const lastOrgKeyRef = useRef(orgKey);
  const retryButtonRef = useRef<HTMLButtonElement>(null);

  const isSameOrgCache = (vars: FlipMutationVars): boolean =>
    getCurrentOrg() === vars.startedOrg &&
    getCacheEpoch(queryClient) === vars.startedCacheEpoch &&
    (vars.startedOrgId === '' || activeOrgIdRef.current === vars.startedOrgId);

  const isCurrentFlip = (vars: FlipMutationVars): boolean =>
    mountedRef.current &&
    isSameOrgCache(vars) &&
    activeOrgKeyRef.current === vars.startedOrgKey &&
    activeOrgEpochRef.current === vars.startedOrgEpoch &&
    flipAttemptRef.current === vars.attempt;

  const flip = useMutation<unknown, unknown, FlipMutationVars>({
    mutationFn: ({ next }) => orpc.org.hrMinutesAttach.set.call({ enabled: next }),
    onSuccess: async (_res, vars) => {
      if (!isSameOrgCache(vars)) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.org.hrMinutesAttach.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.meetings.minutesHr.key() }),
      ]);
      if (!isCurrentFlip(vars)) return;
      setFlipError(null);
      toast(t('saved'), 'success');
    },
    onError: (err, vars) => {
      if (!isCurrentFlip(vars)) return;
      setFlipError(err ?? new Error('Failed to update setting'));
    },
    onSettled: (_data, _err, vars) => {
      if (flipAttemptRef.current === vars.attempt) {
        flippingRef.current = false;
      }
    },
  });

  const flipResetRef = useRef(flip.reset);
  useEffect(() => {
    flipResetRef.current = flip.reset;
  }, [flip.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flipAttemptRef.current += 1;
      flippingRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeOrgIdRef.current = orgId;
    activeOrgKeyRef.current = orgKey;
    activeOrgEpochRef.current = activeOrgEpoch;
    if (lastOrgKeyRef.current === orgKey) return;
    lastOrgKeyRef.current = orgKey;
    flipAttemptRef.current += 1;
    flippingRef.current = false;
    setFlipError(null);
    flipResetRef.current();
  }, [orgId, orgKey, activeOrgEpoch]);

  const loadError = query.error ?? orgQuery.error;
  const isRetrying = query.isFetching || orgQuery.isFetching;

  useEffect(() => {
    if (retryFocus.pending && !isRetrying && loadError) {
      retryFocus.pending = false;
      retryButtonRef.current?.focus();
    }
  }, [isRetrying, loadError]);

  if (loadError) {
    const handleRetry = () =>
      void retryLoad(async () => {
        const tasks: Array<Promise<unknown>> = [];
        if (query.error || (query.data === undefined && !query.isFetching)) tasks.push(query.refetch());
        if (orgQuery.error || (orgQuery.data === undefined && !orgQuery.isFetching)) tasks.push(orgQuery.refetch());
        await Promise.all(tasks);
      });

    return (
      <Card data-testid="hr-minutes-attach-switch-card">
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            {t('title')}
          </CardTitle>
          <CardDescription>{t('hint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-2">
            <ErrorText>{errorMessage(loadError)}</ErrorText>
            <Button
              ref={retryButtonRef}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={isRetrying}
              disabled={isRetrying}
              onClick={handleRetry}
              data-testid="hr-minutes-attach-switch-retry"
            >
              {tCommon('retry')}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (query.isPending || orgQuery.isPending || query.data === undefined || orgQuery.data === undefined) {
    return null;
  }

  const isFlipping =
    flip.isPending &&
    flip.variables?.startedOrgKey === orgKey &&
    flip.variables?.startedOrgEpoch === activeOrgEpoch;

  const handleToggle = () => {
    if (!canEdit || (!enabled && !legalSignOffReady)) return;
    if (flippingRef.current || isFlipping) return;
    flippingRef.current = true;
    const attempt = ++flipAttemptRef.current;
    setFlipError(null);
    const vars: FlipMutationVars = {
      next: !enabled,
      startedOrg: getCurrentOrg(),
      startedOrgId: orgId,
      startedCacheEpoch: getCacheEpoch(queryClient),
      startedOrgKey: orgKey,
      startedOrgEpoch: activeOrgEpoch,
      attempt,
    };
    try {
      flip.mutate(vars);
    } catch (err) {
      if (flipAttemptRef.current === attempt) {
        flippingRef.current = false;
      }
      if (
        mountedRef.current &&
        activeOrgKeyRef.current === orgKey &&
        activeOrgEpochRef.current === activeOrgEpoch
      ) {
        setFlipError(err ?? new Error('Failed to update setting'));
      }
    }
  };

  return (
    <Card data-testid="hr-minutes-attach-switch-card">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          {t('title')}
        </CardTitle>
        <CardDescription>{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={enabled ? 'default' : 'outline'} data-testid="hr-minutes-attach-switch-state">
            {enabled ? t('stateOn') : t('stateOff')}
          </Badge>
          {canEdit ? (
            enabled || legalSignOffReady ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                loading={isFlipping}
                disabled={isFlipping}
                onClick={handleToggle}
                data-testid="hr-minutes-attach-switch-toggle"
              >
                {enabled ? t('turnOff') : t('turnOn')}
              </Button>
            ) : null
          ) : (
            <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
          )}
        </div>
        {!legalSignOffReady && !enabled && (
          <p className="text-xs text-muted-foreground" data-testid="hr-minutes-attach-legal-pending">
            {t('legalPending')}
          </p>
        )}
        {flipError ? <ErrorText>{errorMessage(flipError)}</ErrorText> : null}
      </CardContent>
    </Card>
  );
}
