// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// Owner/admin hosted custom-domain DNS verification wizard (MX, SPF, DKIM, DMARC) and company
// mailbox lifecycle panel (create, alias update, suspend/resume, and R3 fresh-MFA offboarding
// transfer). Works 100% with AI off, uses semantic design tokens, and preserves the Vy-only
// conversational boundary (DESIGN.md 1.1).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  MailHostedDnsRecordView,
  MailHostedDomainListResult,
  MailHostedDomainStatus,
  MailHostedDomainVerifyResult,
  MailHostedDomainView,
  MailHostedMailboxListResult,
  MailHostedMailboxView,
  MailHostedProvisioningProvider,
  MailHostedTransferMode,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { brandName } from '../i18n/brand.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';

export function canManageHostedMail(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

const BYTES_PER_GIB = 1024 * 1024 * 1024;
const DEFAULT_QUOTA_GB = '5';

const GUIDANCE_KEYS = new Set([
  'mail.dns.mx.verified',
  'mail.dns.mx.missing',
  'mail.dns.mx.mismatch',
  'mail.dns.mx.lookup_failed',
  'mail.dns.spf.verified',
  'mail.dns.spf.missing',
  'mail.dns.spf.multiple',
  'mail.dns.spf.permissive',
  'mail.dns.spf.mismatch',
  'mail.dns.spf.lookup_failed',
  'mail.dns.dkim.verified',
  'mail.dns.dkim.missing',
  'mail.dns.dkim.mismatch',
  'mail.dns.dkim.lookup_failed',
  'mail.dns.dmarc.verified',
  'mail.dns.dmarc.missing',
  'mail.dns.dmarc.multiple',
  'mail.dns.dmarc.mismatch',
  'mail.dns.dmarc.lookup_failed',
]);

function domainBadgeVariant(status: MailHostedDomainStatus): 'default' | 'secondary' | 'destructive' {
  if (status === 'verified') return 'default';
  if (status === 'failing') return 'destructive';
  return 'secondary';
}

function recordBadgeVariant(status: MailHostedDnsRecordView['status']): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'verified') return 'default';
  if (status === 'mismatch') return 'destructive';
  if (status === 'missing') return 'secondary';
  return 'outline';
}

function mailboxBadgeVariant(status: MailHostedMailboxView['status']): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'active') return 'default';
  if (status === 'suspended' || status === 'needs_reauth') return 'destructive';
  if (status === 'disconnected') return 'outline';
  return 'secondary';
}

export interface HostedMailboxTransferDraft {
  sourceMailboxId: string;
  targetMailboxId: string;
  mode: MailHostedTransferMode;
  suspendSource: boolean;
  addSourceAsAlias: boolean;
}

export interface MailHostedDomainsViewProps {
  role: string | null | undefined;
  provider: MailHostedProvisioningProvider;
  domains: readonly MailHostedDomainView[];
  mailboxes: readonly MailHostedMailboxView[];
  loading?: boolean;
  error?: unknown;
  busyAction?: string | null;
  liveChecksByDomainId?: Readonly<Record<string, NonNullable<MailHostedDomainVerifyResult['liveCheck']>>>;
  liveAnnouncement?: string | null;
  stepUpRequired?: boolean;
  onStepUpVerified?: () => void;
  onStepUpCancel?: () => void;
  onRegisterDomain?: (input: { domain: string; mxTarget?: string | undefined; spfInclude?: string | undefined }) => void;
  onVerifyDomain?: (domain: MailHostedDomainView) => void;
  onRemoveDomain?: (domain: MailHostedDomainView) => void;
  onCreateMailbox?: (input: {
    hostedDomainId: string;
    localPart: string;
    displayName: string;
    quotaBytes?: number | undefined;
    initialPassword?: string | undefined;
  }) => void;
  onSetAliases?: (mailbox: MailHostedMailboxView, aliases: string[]) => void;
  onSuspendMailbox?: (mailbox: MailHostedMailboxView) => void;
  onResumeMailbox?: (mailbox: MailHostedMailboxView) => void;
  onTransferMailbox?: (input: HostedMailboxTransferDraft) => void;
}

export function MailHostedDomainsView({
  role,
  provider,
  domains,
  mailboxes,
  loading = false,
  error = null,
  busyAction = null,
  liveChecksByDomainId = {},
  liveAnnouncement = null,
  stepUpRequired = false,
  onStepUpVerified,
  onStepUpCancel,
  onRegisterDomain,
  onVerifyDomain,
  onRemoveDomain,
  onCreateMailbox,
  onSetAliases,
  onSuspendMailbox,
  onResumeMailbox,
  onTransferMailbox,
}: MailHostedDomainsViewProps) {
  const t = useTranslations('mailHosted');
  const canManage = canManageHostedMail(role);
  const brand = brandName();

  // Domain registration form state
  const [domainInput, setDomainInput] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [mxTargetInput, setMxTargetInput] = useState('');
  const [spfIncludeInput, setSpfIncludeInput] = useState('');

  // Company mailbox create form state
  const verifiedDomains = useMemo(() => domains.filter((d) => d.status === 'verified'), [domains]);
  const [selectedDomainId, setSelectedDomainId] = useState('');
  const [localPart, setLocalPart] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [quotaGb, setQuotaGb] = useState(DEFAULT_QUOTA_GB);
  const [initialPassword, setInitialPassword] = useState('');

  // Alias inline edit state
  const [editingAliasMailboxId, setEditingAliasMailboxId] = useState<string | null>(null);
  const [aliasesDraft, setAliasesDraft] = useState('');

  // Offboarding transfer state
  const [transferSourceId, setTransferSourceId] = useState<string | null>(null);
  const [transferTargetId, setTransferTargetId] = useState('');
  const [transferMode, setTransferMode] = useState<MailHostedTransferMode>('alias_and_suspend');
  const [transferSuspendSource, setTransferSuspendSource] = useState(true);
  const [transferAddAlias, setTransferAddAlias] = useState(true);

  useEffect(() => {
    if (verifiedDomains.length > 0 && !verifiedDomains.some((d) => d.id === selectedDomainId)) {
      setSelectedDomainId(verifiedDomains[0]!.id);
    }
  }, [verifiedDomains, selectedDomainId]);

  const activeMailboxes = useMemo(
    () => mailboxes.filter((m) => m.status === 'active'),
    [mailboxes],
  );

  const selectedDomain = verifiedDomains.find((d) => d.id === selectedDomainId) ?? verifiedDomains[0] ?? null;

  function handleRegisterSubmit(event: FormEvent) {
    event.preventDefault();
    const cleanedDomain = domainInput.trim();
    if (!cleanedDomain || !onRegisterDomain) return;
    onRegisterDomain({
      domain: cleanedDomain,
      ...(mxTargetInput.trim() ? { mxTarget: mxTargetInput.trim() } : {}),
      ...(spfIncludeInput.trim() ? { spfInclude: spfIncludeInput.trim() } : {}),
    });
    setDomainInput('');
    setMxTargetInput('');
    setSpfIncludeInput('');
  }

  function handleCreateMailboxSubmit(event: FormEvent) {
    event.preventDefault();
    if (!selectedDomain || !localPart.trim() || !displayName.trim() || !onCreateMailbox) return;
    const parsedGb = Number(quotaGb);
    const quotaBytes = Number.isFinite(parsedGb) && parsedGb > 0 ? Math.round(parsedGb * BYTES_PER_GIB) : undefined;
    const passwordToSubmit = initialPassword.trim() || undefined;
    // Never keep an initial password in React state after submission.
    setInitialPassword('');
    onCreateMailbox({
      hostedDomainId: selectedDomain.id,
      localPart: localPart.trim().toLowerCase(),
      displayName: displayName.trim(),
      ...(quotaBytes !== undefined ? { quotaBytes } : {}),
      ...(passwordToSubmit !== undefined ? { initialPassword: passwordToSubmit } : {}),
    });
    setLocalPart('');
    setDisplayName('');
    setQuotaGb(DEFAULT_QUOTA_GB);
  }

  function startEditAliases(mailbox: MailHostedMailboxView) {
    setEditingAliasMailboxId(mailbox.id);
    setAliasesDraft(mailbox.aliases.join(', '));
  }

  function submitAliases(mailbox: MailHostedMailboxView) {
    if (!onSetAliases) return;
    const parsed = aliasesDraft
      .split(/[\s,;]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    onSetAliases(mailbox, parsed);
    setEditingAliasMailboxId(null);
  }

  function openTransferPanel(mailbox: MailHostedMailboxView) {
    setTransferSourceId(mailbox.id);
    const firstCandidate = activeMailboxes.find((m) => m.id !== mailbox.id);
    setTransferTargetId(firstCandidate?.id ?? '');
    setTransferMode('alias_and_suspend');
    setTransferSuspendSource(true);
    setTransferAddAlias(true);
  }

  if (!canManage) {
    return (
      <Card padding="md" data-testid="mail-hosted-domains-readonly">
        <CardHeader className="p-0 pb-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <CardDescription>{t('adminOnlyNote')}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <div className="space-y-6" data-testid="mail-hosted-domains-root">
      {/* Live status announcer for assistive technologies */}
      <div className="sr-only" role="status" aria-live="polite" data-testid="mail-hosted-live-status">
        {liveAnnouncement ?? ''}
      </div>

      {/* Domain Wizard Card */}
      <Card padding="md" className="space-y-4">
        <CardHeader className="p-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <CardTitle className="text-base">{t('title')}</CardTitle>
              <CardDescription>{t('subtitle')}</CardDescription>
            </div>
            <Badge variant="outline" data-testid="mail-hosted-provider-badge">
              {t('providerLabel')}: {t(`providers.${provider}`)}
            </Badge>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 p-0">
          {provider === 'external_imap' && (
            <Alert data-testid="mail-hosted-external-notice">
              <AlertDescription>{t('externalManagedNotice', { brand })}</AlertDescription>
            </Alert>
          )}

          {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}

          <form
            onSubmit={handleRegisterSubmit}
            className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
            data-testid="mail-hosted-register-form"
          >
            <div className="text-sm font-medium text-foreground">{t('registerFormTitle')}</div>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-1.5">
                <Label htmlFor="mail-hosted-domain-input">{t('domainLabel')}</Label>
                <Input
                  id="mail-hosted-domain-input"
                  value={domainInput}
                  onChange={(e) => setDomainInput(e.target.value)}
                  placeholder={t('domainPlaceholder')}
                  autoComplete="off"
                  className="min-h-11"
                  data-testid="mail-hosted-domain-input"
                />
              </div>
              <Button
                type="submit"
                disabled={!domainInput.trim() || busyAction === 'register'}
                className="min-h-11 shrink-0"
                data-testid="mail-hosted-register-submit"
              >
                {busyAction === 'register' ? t('registering') : t('registerSubmit')}
              </Button>
            </div>

            <div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 px-2 text-xs text-muted-foreground"
                onClick={() => setShowAdvanced((prev) => !prev)}
                aria-expanded={showAdvanced}
                data-testid="mail-hosted-advanced-toggle"
              >
                {t('advancedToggle')}
              </Button>
              {showAdvanced && (
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="mail-hosted-mx-input">{t('mxTargetLabel')}</Label>
                    <Input
                      id="mail-hosted-mx-input"
                      value={mxTargetInput}
                      onChange={(e) => setMxTargetInput(e.target.value)}
                      placeholder={t('mxTargetPlaceholder')}
                      className="min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="mail-hosted-spf-input">{t('spfIncludeLabel')}</Label>
                    <Input
                      id="mail-hosted-spf-input"
                      value={spfIncludeInput}
                      onChange={(e) => setSpfIncludeInput(e.target.value)}
                      placeholder={t('spfIncludePlaceholder')}
                      className="min-h-11"
                    />
                  </div>
                </div>
              )}
            </div>
          </form>

          {loading ? (
            <ListSkeleton rows={2} />
          ) : domains.length === 0 ? (
            <Empty title={t('emptyDomains')} />
          ) : (
            <div className="space-y-4">
              {domains.map((domain) => {
                const live = liveChecksByDomainId[domain.id];
                const recordsToShow = live?.records ?? domain.records;
                const isVerifying = busyAction === `verify:${domain.id}`;
                const isRemoving = busyAction === `remove:${domain.id}`;
                const removeBlocked = domain.mailboxCount > 0;
                return (
                  <div
                    key={domain.id}
                    className="space-y-3 rounded-lg border border-border p-4"
                    data-testid={`mail-hosted-domain-card-${domain.domain}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-semibold text-foreground">{domain.domain}</h3>
                        <Badge
                          variant={domainBadgeVariant(domain.status)}
                          data-testid={`mail-hosted-domain-status-${domain.domain}`}
                        >
                          {t(`domainStatuses.${domain.status}`)}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          disabled={isVerifying}
                          onClick={() => onVerifyDomain?.(domain)}
                          className="min-h-11"
                          data-testid={`mail-hosted-verify-btn-${domain.domain}`}
                        >
                          {isVerifying ? t('verifying') : t('verifyButton')}
                        </Button>
                        <ConfirmDialog
                          title={t('removeDomainTitle', { domain: domain.domain })}
                          description={t('removeDomainDescription')}
                          confirm={t('removeDomainConfirm')}
                          destructive
                          disabled={removeBlocked || isRemoving}
                          onConfirm={() => onRemoveDomain?.(domain)}
                          render={
                            <Button
                              type="button"
                              variant="outline"
                              disabled={removeBlocked || isRemoving}
                              className="min-h-11"
                              data-testid={`mail-hosted-remove-btn-${domain.domain}`}
                            />
                          }
                        >
                          {t('removeDomainButton')}
                        </ConfirmDialog>
                      </div>
                    </div>

                    {removeBlocked && (
                      <p className="text-xs text-muted-foreground">
                        {t('removeDomainBlockedHint', { count: domain.mailboxCount })}
                      </p>
                    )}

                    {domain.heldElsewhere && (
                      <Alert variant="destructive" data-testid={`mail-hosted-held-warning-${domain.domain}`}>
                        <AlertDescription>{t('heldElsewhereWarning')}</AlertDescription>
                      </Alert>
                    )}

                    {domain.checkError && (
                      <Alert variant="destructive">
                        <AlertDescription>{t('checkErrorPrefix', { code: domain.checkError })}</AlertDescription>
                      </Alert>
                    )}

                    {live && (
                      <Alert data-testid={`mail-hosted-live-banner-${domain.domain}`}>
                        <AlertDescription>
                          {live.allVerified ? t('verifyLiveAllOk') : t('verifyLivePending')}
                        </AlertDescription>
                      </Alert>
                    )}

                    <div className="overflow-x-auto">
                      <Table aria-label={t('dnsTableCaption')}>
                        <TableHeader>
                          <TableRow>
                            <TableHead>{t('dnsColumns.purpose')}</TableHead>
                            <TableHead>{t('dnsColumns.type')}</TableHead>
                            <TableHead>{t('dnsColumns.name')}</TableHead>
                            <TableHead>{t('dnsColumns.value')}</TableHead>
                            <TableHead>{t('dnsColumns.status')}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {recordsToShow.map((rec) => {
                            const guidanceText =
                              rec.guidanceKey && GUIDANCE_KEYS.has(rec.guidanceKey)
                                ? t(`guidance.${rec.guidanceKey}` as Parameters<typeof t>[0])
                                : null;
                            return (
                              <TableRow key={`${domain.id}:${rec.purpose}`} data-testid={`mail-hosted-dns-row-${rec.purpose}`}>
                                <TableCell className="align-top font-medium uppercase">
                                  <div>{rec.purpose}</div>
                                  {rec.priority !== null && (
                                    <div className="text-xs font-normal text-muted-foreground">
                                      {t('priorityTag', { priority: rec.priority })}
                                    </div>
                                  )}
                                </TableCell>
                                <TableCell className="align-top font-mono text-xs">{rec.type}</TableCell>
                                <TableCell className="min-w-44 align-top">
                                  <CopyField
                                    value={rec.name}
                                    copyLabel={t('copyLabel')}
                                    copiedLabel={t('copiedLabel')}
                                    inputAriaLabel={`${rec.purpose.toUpperCase()} ${t('dnsColumns.name')}`}
                                    onCopied={() => toast.success(t('copySuccessToast'))}
                                    onCopyError={() => toast.error(t('copyErrorToast'))}
                                  />
                                </TableCell>
                                <TableCell className="min-w-64 align-top">
                                  <CopyField
                                    value={rec.value}
                                    copyLabel={t('copyLabel')}
                                    copiedLabel={t('copiedLabel')}
                                    inputAriaLabel={`${rec.purpose.toUpperCase()} ${t('dnsColumns.value')}`}
                                    onCopied={() => toast.success(t('copySuccessToast'))}
                                    onCopyError={() => toast.error(t('copyErrorToast'))}
                                  />
                                  {guidanceText && (
                                    <p className="mt-1 text-xs text-muted-foreground">{guidanceText}</p>
                                  )}
                                </TableCell>
                                <TableCell className="align-top">
                                  <Badge variant={recordBadgeVariant(rec.status)}>
                                    {t(`recordStatuses.${rec.status}`)}
                                  </Badge>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Company Mailboxes Lifecycle Card */}
      <Card padding="md" className="space-y-4">
        <CardHeader className="p-0">
          <CardTitle className="text-base">{t('mailboxesTitle')}</CardTitle>
          <CardDescription>{t('mailboxesSubtitle')}</CardDescription>
        </CardHeader>

        <CardContent className="space-y-4 p-0">
          {stepUpRequired && onStepUpVerified && (
            <div data-testid="mail-hosted-transfer-stepup">
              <StepUpPrompt
                action={t('transferStepUpAction')}
                onVerified={onStepUpVerified}
                {...(onStepUpCancel ? { onCancel: onStepUpCancel } : {})}
              />
            </div>
          )}

          {verifiedDomains.length === 0 ? (
            <Alert data-testid="mail-hosted-no-verified-domain">
              <AlertDescription>{t('noVerifiedDomainNote')}</AlertDescription>
            </Alert>
          ) : (
            <form
              onSubmit={handleCreateMailboxSubmit}
              className="space-y-3 rounded-lg border border-border bg-muted/30 p-4"
              data-testid="mail-hosted-create-mailbox-form"
            >
              <div className="text-sm font-medium text-foreground">{t('createMailboxTitle')}</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1.5">
                  <Label htmlFor="mail-hosted-select-domain">{t('selectDomainLabel')}</Label>
                  <select
                    id="mail-hosted-select-domain"
                    value={selectedDomain?.id ?? ''}
                    onChange={(e) => setSelectedDomainId(e.target.value)}
                    className="flex min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                    data-testid="mail-hosted-select-domain"
                  >
                    {verifiedDomains.map((d) => (
                      <option key={d.id} value={d.id}>
                        @{d.domain}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="mail-hosted-local-part">{t('localPartLabel')}</Label>
                  <Input
                    id="mail-hosted-local-part"
                    value={localPart}
                    onChange={(e) => setLocalPart(e.target.value)}
                    placeholder={t('localPartPlaceholder')}
                    autoComplete="off"
                    className="min-h-11"
                    data-testid="mail-hosted-local-part-input"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="mail-hosted-display-name">{t('displayNameLabel')}</Label>
                  <Input
                    id="mail-hosted-display-name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={t('displayNamePlaceholder')}
                    className="min-h-11"
                    data-testid="mail-hosted-display-name-input"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="mail-hosted-quota-gb">{t('quotaGbLabel')}</Label>
                  <Input
                    id="mail-hosted-quota-gb"
                    type="number"
                    min="1"
                    max="1024"
                    value={quotaGb}
                    onChange={(e) => setQuotaGb(e.target.value)}
                    className="min-h-11"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="flex-1 space-y-1.5">
                  <Label htmlFor="mail-hosted-initial-password">{t('initialPasswordLabel')}</Label>
                  <Input
                    id="mail-hosted-initial-password"
                    type="password"
                    autoComplete="new-password"
                    value={initialPassword}
                    onChange={(e) => setInitialPassword(e.target.value)}
                    placeholder={t('initialPasswordPlaceholder')}
                    className="min-h-11"
                    data-testid="mail-hosted-initial-password-input"
                  />
                </div>
                <Button
                  type="submit"
                  disabled={!localPart.trim() || !displayName.trim() || busyAction === 'create-mailbox'}
                  className="min-h-11 shrink-0"
                  data-testid="mail-hosted-create-mailbox-submit"
                >
                  {busyAction === 'create-mailbox' ? t('creatingMailbox') : t('createMailboxSubmit')}
                </Button>
              </div>
            </form>
          )}

          {loading ? (
            <ListSkeleton rows={2} />
          ) : mailboxes.length === 0 ? (
            <Empty title={t('emptyMailboxes')} />
          ) : (
            <div className="space-y-3">
              {mailboxes.map((mb) => {
                const isEditingAliases = editingAliasMailboxId === mb.id;
                const isTransferOpen = transferSourceId === mb.id;
                const transferTargets = activeMailboxes.filter((candidate) => candidate.id !== mb.id);
                const selectedTransferTarget = transferTargets.find((c) => c.id === transferTargetId) ?? null;
                const quotaDisplayGb =
                  mb.quotaBytes !== null ? Math.max(1, Math.round(mb.quotaBytes / BYTES_PER_GIB)) : null;

                return (
                  <div
                    key={mb.id}
                    className="space-y-3 rounded-lg border border-border p-4"
                    data-testid={`mail-hosted-mailbox-row-${mb.emailAddress}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-semibold text-foreground">{mb.emailAddress}</span>
                          <Badge variant={mailboxBadgeVariant(mb.status)}>
                            {t(`mailboxStatuses.${mb.status}`)}
                          </Badge>
                          {mb.transferredToMailboxId && (
                            <Badge variant="outline">{t('transferredBadge')}</Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                          <span>{mb.displayName}</span>
                          {quotaDisplayGb !== null && <span>{t('quotaSummary', { gb: quotaDisplayGb })}</span>}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {t('aliasesLabel')}:{' '}
                          {mb.aliases.length > 0 ? mb.aliases.join(', ') : t('aliasesNone')}
                        </div>
                        {mb.operatorActionHint && (
                          <div className="text-xs text-muted-foreground">
                            {t('operatorHintPrefix', { hint: mb.operatorActionHint })}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => startEditAliases(mb)}
                          className="min-h-11"
                          data-testid={`mail-hosted-edit-aliases-${mb.emailAddress}`}
                        >
                          {t('editAliasesButton')}
                        </Button>

                        {mb.status === 'suspended' ? (
                          <ConfirmDialog
                            title={t('resumeTitle', { address: mb.emailAddress })}
                            description={t('resumeDescription')}
                            confirm={t('resumeConfirm')}
                            onConfirm={() => onResumeMailbox?.(mb)}
                            render={
                              <Button
                                type="button"
                                variant="outline"
                                disabled={busyAction === `resume:${mb.id}`}
                                className="min-h-11"
                                data-testid={`mail-hosted-resume-btn-${mb.emailAddress}`}
                              />
                            }
                          >
                            {t('resumeButton')}
                          </ConfirmDialog>
                        ) : mb.status === 'active' ? (
                          <ConfirmDialog
                            title={t('suspendTitle', { address: mb.emailAddress })}
                            description={t('suspendDescription')}
                            confirm={t('suspendConfirm')}
                            destructive
                            onConfirm={() => onSuspendMailbox?.(mb)}
                            render={
                              <Button
                                type="button"
                                variant="outline"
                                disabled={busyAction === `suspend:${mb.id}`}
                                className="min-h-11"
                                data-testid={`mail-hosted-suspend-btn-${mb.emailAddress}`}
                              />
                            }
                          >
                            {t('suspendButton')}
                          </ConfirmDialog>
                        ) : null}

                        {transferTargets.length > 0 && mb.status !== 'disconnected' && (
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => openTransferPanel(mb)}
                            className="min-h-11"
                            data-testid={`mail-hosted-transfer-open-${mb.emailAddress}`}
                          >
                            {t('transferButton')}
                          </Button>
                        )}
                      </div>
                    </div>

                    {isEditingAliases && (
                      <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3">
                        <Label htmlFor={`aliases-input-${mb.id}`}>{t('aliasesInputLabel')}</Label>
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <Input
                            id={`aliases-input-${mb.id}`}
                            value={aliasesDraft}
                            onChange={(e) => setAliasesDraft(e.target.value)}
                            placeholder={t('aliasesInputPlaceholder')}
                            className="min-h-11 flex-1"
                            data-testid={`mail-hosted-aliases-input-${mb.emailAddress}`}
                          />
                          <Button
                            type="button"
                            onClick={() => submitAliases(mb)}
                            disabled={busyAction === `aliases:${mb.id}`}
                            className="min-h-11"
                            data-testid={`mail-hosted-aliases-save-${mb.emailAddress}`}
                          >
                            {t('saveAliasesButton')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => setEditingAliasMailboxId(null)}
                            className="min-h-11"
                          >
                            {t('cancelButton')}
                          </Button>
                        </div>
                      </div>
                    )}

                    {isTransferOpen && (
                      <div
                        className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
                        data-testid={`mail-hosted-transfer-panel-${mb.emailAddress}`}
                      >
                        <div className="text-sm font-medium text-foreground">{t('transferTitle')}</div>
                        <p className="text-xs text-muted-foreground">
                          {t('transferSourceLabel', { address: mb.emailAddress })}
                        </p>

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <div className="space-y-1.5">
                            <Label htmlFor={`transfer-target-${mb.id}`}>{t('transferTargetLabel')}</Label>
                            <select
                              id={`transfer-target-${mb.id}`}
                              value={transferTargetId}
                              onChange={(e) => setTransferTargetId(e.target.value)}
                              className="flex min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                              data-testid="mail-hosted-transfer-target-select"
                            >
                              <option value="">{t('transferTargetPlaceholder')}</option>
                              {transferTargets.map((candidate) => (
                                <option key={candidate.id} value={candidate.id}>
                                  {candidate.emailAddress} ({candidate.displayName})
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="space-y-1.5">
                            <Label htmlFor={`transfer-mode-${mb.id}`}>{t('transferModeLabel')}</Label>
                            <select
                              id={`transfer-mode-${mb.id}`}
                              value={transferMode}
                              onChange={(e) => setTransferMode(e.target.value as MailHostedTransferMode)}
                              className="flex min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
                              data-testid="mail-hosted-transfer-mode-select"
                            >
                              <option value="alias_and_suspend">{t('transferModes.alias_and_suspend')}</option>
                              <option value="archive_copy">{t('transferModes.archive_copy')}</option>
                              <option value="reassign_owner">{t('transferModes.reassign_owner')}</option>
                            </select>
                          </div>
                        </div>

                        <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
                          <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                            <Checkbox
                              checked={transferSuspendSource}
                              onCheckedChange={(checked) => setTransferSuspendSource(checked === true)}
                            />
                            <span>{t('transferSuspendSource')}</span>
                          </label>
                          <label className="flex min-h-11 items-center gap-2 text-sm text-foreground">
                            <Checkbox
                              checked={transferAddAlias}
                              onCheckedChange={(checked) => setTransferAddAlias(checked === true)}
                            />
                            <span>{t('transferAddAlias')}</span>
                          </label>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <ConfirmDialog
                            title={t('transferConfirmTitle', {
                              source: mb.emailAddress,
                              target: selectedTransferTarget?.emailAddress ?? '',
                            })}
                            description={t('transferConfirmDescription')}
                            confirm={t('transferConfirmAction')}
                            destructive
                            disabled={!selectedTransferTarget || busyAction === `transfer:${mb.id}`}
                            onConfirm={() => {
                              if (!selectedTransferTarget) return;
                              onTransferMailbox?.({
                                sourceMailboxId: mb.id,
                                targetMailboxId: selectedTransferTarget.id,
                                mode: transferMode,
                                suspendSource: transferSuspendSource,
                                addSourceAsAlias: transferAddAlias,
                              });
                              setTransferSourceId(null);
                            }}
                            render={
                              <Button
                                type="button"
                                variant="destructive"
                                disabled={!selectedTransferTarget || busyAction === `transfer:${mb.id}`}
                                className="min-h-11"
                                data-testid="mail-hosted-transfer-submit"
                              />
                            }
                          >
                            {t('transferSubmit')}
                          </ConfirmDialog>
                          <Button
                            type="button"
                            variant="ghost"
                            onClick={() => setTransferSourceId(null)}
                            className="min-h-11"
                          >
                            {t('cancelButton')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function MailHostedDomainsCard({ slug, role }: { slug: string; role: string | null | undefined }) {
  const t = useTranslations('mailHosted');
  const canManage = canManageHostedMail(role);
  const [liveChecks, setLiveChecks] = useState<
    Record<string, NonNullable<MailHostedDomainVerifyResult['liveCheck']>>
  >({});
  const [liveAnnouncement, setLiveAnnouncement] = useState<string | null>(null);
  const [pendingTransfer, setPendingTransfer] = useState<HostedMailboxTransferDraft | null>(null);

  const domainsQuery = useQuery<MailHostedDomainListResult>({
    queryKey: ['mailHosted', 'domains', slug],
    queryFn: () => orpc.mailHosted.listDomains({}),
    enabled: canManage,
  });

  const mailboxesQuery = useQuery<MailHostedMailboxListResult>({
    queryKey: ['mailHosted', 'mailboxes', slug],
    queryFn: () => orpc.mailHosted.listMailboxes({ includeDisconnected: false }),
    enabled: canManage,
  });

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: ['mailHosted', 'domains', slug] });
    void queryClient.invalidateQueries({ queryKey: ['mailHosted', 'mailboxes', slug] });
  }

  const registerMutation = useMutation({
    mutationFn: (input: { domain: string; mxTarget?: string | undefined; spfInclude?: string | undefined }) =>
      orpc.mailHosted.registerDomain(input),
    onSuccess: (created) => {
      const msg = t('registeredToast', { domain: created.domain });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const verifyMutation = useMutation({
    mutationFn: (domain: MailHostedDomainView) => orpc.mailHosted.verifyDomain({ id: domain.id }),
    onSuccess: (result) => {
      if (result.liveCheck) {
        setLiveChecks((prev) => ({ ...prev, [result.id]: result.liveCheck! }));
      }
      const msg = t('verifyQueuedToast', { domain: result.domain });
      toast.success(msg);
      setLiveAnnouncement(
        result.liveCheck
          ? result.liveCheck.allVerified
            ? t('verifyLiveAllOk')
            : t('verifyLivePending')
          : msg,
      );
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const removeMutation = useMutation({
    mutationFn: (domain: MailHostedDomainView) => orpc.mailHosted.removeDomain({ id: domain.id }),
    onSuccess: (_, domain) => {
      const msg = t('removedDomainToast', { domain: domain.domain });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const createMailboxMutation = useMutation({
    mutationFn: (input: {
      hostedDomainId: string;
      localPart: string;
      displayName: string;
      quotaBytes?: number | undefined;
      initialPassword?: string | undefined;
    }) => orpc.mailHosted.createMailbox({ ...input, memberRole: 'manager' }),
    onSuccess: (created) => {
      const msg = t('createdMailboxToast', { address: created.emailAddress });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const aliasMutation = useMutation({
    mutationFn: ({ mailbox, aliases }: { mailbox: MailHostedMailboxView; aliases: string[] }) =>
      orpc.mailHosted.setAliases({ mailboxId: mailbox.id, aliases, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('aliasesUpdatedToast', { address: updated.emailAddress });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const suspendMutation = useMutation({
    mutationFn: (mailbox: MailHostedMailboxView) =>
      orpc.mailHosted.suspendMailbox({ mailboxId: mailbox.id, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('suspendedToast', { address: updated.emailAddress });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const resumeMutation = useMutation({
    mutationFn: (mailbox: MailHostedMailboxView) =>
      orpc.mailHosted.resumeMailbox({ mailboxId: mailbox.id, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('resumedToast', { address: updated.emailAddress });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const transferMutation = useMutation({
    mutationFn: (input: HostedMailboxTransferDraft) =>
      orpc.mailHosted.transferMailbox({ ...input, operatorManaged: false }),
    onSuccess: (res) => {
      setPendingTransfer(null);
      const msg = t('transferredToast', {
        source: res.sourceAddress,
        target: res.targetAddress,
        folder: res.archiveFolderName,
      });
      toast.success(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err, variables) => {
      if (isStepUpRequired(err)) {
        setPendingTransfer(variables);
        return;
      }
      toast.error(errorMessage(err));
    },
  });

  const busyAction = registerMutation.isPending
    ? 'register'
    : verifyMutation.isPending && verifyMutation.variables
      ? `verify:${verifyMutation.variables.id}`
      : removeMutation.isPending && removeMutation.variables
        ? `remove:${removeMutation.variables.id}`
        : createMailboxMutation.isPending
          ? 'create-mailbox'
          : aliasMutation.isPending && aliasMutation.variables
            ? `aliases:${aliasMutation.variables.mailbox.id}`
            : suspendMutation.isPending && suspendMutation.variables
              ? `suspend:${suspendMutation.variables.id}`
              : resumeMutation.isPending && resumeMutation.variables
                ? `resume:${resumeMutation.variables.id}`
                : transferMutation.isPending && transferMutation.variables
                  ? `transfer:${transferMutation.variables.sourceMailboxId}`
                  : null;

  return (
    <MailHostedDomainsView
      role={role}
      provider={domainsQuery.data?.provider ?? 'sandbox'}
      domains={domainsQuery.data?.domains ?? []}
      mailboxes={mailboxesQuery.data?.mailboxes ?? []}
      loading={domainsQuery.isLoading || mailboxesQuery.isLoading}
      error={domainsQuery.error ?? mailboxesQuery.error}
      busyAction={busyAction}
      liveChecksByDomainId={liveChecks}
      liveAnnouncement={liveAnnouncement}
      stepUpRequired={pendingTransfer !== null}
      onStepUpVerified={() => {
        if (!pendingTransfer) return;
        const retry = pendingTransfer;
        setPendingTransfer(null);
        transferMutation.mutate(retry);
      }}
      onStepUpCancel={() => setPendingTransfer(null)}
      onRegisterDomain={(input) => registerMutation.mutate(input)}
      onVerifyDomain={(domain) => verifyMutation.mutate(domain)}
      onRemoveDomain={(domain) => removeMutation.mutate(domain)}
      onCreateMailbox={(input) => createMailboxMutation.mutate(input)}
      onSetAliases={(mailbox, aliases) => aliasMutation.mutate({ mailbox, aliases })}
      onSuspendMailbox={(mailbox) => suspendMutation.mutate(mailbox)}
      onResumeMailbox={(mailbox) => resumeMutation.mutate(mailbox)}
      onTransferMailbox={(input) => transferMutation.mutate(input)}
    />
  );
}
