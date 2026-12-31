// SPDX-License-Identifier: AGPL-3.0-only
// Picks a repository from a Git account the org already connected in Settings -> Integrations (#14106): no token is pasted again.
import type { GitAccountView, GithubAvailableRepo } from '@ludy/kernel-contract';
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { gitProviderDisplayName } from './project-task-github-links.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const repoKey = (repo: GithubAvailableRepo): string => repo.externalRepoId ?? repo.githubRepoId;

export function ProjectGitAccountPicker({
  accounts,
  loading,
  loadError,
  integrationsHref,
  prefixSection,
  pending,
  error,
  onConnect,
}: {
  accounts: readonly GitAccountView[];
  loading: boolean;
  loadError: unknown;
  integrationsHref: string;
  prefixSection: ReactNode;
  pending: boolean;
  error: unknown;
  onConnect: (account: GitAccountView, repo: GithubAvailableRepo) => void;
}) {
  const t = useTranslations('projects.github');
  const accountSelectId = useId();
  const repoSelectId = useId();
  const [accountId, setAccountId] = useState('');
  const [repoId, setRepoId] = useState('');

  const account = accounts.find((a) => a.id === accountId) ?? accounts[0];
  const reposQuery = useQuery({
    ...orpc.projects.github.accountRepos.queryOptions({ input: { connectionId: account?.id ?? '' } }),
    enabled: account !== undefined,
  });
  const repos = (reposQuery.data?.repos ?? []).toSorted((a, b) => a.repoFullName.localeCompare(b.repoFullName));
  const repo = repos.find((r) => repoKey(r) === repoId) ?? repos[0];

  const integrationsLink = (
    <a
      href={integrationsHref}
      className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      data-testid="git-open-integrations-link"
    >
      {t('openIntegrations')}
    </a>
  );

  return (
    <section aria-label={t('sharedAccountTitle')} className="space-y-3 rounded-lg border border-border p-3" data-testid="git-account-picker">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('sharedAccountTitle')}</h3>
        {!loading && !loadError && (
          <p className="text-xs text-muted-foreground">{account ? t('sharedAccountPickHint') : t('sharedAccountEmpty')}</p>
        )}
      </div>
      {loading ? (
        <RowsSkeleton rows={2} />
      ) : loadError ? (
        <ErrorText>{errorMessage(loadError)}</ErrorText>
      ) : !account ? (
        integrationsLink
      ) : (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={accountSelectId}>{t('sharedAccountLabel')}</Label>
            <NativeSelect
              id={accountSelectId}
              value={account.id}
              onChange={(e) => {
                setAccountId(e.target.value);
                setRepoId('');
              }}
              className="w-full [&_select]:min-h-11"
              data-testid="git-account-select"
            >
              {accounts.map((a) => (
                <NativeSelectOption key={a.id} value={a.id}>
                  {`${gitProviderDisplayName(a.gitProvider)}: ${a.displayName}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {reposQuery.isPending ? (
            <RowsSkeleton rows={1} />
          ) : reposQuery.error ? (
            <ErrorText>{errorMessage(reposQuery.error)}</ErrorText>
          ) : !repo ? (
            <p className="text-xs text-muted-foreground">{t('sharedAccountNoRepos')}</p>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor={repoSelectId}>{t('sharedRepoLabel')}</Label>
              <NativeSelect
                id={repoSelectId}
                value={repoKey(repo)}
                onChange={(e) => setRepoId(e.target.value)}
                className="w-full [&_select]:min-h-11"
                data-testid="git-account-repo-select"
              >
                {repos.map((r) => (
                  <NativeSelectOption key={repoKey(r)} value={repoKey(r)}>
                    {r.repoFullName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          {account.provider !== 'github_app' && <p className="text-xs text-muted-foreground">{t('sharedAccountWebhookHint')}</p>}
          {prefixSection}
          {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button
              type="button"
              disabled={!repo || pending}
              loading={pending}
              onClick={() => {
                if (repo) onConnect(account, repo);
              }}
              className="min-h-11"
              data-testid="git-account-connect-btn"
            >
              {t('sharedAccountConnectBtn')}
            </Button>
            {integrationsLink}
          </div>
        </>
      )}
    </section>
  );
}
