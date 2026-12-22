// SPDX-License-Identifier: AGPL-3.0-only
// Pillar 3 External MCP Connectors UI card for Settings -> Connections / Integrations Hub (#11758).
// Lets org owners/admins add, test & discover tools, toggle tools (read_only vs approval_required),
// approve/reject pending Vy write proposals, and remove external Remote MCP servers.
// All interactive controls maintain >= 44px touch targets (min-h-11) for mobile accessibility.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ExternalMcpAuthMode, ExternalMcpServerView, ExternalMcpToolAccessMode } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

function statusBadgeVariant(status: ExternalMcpServerView['status']): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'connected':
      return 'default';
    case 'error':
      return 'destructive';
    case 'disabled':
      return 'outline';
    default:
      return 'secondary';
  }
}

export function ExternalMcpConnectorsCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('externalMcp');
  const formId = useId();
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [authMode, setAuthMode] = useState<ExternalMcpAuthMode>('bearer');
  const [authHeaderName, setAuthHeaderName] = useState('Authorization');
  const [token, setToken] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [stepUpRetry, setStepUpRetry] = useState<(() => void) | null>(null);

  const serversQuery = useQuery(orpc.externalMcp.listServers.queryOptions({ input: undefined }));
  const pendingProposalsQuery = useQuery(
    orpc.externalMcp.listProposals.queryOptions({ input: { status: 'pending' } }),
  );
  const decidedProposalsQuery = useQuery(
    orpc.externalMcp.listProposals.queryOptions({ input: { status: 'decided' } }),
  );

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.externalMcp.key() });
  };

  const upsertMutation = useMutation(
    orpc.externalMcp.upsertServer.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        setShowForm(false);
        setEditingId(null);
        setName('');
        setServerUrl('');
        setAuthMode('bearer');
        setAuthHeaderName('Authorization');
        setToken('');
        invalidateAll();
      },
      onError: (err, variables) => {
        if (isStepUpRequired(err)) {
          setStepUpRetry(() => () => upsertMutation.mutate(variables));
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const removeMutation = useMutation(
    orpc.externalMcp.removeServer.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        setConfirmRemoveId(null);
        invalidateAll();
      },
      onError: (err) => setActionError(errorMessage(err)),
    }),
  );

  const testMutation = useMutation(
    orpc.externalMcp.testAndDiscover.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        invalidateAll();
      },
      onError: (err) => setActionError(errorMessage(err)),
    }),
  );

  const updateToolMutation = useMutation(
    orpc.externalMcp.updateTool.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        invalidateAll();
      },
      onError: (err, variables) => {
        if (isStepUpRequired(err)) {
          setStepUpRetry(() => () => updateToolMutation.mutate(variables));
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const decideProposalMutation = useMutation(
    orpc.externalMcp.decideProposal.mutationOptions({
      onSuccess: (result) => {
        if (result.status === 'failed' || result.status === 'unknown') {
          setActionNotice(null);
          setActionError(
            result.errorMessage ??
              (result.status === 'unknown' ? t('proposalUnknownFallback') : t('proposalFailedFallback')),
          );
        } else if (result.status === 'executed') {
          setActionError(null);
          setActionNotice(t('proposalExecutedNotice', { tool: result.toolName }));
        } else {
          setActionError(null);
          setActionNotice(null);
        }
        invalidateAll();
      },
      onError: (err, variables) => {
        if (isStepUpRequired(err)) {
          setStepUpRetry(() => () => decideProposalMutation.mutate(variables));
          return;
        }
        setActionNotice(null);
        setActionError(errorMessage(err));
      },
    }),
  );

  const resolveStaleMutation = useMutation(
    orpc.externalMcp.resolveStaleProposal.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        invalidateAll();
      },
      onError: (err) => setActionError(errorMessage(err)),
    }),
  );

  const startAdd = () => {
    setActionError(null);
    setEditingId(null);
    setName('');
    setServerUrl('');
    setAuthMode('bearer');
    setAuthHeaderName('Authorization');
    setToken('');
    setShowForm(true);
  };

  const startEdit = (server: ExternalMcpServerView) => {
    setActionError(null);
    setEditingId(server.id);
    setName(server.name);
    setServerUrl(server.serverUrl);
    setAuthMode(server.authMode);
    setAuthHeaderName(server.authHeaderName);
    setToken('');
    setShowForm(true);
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setActionError(null);
    upsertMutation.mutate({
      ...(editingId ? { serverId: editingId } : {}),
      name: name.trim(),
      serverUrl: serverUrl.trim(),
      authMode,
      authHeaderName: authHeaderName.trim() || 'Authorization',
      ...(authMode !== 'none' && token.trim() ? { token: token.trim() } : {}),
    });
  };

  const servers = serversQuery.data ?? [];
  const serverById = new Map(servers.map((s) => [s.id, s]));
  const pendingProposals = pendingProposalsQuery.data ?? [];
  const decidedAll = decidedProposalsQuery.data ?? [];
  const inFlightApproved = decidedAll.filter((p) => p.status === 'approved');
  const terminalDecided = decidedAll.filter((p) => p.status !== 'approved').slice(0, 5);
  const recentDecidedProposals = [...inFlightApproved, ...terminalDecided];

  return (
    <Card padding="md" className="space-y-4" data-testid="external-mcp-connectors-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm text-subtle-foreground">{t('subtitle')}</p>
        </div>
        {canManage && !showForm && (
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="min-h-11"
            onClick={startAdd}
            data-testid="external-mcp-add-btn"
          >
            {t('addServer')}
          </Button>
        )}
      </div>

      {actionError && <ErrorText>{actionError}</ErrorText>}
      {stepUpRetry && (
        <div data-testid="external-mcp-step-up">
          <StepUpPrompt
            enroll={false}
            action={t('stepUpAction')}
            onVerified={() => {
              const retry = stepUpRetry;
              setStepUpRetry(null);
              retry();
            }}
            onCancel={() => setStepUpRetry(null)}
          />
        </div>
      )}
      {actionNotice && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground" role="status">
          {actionNotice}
        </p>
      )}

      {canManage && showForm && (
        <form
          onSubmit={handleSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
          data-testid="external-mcp-server-form"
        >
          <p className="text-sm font-medium text-foreground">
            {editingId ? t('editServerTitle') : t('addServerTitle')}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={`${formId}-name`} className="block text-xs font-medium text-foreground">
                {t('nameLabel')}
              </label>
              <Input
                id={`${formId}-name`}
                required
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('namePlaceholder')}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${formId}-url`} className="block text-xs font-medium text-foreground">
                {t('urlLabel')}
              </label>
              <Input
                id={`${formId}-url`}
                type="url"
                required
                maxLength={2048}
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://mcp.example.com/v1"
                className="min-h-11 font-mono text-xs"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={`${formId}-auth-mode`} className="block text-xs font-medium text-foreground">
                {t('authModeLabel')}
              </label>
              <NativeSelect
                id={`${formId}-auth-mode`}
                value={authMode}
                onChange={(e) => setAuthMode(e.target.value as ExternalMcpAuthMode)}
                className="min-h-11 w-full"
              >
                <NativeSelectOption value="bearer">{t('authModeBearer')}</NativeSelectOption>
                <NativeSelectOption value="oauth_bearer">{t('authModeOAuth')}</NativeSelectOption>
                <NativeSelectOption value="none">{t('authModeNone')}</NativeSelectOption>
              </NativeSelect>
            </div>
            {authMode !== 'none' && (
              <div className="space-y-1">
                <label htmlFor={`${formId}-header`} className="block text-xs font-medium text-foreground">
                  {t('authHeaderLabel')}
                </label>
                <Input
                  id={`${formId}-header`}
                  maxLength={64}
                  value={authHeaderName}
                  onChange={(e) => setAuthHeaderName(e.target.value)}
                  placeholder="Authorization"
                  className="min-h-11 font-mono text-xs"
                />
              </div>
            )}
          </div>

          {authMode !== 'none' && (
            <div className="space-y-1">
              <label htmlFor={`${formId}-token`} className="block text-xs font-medium text-foreground">
                {t('tokenLabel')}
              </label>
              <Input
                id={`${formId}-token`}
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={editingId ? t('tokenKeepPlaceholder') : t('tokenPlaceholder')}
                className="min-h-11 font-mono text-xs"
              />
              <p className="text-xs text-subtle-foreground">{t('tokenSealedHint')}</p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="submit"
              size="lg"
              className="min-h-11"
              disabled={upsertMutation.isPending}
              data-testid="external-mcp-save-btn"
            >
              {upsertMutation.isPending ? t('saving') : t('save')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="lg"
              className="min-h-11"
              onClick={() => setShowForm(false)}
            >
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}

      {serversQuery.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : serversQuery.isError ? (
        <ErrorText>{errorMessage(serversQuery.error)}</ErrorText>
      ) : servers.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="external-mcp-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-3" data-testid="external-mcp-server-list">
          {servers.map((server) => (
            <div
              key={server.id}
              className="space-y-3 rounded-lg border border-border p-3"
              data-testid={`external-mcp-server-${server.id}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">{server.name}</span>
                    <Badge variant={statusBadgeVariant(server.status)}>
                      {t(`status.${server.status}`)}
                    </Badge>
                    {server.maskedTokenSuffix && (
                      <Badge variant="outline" className="font-mono text-xs">
                        ••••{server.maskedTokenSuffix}
                      </Badge>
                    )}
                  </div>
                  <p className="break-all font-mono text-xs text-subtle-foreground">{server.serverUrl}</p>
                  {server.lastError && (
                    <p className="text-xs text-destructive" role="alert">
                      {server.lastError}
                    </p>
                  )}
                </div>

                {canManage && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11"
                      disabled={testMutation.isPending}
                      onClick={() => testMutation.mutate({ serverId: server.id })}
                      data-testid={`external-mcp-test-${server.id}`}
                    >
                      {testMutation.isPending && testMutation.variables?.serverId === server.id
                        ? t('testing')
                        : t('testAndDiscover')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11"
                      onClick={() => startEdit(server)}
                    >
                      {t('edit')}
                    </Button>
                    {confirmRemoveId === server.id ? (
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="min-h-11"
                        disabled={removeMutation.isPending}
                        onClick={() => removeMutation.mutate({ serverId: server.id })}
                        data-testid={`external-mcp-confirm-remove-${server.id}`}
                      >
                        {t('confirmRemove')}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 text-destructive"
                        onClick={() => setConfirmRemoveId(server.id)}
                        data-testid={`external-mcp-remove-${server.id}`}
                      >
                        {t('remove')}
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-2 border-t border-border pt-2">
                <p className="text-xs font-medium text-subtle-foreground">
                  {t('toolsHeading', { count: String(server.tools.length) })}
                </p>
                {server.tools.length === 0 ? (
                  <p className="text-xs text-subtle-foreground">{t('noToolsYet')}</p>
                ) : (
                  <ul className="space-y-2">
                    {server.tools.map((tool) => (
                      <li
                        key={tool.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background px-3 py-2"
                        data-testid={`external-mcp-tool-${tool.toolName}`}
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="text-xs font-semibold text-foreground">{tool.toolName}</code>
                            <Badge variant={tool.accessMode === 'read_only' ? 'secondary' : 'outline'}>
                              {tool.accessMode === 'read_only' ? t('modeReadOnly') : t('modeApproval')}
                            </Badge>
                          </div>
                          {tool.description && (
                            <p className="line-clamp-2 text-xs text-subtle-foreground">{tool.description}</p>
                          )}
                        </div>
                        {canManage && (
                          <div className="flex flex-wrap items-center gap-2">
                            <NativeSelect
                              aria-label={t('accessModeAria', { tool: tool.toolName })}
                              value={tool.accessMode}
                              disabled={updateToolMutation.isPending}
                              onChange={(e) =>
                                updateToolMutation.mutate({
                                  serverId: server.id,
                                  toolId: tool.id,
                                  accessMode: e.target.value as ExternalMcpToolAccessMode,
                                })
                              }
                              className="min-h-11 text-xs"
                            >
                              <NativeSelectOption value="approval_required">{t('modeApproval')}</NativeSelectOption>
                              <NativeSelectOption value="read_only">{t('modeReadOnly')}</NativeSelectOption>
                            </NativeSelect>
                            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 px-1 text-xs text-foreground">
                              <Switch
                                checked={tool.enabled}
                                disabled={updateToolMutation.isPending}
                                aria-label={tool.toolName}
                                onCheckedChange={(checked) =>
                                  updateToolMutation.mutate({
                                    serverId: server.id,
                                    toolId: tool.id,
                                    enabled: checked,
                                  })
                                }
                              />
                              <span>{tool.enabled ? t('enabled') : t('disabled')}</span>
                            </label>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {(pendingProposals.length > 0 || recentDecidedProposals.length > 0) && (
        <div className="space-y-3 border-t border-border pt-3" data-testid="external-mcp-proposals">
          {pendingProposals.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-foreground">
                {t('pendingProposalsHeading', { count: String(pendingProposals.length) })}
              </p>
              <ul className="space-y-2">
                {pendingProposals.map((proposal) => {
                  const targetServer = serverById.get(proposal.serverId);
                  const targetUrl = targetServer?.serverUrl ?? '';
                  return (
                    <li
                      key={proposal.id}
                      className="space-y-2 rounded-md border border-border bg-muted/20 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold text-foreground">{proposal.serverName}</span>
                            {targetUrl && (
                              <span className="break-all font-mono text-xs text-subtle-foreground">{targetUrl}</span>
                            )}
                            <code className="text-xs font-semibold text-foreground">{proposal.toolName}</code>
                            <Badge variant="outline">{t('taintedBadge')}</Badge>
                          </div>
                          <p className="text-xs text-subtle-foreground">
                            {t('proposerSummaryLabel')}: <span className="text-foreground">{proposal.summary}</span>
                          </p>
                          <Collapsible defaultOpen className="rounded border border-border/70 bg-background p-2">
                            <CollapsibleTrigger className="cursor-pointer text-xs font-medium text-foreground">
                              {t('proposalArgumentsLabel')}
                            </CollapsibleTrigger>
                            <CollapsibleContent>
                              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground">
                                {JSON.stringify(proposal.arguments, null, 2)}
                              </pre>
                            </CollapsibleContent>
                          </Collapsible>
                        </div>
                        {canManage && (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11"
                              disabled={decideProposalMutation.isPending}
                              onClick={() =>
                                decideProposalMutation.mutate({ proposalId: proposal.id, decision: 'approve' })
                              }
                            >
                              {t('approve')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              disabled={decideProposalMutation.isPending}
                              onClick={() =>
                                decideProposalMutation.mutate({ proposalId: proposal.id, decision: 'reject' })
                              }
                            >
                              {t('reject')}
                            </Button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {recentDecidedProposals.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-subtle-foreground">
                {t('recentProposalsHeading')}
              </p>
              <ul className="space-y-1.5">
                {recentDecidedProposals.map((proposal) => (
                  <li
                    key={proposal.id}
                    className="space-y-1 rounded-md border border-border/60 bg-background px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{proposal.serverName}</span>
                        <code className="text-subtle-foreground">{proposal.toolName}</code>
                        <Badge variant={proposal.status === 'failed' || proposal.status === 'unknown' ? 'destructive' : 'secondary'}>
                          {t(`proposalStatus.${proposal.status}`)}
                        </Badge>
                      </div>
                      {canManage &&
                        proposal.status === 'approved' &&
                        proposal.decidedAt !== null &&
                        Date.now() - Date.parse(proposal.decidedAt) >= 120_000 && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11"
                          disabled={resolveStaleMutation.isPending}
                          onClick={() => resolveStaleMutation.mutate({ proposalId: proposal.id })}
                        >
                          {t('markStaleUnknown')}
                        </Button>
                      )}
                    </div>
                    {proposal.errorMessage && (
                      <p className="text-destructive" role="alert">
                        {proposal.errorMessage}
                      </p>
                    )}
                    {proposal.resultPreview && !proposal.errorMessage && (
                      <p className="line-clamp-2 font-mono text-subtle-foreground">{proposal.resultPreview}</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
