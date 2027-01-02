// SPDX-License-Identifier: AGPL-3.0-only
// Settings -> Integrations: connect, manage and disconnect the org's GitHub, GitLab or Bitbucket accounts (#14106). An account is
// connected once here and every project picks its repositories from it. A token lives in this form until it is sent, never after.
import type { GitAccountView, GitProvider } from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { BITBUCKET_WORKSPACE_PATTERN, isTokenBasedProvider, providerBadgeMessageKey, webhookOnceAlertKey } from './project-github-settings.tsx';
import { gitProviderDisplayName } from './project-task-github-links.tsx';
import { ErrorText, FieldError, RowsSkeleton, fieldControl, fieldHintId } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { rememberGithubOAuthAttempt } from '../lib/oauth.ts';

const TOKEN_COPY = {
  github: { help: 'patHelpHint', token: 'patTokenLabel', tokenExample: 'patTokenPlaceholder', secret: 'patSecretLabel', secretExample: 'patSecretPlaceholder' },
  gitlab: { help: 'gitlabHelpHint', token: 'gitlabTokenLabel', tokenExample: 'gitlabTokenPlaceholder', secret: 'gitlabSecretLabel', secretExample: 'gitlabSecretPlaceholder' },
  bitbucket: { help: 'bitbucketHelpHint', token: 'bitbucketTokenLabel', tokenExample: 'bitbucketTokenPlaceholder', secret: 'bitbucketSecretLabel', secretExample: 'bitbucketSecretPlaceholder' },
} as const satisfies Record<GitProvider, Record<string, string>>;

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });

function AccountRow({ account, onWebhookUrl }: { account: GitAccountView; onWebhookUrl: (url: string) => void }) {
  const t = useTranslations('integrationsHub.gitAccounts');
  const tg = useTranslations('projects.github');
  const active = account.status === 'active';
  const disconnect = useMutation(orpc.channels.disconnect.mutationOptions({ onSuccess: refresh }));
  const rotate = useMutation(
    orpc.projects.github.accountRotateHook.mutationOptions({
      onSuccess: (res) => {
        onWebhookUrl(res.webhookUrl);
        refresh();
      },
    }),
  );
  const error = disconnect.error ?? rotate.error;

  return (
    <li className="space-y-2 rounded-lg border border-border p-3" data-testid="git-account-row">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 text-sm font-medium break-words text-foreground">{account.displayName}</span>
        <Badge variant={active ? 'success' : 'destructive'}>{active ? t('statusActive') : t('statusProblem')}</Badge>
        {active && account.hookStanding === 'stopped' && <Badge variant="destructive">{tg('hookStandingStopped')}</Badge>}
        <Badge variant="outline">{tg(providerBadgeMessageKey(account.provider))}</Badge>
      </div>
      <p className="text-xs text-muted-foreground">
        {account.orgWide ? t('projectCount', { count: account.projectCount }) : account.projectName ? t('projectOnlyNamed', { project: account.projectName }) : t('projectOnly')}
      </p>
      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      <div className="flex flex-wrap items-center gap-2">
        {account.orgWide && active && isTokenBasedProvider(account.provider) && (
          <ConfirmDialog
            title={t('rotateTitle')}
            description={t('rotateDescription')}
            confirm={tg('rotateWebhookBtn')}
            disabled={rotate.isPending}
            onConfirm={() => rotate.mutate({ connectionId: account.id })}
            render={<Button type="button" variant="outline" size="sm" className="min-h-11" />}
          >
            {tg('rotateWebhookBtn')}
          </ConfirmDialog>
        )}
        <ConfirmDialog
          title={t('disconnectTitle', { name: account.displayName })}
          description={
            account.projectName ? t('disconnectDescriptionProject', { project: account.projectName }) : t('disconnectDescription')
          }
          confirm={t('disconnect')}
          destructive
          disabled={disconnect.isPending}
          onConfirm={() => disconnect.mutate({ connectionId: account.id, idempotencyKey: crypto.randomUUID() })}
          render={<Button type="button" variant="outline" size="sm" className="min-h-11" data-testid="git-account-disconnect" />}
        >
          {t('disconnect')}
        </ConfirmDialog>
      </div>
    </li>
  );
}

function WebhookUrlOnce({ provider, url }: { provider: GitProvider; url: string }) {
  const tg = useTranslations('projects.github');
  const inputId = useId();
  const t = useTranslations('integrationsHub.gitAccounts');
  const [copied, setCopied] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  // Shown once and far from the button that made it, so it takes focus: on a phone it would otherwise be off screen.
  useEffect(() => panel.current?.focus(), []);
  return (
    <div
      ref={panel}
      role="group"
      tabIndex={-1}
      aria-label={tg('webhookUrlLabel')}
      className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      data-testid="git-account-webhook-url"
    >
      <p className="text-xs font-medium text-foreground">{tg(webhookOnceAlertKey(provider))}</p>
      <p className="text-xs text-muted-foreground">{t('webhookKeepNote')}</p>
      <Label htmlFor={inputId} className="text-xs text-muted-foreground">
        {tg('webhookUrlLabel')}
      </Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input id={inputId} type="text" readOnly value={url} className="min-h-11 flex-1 font-mono text-xs" />
        <Button
          type="button"
          variant="outline"
          className="min-h-11 shrink-0"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(url);
              setCopied(true);
            } catch {
              // No clipboard permission: the address stays visible to copy by hand.
            }
          }}
        >
          <span aria-live="polite">{copied ? tg('copiedWebhook') : tg('copyWebhookBtn')}</span>
        </Button>
      </div>
    </div>
  );
}

function TokenForm({
  provider,
  hasSharedAccount,
  onWebhookUrl,
}: {
  provider: GitProvider;
  hasSharedAccount: boolean;
  onWebhookUrl: (url: string | null) => void;
}) {
  const t = useTranslations('integrationsHub.gitAccounts');
  const tg = useTranslations('projects.github');
  const copy = TOKEN_COPY[provider];
  const workspaceId = useId();
  const tokenId = useId();
  const secretId = useId();
  const [workspace, setWorkspace] = useState('');
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const [secret, setSecret] = useState('');
  const connect = useMutation(
    orpc.projects.github.accountConnect.mutationOptions({
      onSuccess: (res) => {
        setToken('');
        setSecret('');
        setWorkspace('');
        onWebhookUrl(res.webhookUrl);
        refresh();
      },
    }),
  );
  const ready = token.trim().length >= 10 && secret.trim().length >= 8 && (provider !== 'bitbucket' || workspace.trim() !== '');

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready || connect.isPending) return;
    if (provider === 'bitbucket' && !BITBUCKET_WORKSPACE_PATTERN.test(workspace.trim())) {
      setWorkspaceError(tg('bitbucketWorkspaceInvalid'));
      return;
    }
    setWorkspaceError(null);
    connect.mutate({
      provider,
      accessToken: token.trim(),
      webhookSecret: secret.trim(),
      ...(provider === 'bitbucket' ? { workspace: workspace.trim() } : {}),
    });
  };

  return (
    <form onSubmit={submit} className="space-y-3 rounded-lg border border-border p-3" data-testid="git-account-token-form">
      <h3 className="text-sm font-medium text-foreground">{t('tokenHeading')}</h3>
      <p className="text-xs text-muted-foreground">{tg(copy.help)}</p>
      {provider === 'bitbucket' && (
        <div className="space-y-1.5">
          <Label htmlFor={workspaceId}>{tg('bitbucketWorkspaceLabel')}</Label>
          <Input
            {...fieldControl(workspaceId, { error: Boolean(workspaceError) })}
            type="text"
            value={workspace}
            onChange={(e) => {
              setWorkspace(e.target.value);
              setWorkspaceError(null);
            }}
            placeholder={tg('bitbucketWorkspacePlaceholder')}
            className="min-h-11"
            data-testid="git-account-workspace-input"
          />
          <FieldError id={workspaceId}>{workspaceError}</FieldError>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={tokenId}>{tg(copy.token)}</Label>
        <Input
          id={tokenId}
          type="password"
          autoComplete="new-password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={tg(copy.tokenExample)}
          className="min-h-11"
          data-testid="git-account-token-input"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={secretId}>{tg(copy.secret)}</Label>
        <Input
          {...fieldControl(secretId, { hint: hasSharedAccount })}
          type="password"
          autoComplete="new-password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={tg(copy.secretExample)}
          className="min-h-11"
          data-testid="git-account-secret-input"
        />
        {hasSharedAccount && (
          <p id={fieldHintId(secretId)} className="text-xs text-muted-foreground">
            {t('secretReuseHint')}
          </p>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('repoListNote')}</p>
      {connect.error && <ErrorText>{errorMessage(connect.error)}</ErrorText>}
      {connect.data && (
        <p role="status" className="text-xs font-medium text-foreground">
          {t('connected', { count: connect.data.repoCount })}
          {connect.data.reconnected && connect.data.webhookUrl === null ? ` ${t('reconnectedSecretNote')}` : ''}
        </p>
      )}
      <Button
        type="submit"
        disabled={!ready || connect.isPending}
        loading={connect.isPending}
        className="min-h-11"
        data-testid="git-account-token-submit"
      >
        {t('connectToken')}
      </Button>
    </form>
  );
}

export function GitAccountsDialog({ provider, orgSlug, onClose }: { provider: GitProvider; orgSlug: string; onClose: () => void }) {
  const t = useTranslations('integrationsHub.gitAccounts');
  const tg = useTranslations('projects.github');
  const tc = useTranslations('common');
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const accountsQuery = useQuery(orpc.projects.github.accounts.queryOptions({ input: {} }));
  const startApp = useMutation(
    orpc.projects.github.accountAppOAuthStart.mutationOptions({
      onSuccess: (res) => {
        rememberGithubOAuthAttempt(res.state, { slug: orgSlug, projectId: null, taskKeyPrefix: null, backfillTaskNumbers: false });
        window.location.assign(res.authorizeUrl);
      },
    }),
  );
  const data = accountsQuery.data;
  const accounts = (data?.accounts ?? []).filter((a) => a.gitProvider === provider);
  const name = gitProviderDisplayName(provider);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent closeLabel={tc('close')} className="max-h-[88vh] overflow-y-auto sm:max-w-xl" data-testid="git-accounts-dialog">
        <DialogHeader>
          <DialogTitle>{t('title', { provider: name })}</DialogTitle>
          <DialogDescription>{t('subtitle')}</DialogDescription>
        </DialogHeader>
        {accountsQuery.isPending ? (
          <RowsSkeleton rows={3} />
        ) : accountsQuery.error ? (
          <ErrorText>{errorMessage(accountsQuery.error)}</ErrorText>
        ) : (
          <div className="space-y-4">
            {accounts.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('empty', { provider: name })}</p>
            ) : (
              <ul className="space-y-2" aria-label={t('listLabel', { provider: name })}>
                {accounts.map((account) => (
                  <AccountRow key={account.id} account={account} onWebhookUrl={setWebhookUrl} />
                ))}
              </ul>
            )}
            {webhookUrl && <WebhookUrlOnce key={webhookUrl} provider={provider} url={webhookUrl} />}
            {!data?.brokerConfigured ? (
              <Alert>
                <AlertDescription className="text-xs">{tg('brokerMissing')}</AlertDescription>
              </Alert>
            ) : (
              <>
                {provider === 'github' && data.appConfigured && (
                  <div className="space-y-2 rounded-lg border border-border p-3">
                    <h3 className="text-sm font-medium text-foreground">{tg('connectAppTab')}</h3>
                    <p className="text-xs text-muted-foreground">{t('appHint')}</p>
                    {startApp.error && <ErrorText>{errorMessage(startApp.error)}</ErrorText>}
                    <Button
                      type="button"
                      disabled={startApp.isPending}
                      loading={startApp.isPending}
                      onClick={() => startApp.mutate({})}
                      className="min-h-11"
                      data-testid="git-account-connect-app"
                    >
                      {tg('connectAppBtn')}
                    </Button>
                  </div>
                )}
                <TokenForm
                  provider={provider}
                  hasSharedAccount={accounts.some((a) => a.orgWide && isTokenBasedProvider(a.provider))}
                  onWebhookUrl={setWebhookUrl}
                />
              </>
            )}
          </div>
        )}
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" className="min-h-11" />}>{tc('close')}</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
