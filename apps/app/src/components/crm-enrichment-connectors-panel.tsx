// SPDX-License-Identifier: AGPL-3.0-only
// BYO external enrichment connectors & external/MCP proposal review queue UI (#9548):
// - Lets owners/admins add, edit, rotate, test, and delete BYO HTTPS enrichment connectors
//   (generic HTTPS JSON, Hunter, Apollo, Vietnam business registry OpenAPI) with masked key suffixes only.
// - Lets editors run on-demand BYO lookups against any CRM contact/company and inspect pending
//   external or MCP-staged field suggestions before explicitly applying (with verified overwrite confirm)
//   or dismissing them. Works 100% with AI off; zero hardcoded colors or raw form primitives.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  CrmEnrichmentConnectorListOutput,
  CrmEnrichmentExternalProposalListOutput,
  EnrichmentConnectorAuthMode,
  EnrichmentConnectorPreset,
  EnrichmentConnectorSummary,
  EnrichmentExternalProposalStatus,
  EnrichmentExternalProposalView,
  PartyChoice,
} from '@ludy/kernel-contract';
import {
  ENRICHMENT_CONNECTOR_AUTH_MODES,
  ENRICHMENT_CONNECTOR_PRESETS,
  ENRICHMENT_CONNECTOR_PRESET_TEMPLATES,
  ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Switch } from '@ludy/ui/components/switch';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { refreshParties } from './party-edit.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function makeProposalIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ext-prop-${crypto.randomUUID()}`;
  }
  return `ext-prop-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function testStatusBadgeVariant(
  status: EnrichmentConnectorSummary['lastTestStatus'],
): 'secondary' | 'outline' | 'destructive' {
  if (status === 'ok') return 'secondary';
  if (status === 'untested') return 'outline';
  return 'destructive';
}

function ConnectorFormDialog({
  open,
  onOpenChange,
  editing,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: EnrichmentConnectorSummary | null;
  onSaved: () => void;
}) {
  const t = useTranslations('contacts.enrichment.connectors');
  const common = useTranslations('common');
  const formId = useId();
  const [preset, setPreset] = useState<EnrichmentConnectorPreset>(editing?.preset ?? 'generic_https_json');
  const [name, setName] = useState(editing?.name ?? '');
  const [endpointUrl, setEndpointUrl] = useState(editing?.endpointUrl ?? '');
  const [authMode, setAuthMode] = useState<EnrichmentConnectorAuthMode>(editing?.authMode ?? 'bearer');
  const [authHeaderName, setAuthHeaderName] = useState(editing?.authHeaderName ?? 'X-API-KEY');
  const [apiKey, setApiKey] = useState('');
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [formError, setFormError] = useState<string | null>(null);

  const handlePresetChange = (nextPreset: EnrichmentConnectorPreset) => {
    setPreset(nextPreset);
    if (!editing) {
      const tpl = ENRICHMENT_CONNECTOR_PRESET_TEMPLATES[nextPreset];
      if (tpl.defaultEndpointUrl) setEndpointUrl(tpl.defaultEndpointUrl);
      else if (nextPreset !== 'generic_https_json') setEndpointUrl('');
      setAuthMode(tpl.defaultAuthMode);
      setAuthHeaderName(tpl.defaultAuthHeaderName ?? 'X-API-KEY');
      if (!name.trim()) setName(t(`presets.${nextPreset}`));
    }
  };

  const upsertMutation = useMutation({
    mutationFn: () => {
      const trimmedKey = apiKey.trim();
      return orpc.crm.enrichment.connectors.upsert.call({
        ...(editing ? { id: editing.id } : {}),
        preset,
        name: name.trim(),
        endpointUrl: endpointUrl.trim(),
        authMode,
        authHeaderName: authMode === 'header' ? authHeaderName.trim() : null,
        ...(authMode !== 'none' && trimmedKey ? { apiKey: trimmedKey } : {}),
        enabled,
      });
    },
    onMutate: () => {
      setFormError(null);
    },
    onSuccess: () => {
      setApiKey('');
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.connectors.list.key() });
      onSaved();
      onOpenChange(false);
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const urlChangedOnEdit = Boolean(editing?.hasSecret && endpointUrl.trim() !== editing.endpointUrl);
  const authChangedOnEdit = Boolean(
    editing?.hasSecret &&
      authMode !== 'none' &&
      (authMode !== editing.authMode ||
        (authMode === 'header' && authHeaderName.trim() !== (editing.authHeaderName ?? ''))),
  );
  const secretRequiredForSave = authMode !== 'none' && (!editing?.hasSecret || urlChangedOnEdit || authChangedOnEdit);

  const canSubmit =
    !upsertMutation.isPending &&
    name.trim().length > 0 &&
    endpointUrl.trim().length >= 8 &&
    (authMode !== 'header' || authHeaderName.trim().length > 0) &&
    (!secretRequiredForSave || apiKey.trim().length > 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setApiKey('');
        onOpenChange(next);
      }}
    >
      <DialogContent closeLabel={common('close')} data-testid="enrichment-connector-dialog">
        <DialogHeader>
          <DialogTitle>{editing ? t('form.editTitle') : t('form.createTitle')}</DialogTitle>
          <DialogDescription>{t('form.subtitle')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) upsertMutation.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-preset`}>{t('form.presetLabel')}</Label>
            <NativeSelect
              id={`${formId}-preset`}
              className="w-full"
              value={preset}
              onChange={(e) => handlePresetChange(e.target.value as EnrichmentConnectorPreset)}
              data-testid="enrichment-connector-preset"
            >
              {ENRICHMENT_CONNECTOR_PRESETS.map((p) => (
                <NativeSelectOption key={p} value={p}>
                  {t(`presets.${p}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-name`}>{t('form.nameLabel')}</Label>
            <Input
              id={`${formId}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('form.namePlaceholder')}
              maxLength={80}
              required
              data-testid="enrichment-connector-name"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-url`}>{t('form.endpointLabel')}</Label>
            <Input
              id={`${formId}-url`}
              type="url"
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder={t('form.endpointPlaceholder')}
              maxLength={512}
              required
              data-testid="enrichment-connector-url"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-auth`}>{t('form.authModeLabel')}</Label>
            <NativeSelect
              id={`${formId}-auth`}
              className="w-full"
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as EnrichmentConnectorAuthMode)}
              data-testid="enrichment-connector-auth-mode"
            >
              {ENRICHMENT_CONNECTOR_AUTH_MODES.map((mode) => (
                <NativeSelectOption key={mode} value={mode}>
                  {t(`authModes.${mode}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {authMode === 'header' && (
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-header`}>{t('form.authHeaderLabel')}</Label>
              <Input
                id={`${formId}-header`}
                value={authHeaderName}
                onChange={(e) => setAuthHeaderName(e.target.value)}
                placeholder={t('form.authHeaderPlaceholder')}
                maxLength={64}
                required
                data-testid="enrichment-connector-auth-header"
              />
            </div>
          )}

          {authMode !== 'none' && (
            <div className="space-y-1.5">
              <Label htmlFor={`${formId}-key`}>{t('form.apiKeyLabel')}</Label>
              <Input
                id={`${formId}-key`}
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  editing?.hasSecret
                    ? t('form.apiKeyRotatePlaceholder', { suffix: editing.maskedKeySuffix ?? '••••' })
                    : t('form.apiKeyPlaceholder')
                }
                maxLength={1024}
                required={secretRequiredForSave}
                data-testid="enrichment-connector-api-key"
              />
            </div>
          )}

          <div className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
            <Label htmlFor={`${formId}-enabled`} className="cursor-pointer text-sm font-normal">
              {t('form.enabledLabel')}
            </Label>
            <Switch
              id={`${formId}-enabled`}
              checked={enabled}
              onCheckedChange={setEnabled}
              data-testid="enrichment-connector-enabled"
            />
          </div>

          {formError && <ErrorText>{formError}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => onOpenChange(false)}
            >
              {common('cancel')}
            </Button>
            <Button
              type="submit"
              className={PHONE_TARGET}
              loading={upsertMutation.isPending}
              disabled={!canSubmit}
              data-testid="enrichment-connector-save"
            >
              {upsertMutation.isPending ? t('form.saving') : t('form.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConnectorLookupDialog({
  connector,
  onOpenChange,
  onLookupCompleted,
}: {
  connector: EnrichmentConnectorSummary | null;
  onOpenChange: (open: boolean) => void;
  onLookupCompleted: (message: string) => void;
}) {
  const t = useTranslations('contacts.enrichment.connectors');
  const scopeT = useTranslations('contacts.enrichment.scope');
  const common = useTranslations('common');
  const inputId = useId();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedPartyId, setSelectedPartyId] = useState<string | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);

  const partiesQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({
      input: { q: searchQuery.trim(), limit: 12 },
    }),
    enabled: connector !== null,
    retry: false,
  });

  const choices: readonly PartyChoice[] = Array.isArray(partiesQuery.data) ? partiesQuery.data : [];
  const selectedInChoices =
    selectedPartyId !== null && choices.some((choice) => choice.id === selectedPartyId);

  const lookupMutation = useMutation({
    mutationFn: async () => {
      if (!connector || !selectedInChoices || !selectedPartyId) return null;
      return orpc.crm.enrichment.connectors.lookup.call({
        connectorId: connector.id,
        partyId: selectedPartyId,
        stageProposals: true,
      });
    },
    onMutate: () => {
      setLookupError(null);
    },
    onSuccess: (res) => {
      if (!res || !connector) return;
      if (res.status !== 'ok') {
        setLookupError(t(`testStatus.${res.status}`));
        return;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.externalProposals.list.key() });
      const msg =
        res.stagedCount === 0 && res.deduplicatedCount === 0
          ? t('lookupEmptyNotice', { name: connector.name })
          : t('lookupNotice', {
              name: connector.name,
              staged: String(res.stagedCount),
              deduplicated: String(res.deduplicatedCount),
            });
      onLookupCompleted(msg);
      onOpenChange(false);
    },
    onError: (err) => {
      setLookupError(errorMessage(err));
    },
  });

  return (
    <Dialog open={connector !== null} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} data-testid="enrichment-connector-lookup-dialog">
        <DialogHeader>
          <DialogTitle>{t('lookup.title', { name: connector?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('lookup.subtitle')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>{t('lookup.searchLabel')}</Label>
            <Input
              id={inputId}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSelectedPartyId(null);
              }}
              placeholder={t('lookup.searchPlaceholder')}
              data-testid="enrichment-lookup-party-search"
            />
          </div>

          <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border p-1.5">
            {partiesQuery.isLoading ? (
              <ListSkeleton rows={3} />
            ) : choices.length === 0 ? (
              <p className="p-2 text-xs text-muted-foreground">{t('lookup.noParties')}</p>
            ) : (
              choices.map((choice) => {
                const selected = selectedPartyId === choice.id;
                return (
                  <Button
                    key={choice.id}
                    type="button"
                    variant={selected ? 'secondary' : 'ghost'}
                    size="sm"
                    className={`${PHONE_TARGET} w-full justify-between text-left`}
                    onClick={() => setSelectedPartyId(choice.id)}
                    data-testid={`enrichment-lookup-choice-${choice.id}`}
                  >
                    <span className="truncate font-medium">{choice.name}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                      {choice.taxCode && <span>{choice.taxCode}</span>}
                      <Badge variant="outline">
                        {choice.kind === 'organization' ? scopeT('companySingle') : scopeT('contactSingle')}
                      </Badge>
                    </span>
                  </Button>
                );
              })
            )}
          </div>

          {lookupError && <ErrorText>{lookupError}</ErrorText>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => onOpenChange(false)}>
            {common('cancel')}
          </Button>
          <Button
            type="button"
            className={PHONE_TARGET}
            loading={lookupMutation.isPending}
            disabled={!selectedInChoices || lookupMutation.isPending}
            onClick={() => lookupMutation.mutate()}
            data-testid="enrichment-lookup-submit"
          >
            {lookupMutation.isPending ? t('lookup.running') : t('lookup.run')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function CrmEnrichmentConnectorsPanel({
  canEdit,
  canManageConnectors,
  onApplied,
}: {
  canEdit: boolean;
  canManageConnectors: boolean;
  onApplied: (message: string) => void;
}) {
  const t = useTranslations('contacts.enrichment.connectors');
  const rootT = useTranslations('contacts.enrichment');
  const f = useFormat();

  const [proposalStatus, setProposalStatus] = useState<EnrichmentExternalProposalStatus>('pending');
  const [formOpen, setFormOpen] = useState(false);
  const [editingConnector, setEditingConnector] = useState<EnrichmentConnectorSummary | null>(null);
  const [deletingConnector, setDeletingConnector] = useState<EnrichmentConnectorSummary | null>(null);
  const [lookupConnector, setLookupConnector] = useState<EnrichmentConnectorSummary | null>(null);
  const [testingConnectorId, setTestingConnectorId] = useState<string | null>(null);
  const [decidingProposalId, setDecidingProposalId] = useState<string | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState<EnrichmentExternalProposalView | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);

  const connectorsQuery = useQuery({
    ...orpc.crm.enrichment.connectors.list.queryOptions({ input: {} }),
    enabled: canEdit,
    retry: false,
  });

  const proposalsQuery = useQuery({
    ...orpc.crm.enrichment.externalProposals.list.queryOptions({
      input: { status: proposalStatus, limit: 50 },
    }),
    enabled: canEdit,
    retry: false,
    refetchInterval: canEdit && proposalStatus === 'pending' ? 15_000 : false,
  });

  const testMutation = useMutation({
    mutationFn: (connector: EnrichmentConnectorSummary) =>
      orpc.crm.enrichment.connectors.test.call({ connectorId: connector.id }),
    onMutate: (connector) => {
      setTestingConnectorId(connector.id);
      setPanelError(null);
      setPanelNotice(null);
    },
    onSuccess: (res, connector) => {
      setPanelNotice(t('testedNotice', { name: connector.name, status: t(`testStatus.${res.status}`) }));
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.connectors.list.key() });
    },
    onError: (err) => {
      setPanelError(errorMessage(err));
    },
    onSettled: () => {
      setTestingConnectorId(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (connectorId: string) => orpc.crm.enrichment.connectors.remove.call({ connectorId }),
    onMutate: () => {
      setPanelError(null);
    },
    onSuccess: () => {
      setDeletingConnector(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.connectors.list.key() });
    },
    onError: (err) => {
      setPanelError(errorMessage(err));
    },
  });

  const decideMutation = useMutation({
    mutationFn: ({
      proposal,
      decision,
      confirmOverwriteVerified = false,
    }: {
      proposal: EnrichmentExternalProposalView;
      decision: 'apply' | 'dismiss';
      confirmOverwriteVerified?: boolean;
    }) =>
      orpc.crm.enrichment.externalProposals.decide.call({
        proposalId: proposal.id,
        decision,
        expectedPartyVersion: proposal.partyVersion,
        idempotencyKey: makeProposalIdempotencyKey(),
        ...(confirmOverwriteVerified ? { confirmOverwriteVerified: true } : {}),
      }),
    onMutate: ({ proposal }) => {
      setDecidingProposalId(proposal.id);
      setPanelError(null);
      setPanelNotice(null);
    },
    onSuccess: (res, vars) => {
      setConfirmOverwrite(null);
      const notice =
        vars.decision === 'apply'
          ? res.appliedToParty
            ? t('proposals.appliedNotice')
            : t('proposals.loggedNotice')
          : t('proposals.dismissedNotice');
      setPanelNotice(notice);
      if (res.appliedToParty) {
        onApplied(notice);
        refreshParties();
      } else if (vars.decision === 'apply') {
        onApplied(notice);
      }
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.externalProposals.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.coverage.key() });
    },
    onError: (err, vars) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'VERIFIED_VALUE_PROTECTED' && vars.decision === 'apply' && !vars.confirmOverwriteVerified) {
        setConfirmOverwrite(vars.proposal);
        return;
      }
      if (code === 'PARTY_CHANGED') {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.enrichment.externalProposals.list.key() });
      }
      setPanelError(errorMessage(err));
    },
    onSettled: () => {
      setDecidingProposalId(null);
    },
  });

  if (!canEdit) return null;

  const connectorsData = connectorsQuery.data as Partial<CrmEnrichmentConnectorListOutput> | undefined;
  const connectors = Array.isArray(connectorsData?.items) ? connectorsData.items : [];
  const sealingAvailable = connectorsData?.sealingAvailable ?? true;

  const proposalsData = proposalsQuery.data as Partial<CrmEnrichmentExternalProposalListOutput> | undefined;
  const proposals = Array.isArray(proposalsData?.items) ? proposalsData.items : [];

  const handleApplyProposal = (proposal: EnrichmentExternalProposalView) => {
    const differs =
      proposal.currentValue !== null &&
      proposal.currentValue.trim().toLowerCase() !== proposal.proposedValue.trim().toLowerCase();
    if (proposal.isHumanVerified && differs) {
      setConfirmOverwrite(proposal);
      return;
    }
    decideMutation.mutate({ proposal, decision: 'apply' });
  };

  return (
    <div className="space-y-4" data-testid="crm-enrichment-connectors-section">
      {panelNotice && (
        <Notice>
          <span>{panelNotice}</span>
        </Notice>
      )}
      {panelError && <ErrorText>{panelError}</ErrorText>}

      {/* BYO External Enrichment Connectors */}
      <Card data-testid="crm-enrichment-connectors-card">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-1.5">
              <span>{t('title')}</span>
              <InfoPopover label={t('infoLabel')} title={t('infoTitle')}>
                <p>{t('infoHelp')}</p>
              </InfoPopover>
            </CardTitle>
            <CardDescription>{t('subtitle')}</CardDescription>
          </div>
          {canManageConnectors && (
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => {
                setEditingConnector(null);
                setFormOpen(true);
              }}
              data-testid="enrichment-connector-add"
            >
              {t('addConnector')}
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {!sealingAvailable && (
            <Notice>
              <span>{t('sealingUnavailable')}</span>
            </Notice>
          )}

          {!canManageConnectors && (
            <p className="text-xs text-muted-foreground">{t('adminOnlyHint')}</p>
          )}

          {connectorsQuery.isLoading ? (
            <ListSkeleton rows={2} />
          ) : connectorsQuery.error ? (
            <LoadError
              error={connectorsQuery.error}
              refetch={connectorsQuery.refetch}
              isFetching={connectorsQuery.isFetching}
            />
          ) : connectors.length === 0 ? (
            <Empty compact title={t('emptyTitle')} hint={t('emptyHint')} />
          ) : (
            <ul className="space-y-2.5" data-testid="enrichment-connector-list">
              {connectors.map((connector) => (
                <li
                  key={connector.id}
                  className="flex flex-col gap-2.5 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
                  data-testid={`enrichment-connector-${connector.id}`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{connector.name}</span>
                      <Badge variant="outline">{t(`presets.${connector.preset}`)}</Badge>
                      <Badge variant={connector.enabled ? 'secondary' : 'outline'}>
                        {connector.enabled ? t('enabledBadge') : t('disabledBadge')}
                      </Badge>
                      <Badge variant="outline">
                        {connector.hasSecret
                          ? t('secretMasked', { suffix: connector.maskedKeySuffix ?? '••••' })
                          : t('secretNone')}
                      </Badge>
                      <Badge variant={testStatusBadgeVariant(connector.lastTestStatus)}>
                        {t(`testStatus.${connector.lastTestStatus}`)}
                      </Badge>
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {connector.endpointUrl || t('endpointHidden')}
                      {connector.lastTestedAt ? ` · ${f.dateTime(connector.lastTestedAt)}` : ''}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      disabled={!connector.enabled}
                      onClick={() => setLookupConnector(connector)}
                      data-testid={`enrichment-connector-lookup-${connector.id}`}
                    >
                      {t('lookupConnector')}
                    </Button>
                    {canManageConnectors && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={testingConnectorId === connector.id}
                          disabled={testingConnectorId !== null}
                          onClick={() => testMutation.mutate(connector)}
                          data-testid={`enrichment-connector-test-${connector.id}`}
                        >
                          {testingConnectorId === connector.id ? t('testingConnector') : t('testConnector')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          onClick={() => {
                            setEditingConnector(connector);
                            setFormOpen(true);
                          }}
                          data-testid={`enrichment-connector-edit-${connector.id}`}
                        >
                          {t('editConnector')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          onClick={() => setDeletingConnector(connector)}
                          data-testid={`enrichment-connector-delete-${connector.id}`}
                        >
                          {t('deleteConnector')}
                        </Button>
                      </>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* External & MCP Enrichment Review Queue */}
      <Card data-testid="crm-enrichment-external-proposals-card">
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>{t('proposals.title')}</CardTitle>
            <CardDescription>{t('proposals.subtitle')}</CardDescription>
          </div>
          <SegmentedControl
            value={proposalStatus}
            onValueChange={(next) => setProposalStatus(next as EnrichmentExternalProposalStatus)}
            aria-label={t('proposals.filterLabel')}
            size="sm"
            data-testid="enrichment-external-proposals-filter"
          >
            {ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES.map((status) => (
              <SegmentedControlItem
                key={status}
                value={status}
                data-testid={`enrichment-external-proposals-tab-${status}`}
              >
                {t(`proposals.filters.${status}`)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </CardHeader>
        <CardContent>
          {proposalsQuery.isLoading ? (
            <ListSkeleton rows={2} />
          ) : proposalsQuery.error ? (
            <LoadError
              error={proposalsQuery.error}
              refetch={proposalsQuery.refetch}
              isFetching={proposalsQuery.isFetching}
            />
          ) : proposals.length === 0 ? (
            <Empty compact title={t('proposals.emptyTitle')} hint={t('proposals.emptyHint')} />
          ) : (
            <ul className="space-y-2.5" data-testid="enrichment-external-proposals-list">
              {proposals.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-col gap-2.5 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
                  data-testid={`enrichment-external-proposal-${item.id}`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{item.partyName}</span>
                      <Badge variant="outline">
                        {item.partyKind === 'organization'
                          ? rootT('scope.companySingle')
                          : rootT('scope.contactSingle')}
                      </Badge>
                      <Badge variant="secondary">{rootT(`properties.${item.field}`)}</Badge>
                      <Badge variant="outline">
                        {item.actorOrigin === 'mcp' ? t('proposals.originMcp') : t('proposals.originByo')}
                      </Badge>
                      <Badge variant="outline">{item.sourceLabel}</Badge>
                      {item.tainted && <Badge variant="outline">{t('proposals.taintedBadge')}</Badge>}
                      {item.isHumanVerified && <Badge variant="outline">{t('proposals.verifiedBadge')}</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <span>
                        {t('proposals.currentLabel')}: {item.currentLabel ?? item.currentValue ?? t('proposals.emptyValue')}
                      </span>
                      {' -> '}
                      <span className="font-medium text-foreground">
                        {t('proposals.proposedLabel')}: {item.proposedLabel ?? item.proposedValue}
                      </span>
                    </p>
                  </div>

                  {item.status === 'pending' && (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={decidingProposalId !== null}
                        onClick={() => decideMutation.mutate({ proposal: item, decision: 'dismiss' })}
                        data-testid={`enrichment-external-proposal-dismiss-${item.id}`}
                      >
                        {t('proposals.dismiss')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={decidingProposalId === item.id}
                        disabled={decidingProposalId !== null}
                        onClick={() => handleApplyProposal(item)}
                        data-testid={`enrichment-external-proposal-apply-${item.id}`}
                      >
                        {decidingProposalId === item.id ? t('proposals.applying') : t('proposals.apply')}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {canManageConnectors && formOpen && (
        <ConnectorFormDialog
          key={editingConnector?.id ?? 'new'}
          open={formOpen}
          onOpenChange={setFormOpen}
          editing={editingConnector}
          onSaved={() => setPanelNotice(t('form.savedNotice'))}
        />
      )}

      {lookupConnector && (
        <ConnectorLookupDialog
          key={lookupConnector.id}
          connector={lookupConnector}
          onOpenChange={(open) => {
            if (!open) setLookupConnector(null);
          }}
          onLookupCompleted={(msg) => setPanelNotice(msg)}
        />
      )}

      <ConfirmDialog
        open={deletingConnector !== null}
        onOpenChange={(open) => {
          if (!open) setDeletingConnector(null);
        }}
        title={t('deleteConfirmTitle')}
        description={t('deleteConfirmDescription', { name: deletingConnector?.name ?? '' })}
        confirm={t('deleteConnector')}
        destructive
        onConfirm={() => {
          if (deletingConnector) {
            deleteMutation.mutate(deletingConnector.id);
          }
        }}
      />

      <ConfirmDialog
        open={confirmOverwrite !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmOverwrite(null);
        }}
        title={t('proposals.confirmOverwriteTitle')}
        description={
          confirmOverwrite
            ? t('proposals.confirmOverwriteDescription', {
                name: confirmOverwrite.partyName,
                field: rootT(`properties.${confirmOverwrite.field}`),
                current: confirmOverwrite.currentLabel ?? confirmOverwrite.currentValue ?? t('proposals.emptyValue'),
                next: confirmOverwrite.proposedLabel ?? confirmOverwrite.proposedValue,
              })
            : ''
        }
        confirm={t('proposals.confirmOverwriteAction')}
        destructive
        onConfirm={() => {
          if (confirmOverwrite) {
            decideMutation.mutate({
              proposal: confirmOverwrite,
              decision: 'apply',
              confirmOverwriteVerified: true,
            });
          }
        }}
      />
    </div>
  );
}
