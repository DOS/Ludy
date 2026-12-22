// SPDX-License-Identifier: AGPL-3.0-only
// The consent page of an MCP client (/oauth/interaction/<uid>, ADR-0051 decision 2, issue #2975). The person, signed in as usual, sees who is asking (the
// name the client gave itself, marked as not verified, and the address it returns to, which is the one fact they can check), picks the org, reads in plain words
// what the connection may read, and answers. An owner or admin may answer for the company or for themself; a member or viewer only for themself, and only where an owner turned that on. The client never sees a password or a session: it gets a one-time
// code, which it trades for its own tokens. No AI takes part on this page.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  COWORKER_ROSTER,
  NAMED_COWORKER_KEYS,
  PARTNER_BASELINE_SCOPE,
  type GrantCoworkerKey,
  type PartnerDuration,
  type PartnerScope,
} from '@ludy/kernel-contract';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Stepper } from '@ludy/ui/components/stepper';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { UnifiedConnectShell } from '../components/unified-connect-shell.tsx';
import { ErrorText, Spinner } from '../components/ui.tsx';
import { apiFetch, errorMessage, isStepUpRequired } from '../lib/api.ts';
import {
  PARTNER_CONSENT_STEPS,
  PARTNER_OPTIONAL_SCOPE_IDS,
  buildPartnerConsentPayload,
  forgetInteraction,
  isPartnerConsentDetails,
  safeResume,
  type ConsentDetails,
  type PartnerConsentDetails,
} from '../lib/oauth-consent.ts';

// The write scopes a client may ask for, each a choice the person ticks (ADR-0051 decision 11, #3858): the scope id, its message keys and its test id. Listed in the order of MCP_WRITE_SCOPE_IDS.
const WRITE_OPTIONS = [
  { scope: 'ludy.social.draft', option: 'draftOption', detail: 'scope.draft', testId: 'oauth-consent-draft' },
  { scope: 'ludy.engage.write', option: 'engageOption', detail: 'scope.engage', testId: 'oauth-consent-engage' },
  { scope: 'ludy.ads.draft', option: 'adsOption', detail: 'scope.ads', testId: 'oauth-consent-ads' },
  { scope: 'ludy.notes.draft_write', option: 'notesDraftOption', detail: 'scope.notesDraft', testId: 'oauth-consent-notes-draft' },
] as const;

const PARTNER_SCOPE_KEY: Record<PartnerScope, 'read' | 'dossier' | 'docRequest' | 'propose'> = {
  'finance:partner:read': 'read',
  'finance:partner:dossier': 'dossier',
  'finance:partner:doc-request': 'docRequest',
  'finance:partner:propose': 'propose',
};

function partnerInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'AP';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
}

// 4-step OAuth 2.1 consent flow for Accounting Partner Connect (ADR-0070 Section 4, #11761):
// Step 1: Select legal entity (owner/admin only) -> Step 2: Granular scopes -> Step 3: Duration -> Step 4: Review & Confirm (with MFA step-up).
function PartnerOauthConsentFlow({ uid, data }: { uid: string; data: PartnerConsentDetails }) {
  const t = useTranslations('oauthConsent.partner');
  const [stepIndex, setStepIndex] = useState(0);
  const [chosenOrgId, setChosenOrgId] = useState<string | null>(data.orgs.length === 1 ? (data.orgs[0]?.orgId ?? null) : null);
  const [selectedOptionalScopes, setSelectedOptionalScopes] = useState<readonly PartnerScope[]>([]);
  const defaultDuration: PartnerDuration = data.durations.includes('30d') ? '30d' : (data.durations[0] ?? '30d');
  const [duration, setDuration] = useState<PartnerDuration>(defaultDuration);

  const selectedOrg = data.orgs.find((o) => o.orgId === chosenOrgId) ?? (data.orgs.length === 1 ? data.orgs[0] : undefined);
  const askedOptionalScopes = PARTNER_OPTIONAL_SCOPE_IDS.filter((scope) => data.scopes.includes(scope));
  const toggleOptionalScope = (scope: PartnerScope, checked: boolean) =>
    setSelectedOptionalScopes((current) => (checked ? [...current.filter((item) => item !== scope), scope] : current.filter((item) => item !== scope)));

  const answer = useMutation({
    mutationFn: async (decision: 'approve' | 'deny') => {
      const payload =
        decision === 'approve' && selectedOrg
          ? buildPartnerConsentPayload({
              orgId: selectedOrg.orgId,
              optionalScopes: selectedOptionalScopes,
              askedScopes: data.scopes,
              duration,
            })
          : { decision: 'deny' as const };
      const response = await apiFetch(`/oauth/interaction/${encodeURIComponent(uid)}/consent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await response.json()) as { redirectTo?: string };
      return safeResume(body.redirectTo ?? '', window.location.origin);
    },
    onSuccess: (resume) => {
      forgetInteraction();
      if (resume) window.location.assign(resume);
    },
  });

  const steps = PARTNER_CONSENT_STEPS.map((id, idx) => ({
    id,
    label: t(`steps.${id}`),
    disabled: idx > stepIndex && !selectedOrg,
  }));

  const approvedScopes: PartnerScope[] = selectedOrg
    ? buildPartnerConsentPayload({
        orgId: selectedOrg.orgId,
        optionalScopes: selectedOptionalScopes,
        askedScopes: data.scopes,
        duration,
      }).partnerScopes
    : [PARTNER_BASELINE_SCOPE];

  const needsStepUp = answer.error !== null && isStepUpRequired(answer.error);

  return (
    <UnifiedConnectShell
      title={t('title')}
      clientLabel={t('clientBadge')}
      subtitle={data.orgs.length > 0 ? t('intro', { client: data.client.name }) : undefined}
      testId="partner-oauth-consent"
    >
      {data.orgs.length === 0 ? (
        <div className="space-y-3">
          <ErrorText>{t('noOrg')}</ErrorText>
          {answer.error && !needsStepUp && <ErrorText>{errorMessage(answer.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="max-md:min-h-11"
              disabled={answer.isPending}
              data-testid="partner-oauth-empty-deny"
              onClick={() => answer.mutate('deny')}
            >
              {t('deny')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-1.5 rounded-lg border bg-muted/20 p-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-flex size-7 shrink-0 items-center justify-center rounded border bg-background text-xs font-semibold text-foreground"
              >
                {partnerInitials(data.client.name)}
              </span>
              <span className="text-sm font-medium text-foreground">{data.client.name}</span>
              <Badge variant={data.directoryPartner ? 'secondary' : 'outline'}>
                {data.directoryPartner ? t('verifiedBadge') : data.client.redirectHost}
              </Badge>
            </div>
            {data.directoryPartner ? (
              <p className="text-subtle-foreground">{data.directoryPartner.tagline}</p>
            ) : (
              <p className="break-all text-subtle-foreground">{t('selfDeclared', { host: data.client.redirectHost })}</p>
            )}
          </div>

          <Stepper
            steps={steps}
            currentStep={stepIndex}
            ariaLabel={t('stepperLabel')}
            completedLabel={t('completedLabel')}
            onStepClick={(idx) => {
              if (idx <= stepIndex || selectedOrg) setStepIndex(idx);
            }}
            data-testid="partner-oauth-stepper"
          />

          {stepIndex === 0 && (
            <fieldset className="space-y-2.5" data-testid="partner-oauth-step-org">
              <legend className="text-sm font-medium text-foreground">{t('step1Legend')}</legend>
              <p className="text-xs text-subtle-foreground">{t('step1Hint')}</p>
              {data.orgs.map((orgItem) => (
                <label
                  key={orgItem.orgId}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border p-3 text-sm text-foreground max-md:min-h-11"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <input
                      type="radio"
                      name="partner-org"
                      value={orgItem.orgId}
                      checked={selectedOrg?.orgId === orgItem.orgId}
                      onChange={() => setChosenOrgId(orgItem.orgId)}
                    />
                    <span className="truncate font-medium">{orgItem.name}</span>
                  </span>
                  <Badge variant="outline">{orgItem.role === 'owner' ? t('roleOwner') : t('roleAdmin')}</Badge>
                </label>
              ))}
            </fieldset>
          )}

          {stepIndex === 1 && (
            <fieldset className="space-y-2.5" data-testid="partner-oauth-step-scopes">
              <legend className="text-sm font-medium text-foreground">{t('step2Legend')}</legend>
              <p className="text-xs text-subtle-foreground">{t('step2Hint')}</p>
              <div className="rounded-lg border p-3 text-sm" data-testid="partner-oauth-scope-read">
                <label className="flex items-start gap-2.5 max-md:min-h-11">
                  <Checkbox className="mt-0.5" checked disabled aria-label={t('scopes.read.title')} />
                  <span className="space-y-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{t('scopes.read.title')}</span>
                      <Badge variant="secondary">{t('requiredBadge')}</Badge>
                    </span>
                    <span className="block text-xs text-subtle-foreground">{t('scopes.read.description')}</span>
                  </span>
                </label>
              </div>
              {askedOptionalScopes.map((scope) => {
                const key = PARTNER_SCOPE_KEY[scope];
                const isChecked = selectedOptionalScopes.includes(scope);
                return (
                  <div key={scope} className="rounded-lg border p-3 text-sm" data-testid={`partner-oauth-scope-${key}`}>
                    <label className="flex cursor-pointer items-start gap-2.5 max-md:min-h-11">
                      <Checkbox
                        className="mt-0.5"
                        checked={isChecked}
                        onCheckedChange={(checked) => toggleOptionalScope(scope, checked === true)}
                      />
                      <span className="space-y-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground">{t(`scopes.${key}.title`)}</span>
                          <Badge variant="outline">{t('optionalBadge')}</Badge>
                        </span>
                        <span className="block text-xs text-subtle-foreground">{t(`scopes.${key}.description`)}</span>
                      </span>
                    </label>
                  </div>
                );
              })}
            </fieldset>
          )}

          {stepIndex === 2 && (
            <fieldset className="space-y-2.5" data-testid="partner-oauth-step-duration">
              <legend className="text-sm font-medium text-foreground">{t('step3Legend')}</legend>
              <p className="text-xs text-subtle-foreground">{t('step3Hint')}</p>
              {data.durations.includes('30d') && (
                <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm max-md:min-h-11" data-testid="partner-oauth-duration-30d">
                  <input
                    type="radio"
                    name="partner-duration"
                    value="30d"
                    checked={duration === '30d'}
                    onChange={() => setDuration('30d')}
                    className="mt-1"
                  />
                  <span className="space-y-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{t('duration30dTitle')}</span>
                      <Badge variant="secondary">{t('duration30dBadge')}</Badge>
                    </span>
                    <span className="block text-xs text-subtle-foreground">{t('duration30dDesc')}</span>
                  </span>
                </label>
              )}
              {data.durations.includes('continuous') && (
                <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm max-md:min-h-11" data-testid="partner-oauth-duration-continuous">
                  <input
                    type="radio"
                    name="partner-duration"
                    value="continuous"
                    checked={duration === 'continuous'}
                    onChange={() => setDuration('continuous')}
                    className="mt-1"
                  />
                  <span className="space-y-1">
                    <span className="block font-medium text-foreground">{t('durationContinuousTitle')}</span>
                    <span className="block text-xs text-subtle-foreground">{t('durationContinuousDesc')}</span>
                  </span>
                </label>
              )}
            </fieldset>
          )}

          {stepIndex === 3 && (
            <div className="space-y-3" data-testid="partner-oauth-step-review">
              <h2 className="text-sm font-medium text-foreground">{t('step4Title')}</h2>
              <dl className="space-y-2 rounded-lg border p-3.5 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-subtle-foreground">{t('summaryPartner')}</dt>
                  <dd className="font-medium text-foreground">{data.client.name}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-subtle-foreground">{t('summaryRedirect')}</dt>
                  <dd className="break-all font-mono text-xs text-foreground">{data.client.redirectHost}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-subtle-foreground">{t('summaryOrg')}</dt>
                  <dd className="font-medium text-foreground">{selectedOrg?.name ?? ''}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="text-subtle-foreground">{t('summaryDuration')}</dt>
                  <dd className="font-medium text-foreground">
                    {duration === '30d' ? t('duration30dTitle') : t('durationContinuousTitle')}
                  </dd>
                </div>
                <div className="space-y-1.5 border-t pt-2">
                  <dt className="text-subtle-foreground">{t('summaryScopes')}</dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {approvedScopes.map((scope) => (
                      <Badge key={scope} variant="outline">
                        {t(`scopes.${PARTNER_SCOPE_KEY[scope]}.title`)}
                      </Badge>
                    ))}
                  </dd>
                </div>
              </dl>
              {needsStepUp && (
                <StepUpPrompt
                  action={t('stepUpAction')}
                  onVerified={() => answer.mutate('approve')}
                  onCancel={() => answer.reset()}
                />
              )}
            </div>
          )}

          {answer.error && !needsStepUp && <ErrorText>{errorMessage(answer.error)}</ErrorText>}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap gap-2">
              {stepIndex > 0 && (
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={answer.isPending}
                  onClick={() => setStepIndex((prev) => Math.max(0, prev - 1))}
                >
                  {t('back')}
                </Button>
              )}
              <Button
                type="button"
                size="lg"
                variant="outline"
                className="max-md:min-h-11"
                disabled={answer.isPending}
                onClick={() => answer.mutate('deny')}
              >
                {t('deny')}
              </Button>
            </div>
            {stepIndex < PARTNER_CONSENT_STEPS.length - 1 ? (
              <Button
                type="button"
                size="lg"
                className="max-md:min-h-11"
                disabled={!selectedOrg}
                data-testid="partner-oauth-next"
                onClick={() => setStepIndex((prev) => Math.min(PARTNER_CONSENT_STEPS.length - 1, prev + 1))}
              >
                {t('next')}
              </Button>
            ) : (
              <Button
                type="button"
                size="lg"
                className="max-md:min-h-11"
                loading={answer.isPending && answer.variables === 'approve'}
                disabled={!selectedOrg || answer.isPending}
                data-testid="partner-oauth-approve"
                onClick={() => answer.mutate('approve')}
              >
                {t('approve')}
              </Button>
            )}
          </div>
        </div>
      )}
    </UnifiedConnectShell>
  );
}

export function OauthConsentPage({ uid }: { uid: string }) {
  const t = useTranslations('oauthConsent');
  const details = useQuery({
    queryKey: ['oauth-interaction', uid],
    retry: false,
    queryFn: async () => (await (await apiFetch(`/oauth/interaction/${encodeURIComponent(uid)}/details`)).json()) as ConsentDetails,
  });
  const [chosen, setChosen] = useState<string | null>(null);
  const [chosenKind, setChosenKind] = useState<'company' | 'member'>('company');
  // Optional org coworker link chosen strictly by the consenting owner or admin on a company grant (#8293); off by default.
  const [coworker, setCoworker] = useState<GrantCoworkerKey | ''>('');
  const mcpDetails = details.data && !isPartnerConsentDetails(details.data) ? details.data : undefined;
  const orgs = mcpDetails?.orgs ?? [];
  const org = orgs.find((o) => o.orgId === chosen) ?? (orgs.length === 1 ? orgs[0] : undefined);
  // A member or viewer can only connect for themself; an owner or admin picks.
  const privileged = org?.role === 'owner' || org?.role === 'admin';
  const kind: 'company' | 'member' = privileged ? chosenKind : 'member';
  // A write scope (Social drafts #3227; Engage and Ads per line, #3858) is a choice, off by default: offered only when the client asked for it, and only for the company (a member grant never carries a write).
  // Each can be ticked or unticked on its own; the grant holds exactly the ticked ones.
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const askedWrites = WRITE_OPTIONS.filter((option) => mcpDetails?.scopes.includes(option.scope) === true);
  const offeredWrites = org !== undefined && kind === 'company' ? askedWrites : [];
  const writesOn = offeredWrites.filter((option) => ticked.includes(option.scope));
  const toggle = (scope: string, on: boolean) => setTicked((current) => (on ? [...current.filter((s) => s !== scope), scope] : current.filter((s) => s !== scope)));
  // The member private read scope (#7647): offered as its own unticked checkbox ONLY for a member grant when the client asked for `ludy.member.read`, never for a company grant.
  const [memberReadTicked, setMemberReadTicked] = useState(false);
  const askedMemberRead = mcpDetails?.scopes.includes('ludy.member.read') === true;
  const offeredMemberRead = org !== undefined && kind === 'member' && askedMemberRead;
  const memberReadOn = offeredMemberRead && memberReadTicked;

  const answer = useMutation({
    mutationFn: async (decision: 'approve' | 'deny') => {
      const response = await apiFetch(`/oauth/interaction/${encodeURIComponent(uid)}/consent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          decision === 'approve'
            ? {
                decision,
                orgId: org?.orgId,
                kind,
                writes: writesOn.map((option) => option.scope),
                memberRead: memberReadOn,
                ...(kind === 'company' && coworker !== '' ? { coworker } : {}),
              }
            : { decision },
        ),
      });
      const body = (await response.json()) as { redirectTo?: string };
      return safeResume(body.redirectTo ?? '', window.location.origin);
    },
    onSuccess: (resume) => {
      forgetInteraction();
      if (resume) window.location.assign(resume);
    },
  });

  if (isPartnerConsentDetails(details.data)) {
    return <PartnerOauthConsentFlow uid={uid} data={details.data} />;
  }

  return (
    <UnifiedConnectShell
      title={t('title')}
      clientLabel={t('clientBadge')}
      subtitle={mcpDetails && orgs.length > 0 ? t('intro', { client: mcpDetails.client.name }) : undefined}
      testId="oauth-consent"
    >
      {details.isPending && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t('loading')}
        </div>
      )}
      {details.error && <ErrorText>{t('lost')}</ErrorText>}
      {mcpDetails && orgs.length === 0 && <ErrorText>{t('noOrg')}</ErrorText>}
      {mcpDetails && orgs.length > 0 && (
        <>
          <p className="break-all text-xs text-subtle-foreground">{t('selfDeclared', { host: mcpDetails.client.redirectHost })}</p>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">{t('chooseOrg')}</legend>
              {orgs.map((o) => (
                <label key={o.orgId} className="flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm text-foreground max-md:min-h-11">
                  <input
                    type="radio"
                    name="org"
                    value={o.orgId}
                    checked={org?.orgId === o.orgId}
                    onChange={() => {
                      setChosen(o.orgId);
                      setCoworker('');
                    }}
                  />
                  <span className="truncate">{o.name}</span>
                </label>
              ))}
            </fieldset>
            {org && privileged && (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium text-foreground">{t('chooseKind')}</legend>
                {(['company', 'member'] as const).map((k) => (
                  <label key={k} className="flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm text-foreground max-md:min-h-11">
                    <input
                      type="radio"
                      name="kind"
                      value={k}
                      checked={kind === k}
                      onChange={() => {
                        setChosenKind(k);
                        if (k === 'member') setCoworker('');
                      }}
                    />
                    <span>{t(k === 'company' ? 'kindCompany' : 'kindMember')}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {org && privileged && kind === 'company' && (
              <div className="space-y-1.5" data-testid="oauth-consent-coworker-section">
                <label className="block space-y-1">
                  <span className="text-sm font-medium text-foreground">{t('chooseCoworker')}</span>
                  <NativeSelect
                    className="w-full max-md:min-h-11"
                    data-testid="oauth-consent-coworker"
                    value={coworker}
                    onChange={(e) => setCoworker((e.target.value || '') as GrantCoworkerKey | '')}
                  >
                    <NativeSelectOption value="">{t('coworkerNone')}</NativeSelectOption>
                    {NAMED_COWORKER_KEYS.map((key) => (
                      <NativeSelectOption key={key} value={key}>
                        {t('coworkerOption', { name: org.coworkers?.[key] ?? COWORKER_ROSTER[key], role: t(`coworkerRoles.${key}`) })}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </label>
                <p className="text-xs text-subtle-foreground">{t('coworkerHint')}</p>
              </div>
            )}
            {offeredMemberRead && (
              <fieldset className="space-y-2" data-testid="oauth-consent-member-read-section">
                <legend className="text-sm font-medium text-foreground">{t('choosePrivate')}</legend>
                <div className="flex items-start justify-between gap-2 rounded-lg border p-3 text-sm text-foreground" data-testid="oauth-consent-member-read">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 max-md:min-h-11">
                    <Checkbox className="mt-0.5" checked={memberReadTicked} onCheckedChange={(checked) => setMemberReadTicked(checked === true)} />
                    <span className="space-y-1">
                      <span className="block font-medium leading-snug">{t('memberReadOption')}</span>
                      <span className="block text-xs text-muted-foreground">{t('memberReadHint')}</span>
                    </span>
                  </label>
                  <InfoPopover label={`${t('scopeDetailsLabel')}: ${t('memberReadOption')}`} side="top" align="end">
                    <p className="text-xs">{t('scope.memberReadDetails')}</p>
                  </InfoPopover>
                </div>
              </fieldset>
            )}
            {askedMemberRead && org && kind === 'company' && (
              <p className="text-sm text-muted-foreground" data-testid="oauth-consent-member-read-member-only">
                {t('memberReadMemberOnly')}
              </p>
            )}
            {offeredWrites.length > 0 && (
              <fieldset className="space-y-2" data-testid="oauth-consent-writes">
                <legend className="text-sm font-medium text-foreground">{t('chooseWrites')}</legend>
                {offeredWrites.map((option) => (
                  <div key={option.scope} className="flex items-start justify-between gap-2 rounded-lg border p-3 text-sm text-foreground" data-testid={option.testId}>
                    <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 max-md:min-h-11">
                      <Checkbox className="mt-0.5" checked={ticked.includes(option.scope)} onCheckedChange={(checked) => toggle(option.scope, checked === true)} />
                      <span className="font-medium leading-snug">{t(option.option)}</span>
                    </label>
                    <InfoPopover label={`${t('scopeDetailsLabel')}: ${t(option.option)}`} side="top" align="end">
                      <p className="text-xs">{t(option.detail)}</p>
                    </InfoPopover>
                  </div>
                ))}
              </fieldset>
            )}
            {askedWrites.length > 0 && org && kind === 'member' && (
              <p className="text-sm text-muted-foreground" data-testid="oauth-consent-draft-company-only">
                {t(privileged ? 'writeCompanyOnly' : 'writeOwnerOnly')}
              </p>
            )}
            {org && (
              <div className="space-y-2">
                <p className="text-sm font-medium text-foreground">{t(writesOn.length > 0 ? 'allowWrite' : 'allow', { client: mcpDetails.client.name, org: org.name })}</p>
                <div className="flex flex-wrap items-center gap-1.5" data-testid="oauth-consent-badges">
                  <Badge variant="outline">{t(kind === 'member' ? 'badgeMember' : 'badgeCompany')}</Badge>
                  {memberReadOn && (
                    <Badge variant="warning" data-testid="oauth-consent-private-badge">
                      {t('badgePrivate')}
                    </Badge>
                  )}
                </div>
              </div>
            )}
            {org && kind === 'member' && (
              <p className="text-sm text-foreground" data-testid="oauth-consent-member-only">
                {t('memberOnly', { org: org.name })}
              </p>
            )}
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
              <li>{t(writesOn.length > 0 ? 'scopeBullets.readWriteOn' : 'scopeBullets.read')}</li>
              {memberReadOn && <li data-testid="oauth-consent-member-read-bullet">{t('scopeBullets.memberRead')}</li>}
              {writesOn.map((option) => (
                <li key={option.scope}>{t(option.option)}</li>
              ))}
              {kind === 'company' && <li data-testid="oauth-consent-meetings">{t('scopeBullets.meetings')}</li>}
              <li data-testid="oauth-consent-engage-reads">{kind === 'company' ? t('scopeBullets.engageReads') : t('scopeBullets.engageReadsMember', { org: org?.name ?? '' })}</li>
              <li>{t(writesOn.length > 0 ? 'limitsWrite' : 'limits')}</li>
              <li>{t('revokeHint', { days: mcpDetails.expiresInDays })}</li>
            </ul>
            <DisclosureCard title={t('scopeDetailsTitle')} data-testid="oauth-consent-full-disclosure">
              <ul className="list-disc space-y-2 pl-5 text-xs text-muted-foreground">
                <li>{t(writesOn.length > 0 ? 'scope.readWriteOn' : 'scope.read')}</li>
                {memberReadOn && <li>{t('scope.memberReadDetails')}</li>}
                {writesOn.map((option) => (
                  <li key={option.scope}>{t(option.detail)}</li>
                ))}
                {kind === 'company' && <li>{t('scope.meetings')}</li>}
                <li>{kind === 'company' ? t('scope.engageReads') : t('scope.engageReadsMember', { org: org?.name ?? '' })}</li>
                <li>{t(memberReadOn ? 'actsAsMemberReadDetails' : 'actsAs')}</li>
              </ul>
            </DisclosureCard>
            {answer.error && <ErrorText>{errorMessage(answer.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="lg" className="flex-1 max-md:min-h-11" loading={answer.isPending && answer.variables === 'approve'} disabled={!org || answer.isPending} onClick={() => answer.mutate('approve')}>
                {t('approve')}
              </Button>
              <Button size="lg" variant="outline" className="max-md:min-h-11" disabled={answer.isPending} onClick={() => answer.mutate('deny')}>
                {t('deny')}
              </Button>
            </div>
          </>
        )}
    </UnifiedConnectShell>
  );
}
