// SPDX-License-Identifier: AGPL-3.0-only
// Turning a coworker on from the AI team screen (#7319, owner decision 2026-12-08, Refs #5673, #7278, #7292): one row per chat coworker for owners and admins, with its status and the two ids
// (external agent id, grant id) that `kernel.coworker.entitlement.set` (R1) takes. The ids are opaque: a grant id is never shown in full after saving, only masked, and an empty field keeps the saved one.
// The chat drawer says "ask an administrator to turn it on in the AI team": this is where. No model is called here; a person turns a coworker on.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { Input } from '@ludy/ui/components/input';
import { ErrorText, LoadError } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { CHAT_COWORKER_KEYS, isValidExternalId, listCoworkers, maskGrantId, setCoworkerEntitlement } from '../lib/coworker-chat.ts';
import type { ChatCoworkerKey, CoworkerEntitlementView, CoworkerListResponse } from '../lib/coworker-chat.ts';

export type EntitlementState = 'off' | 'preparing' | 'active' | 'suspended';

/** Where a coworker stands: on (both ids and active), paused, preparing (active without both ids yet, or legacy manual row with agent id and no grant id), or off. */
export function entitlementState(entitlement: CoworkerEntitlementView | undefined, provisioningEnabled = false): EntitlementState {
  if (!entitlement) return 'off';
  if (entitlement.status === 'active' && entitlement.externalAgentId && entitlement.externalGrantId) return 'active';
  if (entitlement.status === 'suspended') return 'suspended';
  if (entitlement.status === 'active' && (!entitlement.externalAgentId || !entitlement.externalGrantId)) return 'preparing';
  if (!provisioningEnabled && entitlement.externalAgentId && !entitlement.externalGrantId) return 'preparing';
  return 'off';
}

function readConfigProvisioning(): boolean {
  try {
    return getConfig().externalAgentProvisioning === true;
  } catch {
    return false;
  }
}

export function CoworkerEntitlements() {
  const t = useTranslations('agents.entitlements');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const me = useQuery(orpc.me.get.queryOptions());
  const orgId = me.data?.orgs.find((o) => o.slug === slug)?.orgId ?? '';
  // The same list and key the chat drawer reads, so a save here reaches it.
  const list = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: slug, signal }),
    enabled: orgId !== '',
    retry: false,
    refetchInterval: (query) => {
      const current = query.state.data;
      if (!current) return false;
      const isProvisioning = current.provisioningEnabled ?? readConfigProvisioning();
      return current.coworkers.some((c) => entitlementState(c, isProvisioning) === 'preparing') ? 10_000 : false;
    },
  });
  if (orgId === '') return null;
  const data = list.data;
  const provisioningEnabled = data?.provisioningEnabled ?? readConfigProvisioning();
  return (
    <section id="coworker-entitlements" className="mb-8" aria-label={t('title')} data-testid="coworker-entitlements">
      <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
      <p className="mt-1 mb-3 text-xs text-muted-foreground">{provisioningEnabled ? t('hintSelfServe') : t('hint')}</p>
      {data?.enabled === false && <p className="mb-3 text-xs text-muted-foreground">{t('gatewayOff')}</p>}
      {list.error && !data && <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />}
      {data && (
        <ul className="grid gap-3 md:grid-cols-2">
          {CHAT_COWORKER_KEYS.map((key) => {
            const entitlement = data.coworkers.find((c) => c.coworkerKey === key);
            return (
              <li key={key}>
                <EntitlementRow
                  coworkerKey={key}
                  entitlement={entitlement}
                  orgId={orgId}
                  slug={slug}
                  provisioningEnabled={provisioningEnabled}
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function EntitlementRow({
  coworkerKey,
  entitlement,
  orgId,
  slug,
  provisioningEnabled,
}: {
  coworkerKey: ChatCoworkerKey;
  entitlement: CoworkerEntitlementView | undefined;
  orgId: string;
  slug: string;
  provisioningEnabled: boolean;
}) {
  const t = useTranslations('agents.entitlements');
  const agentFieldId = useId();
  const grantFieldId = useId();
  // Untouched (null) shows what is saved, so an id a provisioning step wrote later appears without a reload.
  const [agentDraft, setAgentDraft] = useState<string | null>(null);
  const agentId = agentDraft ?? entitlement?.externalAgentId ?? '';
  const [grantId, setGrantId] = useState('');
  const [problem, setProblem] = useState(false);
  const agentInput = useRef<HTMLInputElement>(null);
  const grantInput = useRef<HTMLInputElement>(null);
  const state = entitlementState(entitlement, provisioningEnabled);
  const masked = maskGrantId(entitlement?.externalGrantId ?? null);
  const problemId = `${grantFieldId}-problem`;
  const save = useMutation({
    mutationFn: setCoworkerEntitlement,
    onSuccess: ({ entitlement: saved }, variables) => {
      // The answer is the new state; the read after it only confirms, so the row never shows the old one in between.
      queryClient.setQueryData<CoworkerListResponse>(['coworker-chat', 'coworkers', orgId], (old) =>
        old ? { ...old, coworkers: [...old.coworkers.filter((c) => c.coworkerKey !== saved.coworkerKey), saved] } : old,
      );
      // Turning off keeps what the person was typing.
      if (variables.status === 'active') {
        setAgentDraft(null);
        setGrantId('');
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'coworkers', orgId] }),
  });
  const savingOn = save.isPending && save.variables?.status === 'active';
  const savingOff = save.isPending && save.variables?.status === 'disabled';
  const enableSelfServe = () => {
    setProblem(false);
    save.mutate({ orgId, orgSlug: slug, coworkerKey, status: 'active' });
  };
  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    // An empty grant field keeps the saved id; the server needs both ids to turn a coworker on manually.
    const nextGrant = grantId.trim() !== '' ? grantId.trim() : (entitlement?.externalGrantId ?? '');
    if (!isValidExternalId(agentId)) {
      setProblem(true);
      agentInput.current?.focus();
      return;
    }
    if (!isValidExternalId(nextGrant)) {
      setProblem(true);
      grantInput.current?.focus();
      return;
    }
    setProblem(false);
    save.mutate({ orgId, orgSlug: slug, coworkerKey, status: 'active', externalAgentId: agentId.trim(), externalGrantId: nextGrant });
  };
  const turnOff = () => {
    setProblem(false);
    if (provisioningEnabled) {
      save.mutate({ orgId, orgSlug: slug, coworkerKey, status: 'disabled' });
      return;
    }
    save.mutate({ orgId, orgSlug: slug, coworkerKey, status: 'disabled', externalAgentId: entitlement?.externalAgentId ?? null, externalGrantId: entitlement?.externalGrantId ?? null });
  };
  const manualForm = (
    <form className="space-y-2" onSubmit={submitManual} noValidate aria-label={t('formOf', { name: COWORKER_ROSTER[coworkerKey] })}>
      <div className="space-y-1">
        <label htmlFor={agentFieldId} className="text-xs font-medium text-foreground">
          {t('agentId')}
        </label>
        <Input
          id={agentFieldId}
          ref={agentInput}
          value={agentId}
          onChange={(e) => {
            setAgentDraft(e.target.value);
            setProblem(false);
          }}
          autoComplete="off"
          maxLength={128}
          aria-invalid={problem && !isValidExternalId(agentId) ? true : undefined}
          aria-describedby={problem ? problemId : undefined}
          data-testid="coworker-entitlement-agent"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={grantFieldId} className="text-xs font-medium text-foreground">
          {t('grantId')}
        </label>
        <Input
          id={grantFieldId}
          ref={grantInput}
          type="password"
          value={grantId}
          onChange={(e) => {
            setGrantId(e.target.value);
            setProblem(false);
          }}
          autoComplete="new-password"
          maxLength={128}
          aria-describedby={problem ? `${grantFieldId}-saved ${problemId}` : `${grantFieldId}-saved`}
          aria-invalid={problem && !isValidExternalId(grantId.trim() !== '' ? grantId : (entitlement?.externalGrantId ?? '')) ? true : undefined}
          data-testid="coworker-entitlement-grant"
        />
        <p className="text-xs text-subtle-foreground" id={`${grantFieldId}-saved`}>
          {masked ? t('grantSaved', { masked }) : t('grantNone')}
        </p>
      </div>
      {problem && (
        <p className="text-xs text-destructive" role="alert" id={problemId} data-testid="coworker-entitlement-problem">
          {t('idsRequired')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" loading={savingOn} disabled={savingOff} data-testid="coworker-entitlement-save">
          {t('save')}
        </Button>
        {!provisioningEnabled && state === 'active' && (
          <Button type="button" size="sm" variant="outline" loading={savingOff} disabled={savingOn} onClick={turnOff} data-testid="coworker-entitlement-off">
            {t('turnOff')}
          </Button>
        )}
      </div>
      {!provisioningEnabled && (
        <>
          <p className="text-xs text-muted-foreground" role="status">
            {save.isSuccess && !save.isPending ? t('saved') : ''}
          </p>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        </>
      )}
    </form>
  );
  return (
    <Card className="h-full gap-2 p-3" data-testid="coworker-entitlement-row">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{COWORKER_ROSTER[coworkerKey]}</span>
        <Badge variant={state === 'active' ? 'success' : state === 'preparing' ? 'warning' : 'secondary'} data-testid="coworker-entitlement-state">
          {t(`status.${state}`)}
        </Badge>
      </div>
      {state === 'preparing' && (
        <p className="text-xs text-muted-foreground">{provisioningEnabled ? t('preparingSelfServeHint') : t('preparingHint')}</p>
      )}
      {provisioningEnabled ? (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {state === 'active' || state === 'preparing' ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 sm:min-h-8"
                loading={savingOff}
                disabled={savingOn}
                onClick={turnOff}
                data-testid="coworker-entitlement-off"
              >
                {t('turnOff')}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                className="min-h-11 sm:min-h-8"
                loading={savingOn}
                disabled={savingOff}
                onClick={enableSelfServe}
                data-testid="coworker-entitlement-enable"
              >
                {t('enable')}
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground" role="status">
            {save.isSuccess && !save.isPending ? t('saved') : ''}
          </p>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <Collapsible className="rounded-md border border-border/60 px-2.5 py-1.5" data-testid="coworker-entitlement-manual">
            <CollapsibleTrigger className="flex min-h-11 w-full cursor-pointer select-none items-center justify-between py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 sm:min-h-0">
              {t('manualAdvanced')}
            </CollapsibleTrigger>
            <CollapsibleContent keepMounted>
              <div className="pt-2">{manualForm}</div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : (
        manualForm
      )}
    </Card>
  );
}
