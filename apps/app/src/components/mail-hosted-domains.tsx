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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { client, errorMessage, isStepUpRequired, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';

export function canManageHostedMail(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

interface HostedMailOrgMember {
  userId: string;
  displayName: string | null;
  email: string;
  role?: string | undefined;
}

const BYTES_PER_GIB = 1024 * 1024 * 1024;
const DEFAULT_QUOTA_GB = '5';
const PENDING_POLL_INTERVAL_MS = 10_000;
const PENDING_POLL_WINDOW_MS = 3 * 60_000;

type GuidanceKey =
  | 'mx_verified'
  | 'mx_missing'
  | 'mx_mismatch'
  | 'mx_lookup_failed'
  | 'spf_verified'
  | 'spf_missing'
  | 'spf_multiple'
  | 'spf_permissive'
  | 'spf_mismatch'
  | 'spf_lookup_failed'
  | 'dkim_verified'
  | 'dkim_missing'
  | 'dkim_mismatch'
  | 'dkim_lookup_failed'
  | 'dmarc_verified'
  | 'dmarc_missing'
  | 'dmarc_multiple'
  | 'dmarc_mismatch'
  | 'dmarc_lookup_failed';

const GUIDANCE_KEY_MAP: Readonly<Record<string, GuidanceKey>> = {
  'mail.dns.mx.verified': 'mx_verified',
  'mail.dns.mx.missing': 'mx_missing',
  'mail.dns.mx.mismatch': 'mx_mismatch',
  'mail.dns.mx.lookup_failed': 'mx_lookup_failed',
  'mail.dns.spf.verified': 'spf_verified',
  'mail.dns.spf.missing': 'spf_missing',
  'mail.dns.spf.multiple': 'spf_multiple',
  'mail.dns.spf.permissive': 'spf_permissive',
  'mail.dns.spf.mismatch': 'spf_mismatch',
  'mail.dns.spf.lookup_failed': 'spf_lookup_failed',
  'mail.dns.dkim.verified': 'dkim_verified',
  'mail.dns.dkim.missing': 'dkim_missing',
  'mail.dns.dkim.mismatch': 'dkim_mismatch',
  'mail.dns.dkim.lookup_failed': 'dkim_lookup_failed',
  'mail.dns.dmarc.verified': 'dmarc_verified',
  'mail.dns.dmarc.missing': 'dmarc_missing',
  'mail.dns.dmarc.multiple': 'dmarc_multiple',
  'mail.dns.dmarc.mismatch': 'dmarc_mismatch',
  'mail.dns.dmarc.lookup_failed': 'dmarc_lookup_failed',
};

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

interface HostedMailboxTransferDraft {
  sourceMailboxId: string;
  targetMailboxId: string;
  mode: MailHostedTransferMode;
  suspendSource: boolean;
  addSourceAsAlias: boolean;
  departingUserId?: string | undefined;
  targetManagerUserId?: string | undefined;
}

interface StoredLiveCheck {
  checkedAtMs: number;
  check: NonNullable<MailHostedDomainVerifyResult['liveCheck']>;
}

interface MailHostedDomainsViewProps {
  role: string | null | undefined;
  provider: MailHostedProvisioningProvider;
  domains: readonly MailHostedDomainView[];
  mailboxes: readonly MailHostedMailboxView[];
  members?: readonly HostedMailOrgMember[];
  loading?: boolean;
  error?: unknown;
  busyAction?: string | null;
  liveChecksByDomainId?: Readonly<Record<string, NonNullable<MailHostedDomainVerifyResult['liveCheck']>>>;
  liveAnnouncement?: string | null;
  stepUpRequired?: boolean;
  registerSuccessVersion?: number;
  createSuccessVersion?: number;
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
  onSetAliases?: (mailbox: MailHostedMailboxView, aliases: string[]) => Promise<unknown> | void;
  onSuspendMailbox?: (mailbox: MailHostedMailboxView) => void;
  onResumeMailbox?: (mailbox: MailHostedMailboxView) => void;
  onTransferMailbox?: (input: HostedMailboxTransferDraft) => Promise<unknown> | void;
}

export function MailHostedDomainsView({
  role,
  provider,
  domains,
  mailboxes,
  members = [],
  loading = false,
  error = null,
  busyAction = null,
  liveChecksByDomainId = {},
  liveAnnouncement = null,
  stepUpRequired = false,
  registerSuccessVersion = 0,
  createSuccessVersion = 0,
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
  const [transferDepartingUserId, setTransferDepartingUserId] = useState('');
  const [transferTargetManagerUserId, setTransferTargetManagerUserId] = useState('');

  useEffect(() => {
    if (registerSuccessVersion > 0) {
      setDomainInput('');
      setMxTargetInput('');
      setSpfIncludeInput('');
    }
  }, [registerSuccessVersion]);

  useEffect(() => {
    if (createSuccessVersion > 0) {
      setLocalPart('');
      setDisplayName('');
      setQuotaGb(DEFAULT_QUOTA_GB);
    }
  }, [createSuccessVersion]);

  useEffect(() => {
    if (verifiedDomains.length > 0 && !verifiedDomains.some((d) => d.id === selectedDomainId)) {
      setSelectedDomainId(verifiedDomains[0]!.id);
    }
  }, [verifiedDomains, selectedDomainId]);

  const activeMailboxes = useMemo(
    () => mailboxes.filter((m) => m.status === 'active'),
    [mailboxes],
  );
  const eligibleManagerMembers = useMemo(
    () => members.filter((m) => m.role !== 'viewer'),
    [members],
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
  }

  function handleCreateMailboxSubmit(event: FormEvent) {
    event.preventDefault();
    if (!selectedDomain || !localPart.trim() || !displayName.trim() || !onCreateMailbox) return;
    const parsedGb = Number(quotaGb);
    const quotaBytes = Number.isFinite(parsedGb) && parsedGb > 0 ? Math.round(parsedGb * BYTES_PER_GIB) : undefined;
    const passwordToSubmit = initialPassword.trim() || undefined;
    // Always clear initial password from React state immediately upon submission.
    setInitialPassword('');
    onCreateMailbox({
      hostedDomainId: selectedDomain.id,
      localPart: localPart.trim().toLowerCase(),
      displayName: displayName.trim(),
      ...(quotaBytes !== undefined ? { quotaBytes } : {}),
      ...(passwordToSubmit !== undefined ? { initialPassword: passwordToSubmit } : {}),
    });
  }

  function startEditAliases(mailbox: MailHostedMailboxView) {
    setEditingAliasMailboxId(mailbox.id);
    setAliasesDraft(mailbox.aliases.join(', '));
  }

  async function submitAliases(mailbox: MailHostedMailboxView) {
    if (!onSetAliases) return;
    const parsed = aliasesDraft
      .split(/[\s,;]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    try {
      await onSetAliases(mailbox, parsed);
      setEditingAliasMailboxId(null);
    } catch {
      // Keep the alias editor open so the user does not lose their draft on validation/API error.
    }
  }

  function openTransferPanel(mailbox: MailHostedMailboxView) {
    setTransferSourceId(mailbox.id);
    const firstCandidate = activeMailboxes.find((m) => m.id !== mailbox.id);
    setTransferTargetId(firstCandidate?.id ?? '');
    setTransferMode('alias_and_suspend');
    setTransferSuspendSource(true);
    setTransferAddAlias(true);
    setTransferDepartingUserId('');
    setTransferTargetManagerUserId('');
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
              <AlertDescription>{t('externalManagedNotice')}</AlertDescription>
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
                        {t('removeDomainBlockedHint', { count: String(domain.mailboxCount) })}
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
                            const mappedGuidance = rec.guidanceKey ? GUIDANCE_KEY_MAP[rec.guidanceKey] : undefined;
                            const guidanceText = mappedGuidance ? t(`guidance.${mappedGuidance}`) : null;
                            return (
                              <TableRow key={`${domain.id}:${rec.purpose}`} data-testid={`mail-hosted-dns-row-${rec.purpose}`}>
                                <TableCell className="align-top font-medium uppercase">
                                  <div>{rec.purpose}</div>
                                  {rec.priority !== null && (
                                    <div className="text-xs font-normal text-muted-foreground">
                                      {t('priorityTag', { priority: String(rec.priority) })}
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
                                    onCopied={() => toast(t('copySuccessToast'))}
                                    onCopyError={() => toast(t('copyErrorToast'), 'error')}
                                  />
                                </TableCell>
                                <TableCell className="min-w-64 align-top">
                                  <CopyField
                                    value={rec.value}
                                    copyLabel={t('copyLabel')}
                                    copiedLabel={t('copiedLabel')}
                                    inputAriaLabel={`${rec.purpose.toUpperCase()} ${t('dnsColumns.value')}`}
                                    onCopied={() => toast(t('copySuccessToast'))}
                                    onCopyError={() => toast(t('copyErrorToast'), 'error')}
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
                  <NativeSelect
                    id="mail-hosted-select-domain"
                    value={selectedDomain?.id ?? ''}
                    onChange={(e) => setSelectedDomainId(e.target.value)}
                    className="w-full"
                    data-testid="mail-hosted-select-domain"
                  >
                    {verifiedDomains.map((d) => (
                      <NativeSelectOption key={d.id} value={d.id}>
                        @{d.domain}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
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
                const hasOtherActiveTarget = activeMailboxes.some((candidate) => candidate.id !== mb.id);
                const transferTargets = isTransferOpen
                  ? activeMailboxes.filter((candidate) => candidate.id !== mb.id)
                  : [];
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
                          {quotaDisplayGb !== null && (
                            <span>{t('quotaSummary', { gb: String(quotaDisplayGb) })}</span>
                          )}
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

                        {hasOtherActiveTarget && mb.status !== 'disconnected' && (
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
                            onClick={() => {
                              void submitAliases(mb);
                            }}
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
                            <NativeSelect
                              id={`transfer-target-${mb.id}`}
                              value={transferTargetId}
                              onChange={(e) => setTransferTargetId(e.target.value)}
                              className="w-full"
                              data-testid="mail-hosted-transfer-target-select"
                            >
                              <NativeSelectOption value="">{t('transferTargetPlaceholder')}</NativeSelectOption>
                              {transferTargets.map((candidate) => (
                                <NativeSelectOption key={candidate.id} value={candidate.id}>
                                  {candidate.emailAddress} ({candidate.displayName})
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>

                          <div className="space-y-1.5">
                            <Label htmlFor={`transfer-mode-${mb.id}`}>{t('transferModeLabel')}</Label>
                            <NativeSelect
                              id={`transfer-mode-${mb.id}`}
                              value={transferMode}
                              onChange={(e) => setTransferMode(e.target.value as MailHostedTransferMode)}
                              className="w-full"
                              data-testid="mail-hosted-transfer-mode-select"
                            >
                              <NativeSelectOption value="alias_and_suspend">{t('transferModes.alias_and_suspend')}</NativeSelectOption>
                              {provider !== 'stalwart' && (
                                <NativeSelectOption value="reassign_owner">{t('transferModes.reassign_owner')}</NativeSelectOption>
                              )}
                            </NativeSelect>
                          </div>
                        </div>

                        {members.length > 0 && (
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                              <Label htmlFor={`transfer-departing-${mb.id}`}>{t('transferDepartingMemberLabel')}</Label>
                              <NativeSelect
                                id={`transfer-departing-${mb.id}`}
                                value={transferDepartingUserId}
                                onChange={(e) => {
                                  const nextDeparting = e.target.value;
                                  setTransferDepartingUserId(nextDeparting);
                                  if (nextDeparting && nextDeparting === transferTargetManagerUserId) {
                                    setTransferTargetManagerUserId('');
                                  }
                                }}
                                className="w-full"
                                data-testid="mail-hosted-transfer-departing-select"
                              >
                                <NativeSelectOption value="">{t('transferMemberNone')}</NativeSelectOption>
                                {members.map((member) => (
                                  <NativeSelectOption key={member.userId} value={member.userId}>
                                    {member.displayName ? `${member.displayName} (${member.email})` : member.email}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>

                            <div className="space-y-1.5">
                              <Label htmlFor={`transfer-manager-${mb.id}`}>{t('transferTargetManagerLabel')}</Label>
                              <NativeSelect
                                id={`transfer-manager-${mb.id}`}
                                value={transferTargetManagerUserId}
                                onChange={(e) => setTransferTargetManagerUserId(e.target.value)}
                                className="w-full"
                                data-testid="mail-hosted-transfer-manager-select"
                              >
                                <NativeSelectOption value="">{t('transferMemberNone')}</NativeSelectOption>
                                {eligibleManagerMembers
                                  .filter((member) => member.userId !== transferDepartingUserId)
                                  .map((member) => (
                                    <NativeSelectOption key={member.userId} value={member.userId}>
                                      {member.displayName ? `${member.displayName} (${member.email})` : member.email}
                                    </NativeSelectOption>
                                  ))}
                              </NativeSelect>
                            </div>
                          </div>
                        )}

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
                              void (async () => {
                                try {
                                  await onTransferMailbox?.({
                                    sourceMailboxId: mb.id,
                                    targetMailboxId: selectedTransferTarget.id,
                                    mode: transferMode,
                                    suspendSource: transferSuspendSource,
                                    addSourceAsAlias: transferAddAlias,
                                    ...(transferDepartingUserId ? { departingUserId: transferDepartingUserId } : {}),
                                    ...(transferTargetManagerUserId
                                      ? { targetManagerUserId: transferTargetManagerUserId }
                                      : {}),
                                  });
                                  setTransferSourceId(null);
                                } catch (err) {
                                  // Close only when MFA step-up takes over; keep draft selections on other errors.
                                  if (isStepUpRequired(err)) {
                                    setTransferSourceId(null);
                                  }
                                }
                              })();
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

export function MailHostedDomainsCard({
  slug,
  role,
  members = [],
}: {
  slug: string;
  role: string | null | undefined;
  members?: readonly HostedMailOrgMember[];
}) {
  const t = useTranslations('mailHosted');
  const canManage = canManageHostedMail(role);
  const [liveChecks, setLiveChecks] = useState<Record<string, StoredLiveCheck>>({});
  const [liveAnnouncement, setLiveAnnouncement] = useState<string | null>(null);
  const [pendingTransfer, setPendingTransfer] = useState<HostedMailboxTransferDraft | null>(null);
  const [registerSuccessVersion, setRegisterSuccessVersion] = useState(0);
  const [createSuccessVersion, setCreateSuccessVersion] = useState(0);

  const domainsQuery = useQuery<MailHostedDomainListResult>({
    queryKey: ['mailHosted', 'domains', slug],
    queryFn: () => client.mailHosted.listDomains({}),
    enabled: canManage,
    // Bounded polling while a recently requested DNS check is waiting for the 1-minute worker sweep.
    refetchInterval: (query) => {
      const list = query.state.data?.domains ?? [];
      const now = Date.now();
      const awaitingWorker = list.some((d) => {
        if (!d.checkRequestedAt) return false;
        const requestedMs = Date.parse(d.checkRequestedAt);
        const checkedMs = d.checkedAt ? Date.parse(d.checkedAt) : 0;
        return requestedMs > checkedMs && now - requestedMs < PENDING_POLL_WINDOW_MS;
      });
      return awaitingWorker ? PENDING_POLL_INTERVAL_MS : false;
    },
  });

  const mailboxesQuery = useQuery<MailHostedMailboxListResult>({
    queryKey: ['mailHosted', 'mailboxes', slug],
    queryFn: () => client.mailHosted.listMailboxes({ includeDisconnected: false, limit: 200 }),
    enabled: canManage,
  });

  // Drop stale liveCheck previews once the authoritative worker check has completed newer than the preview.
  const activeLiveChecks = useMemo(() => {
    const out: Record<string, NonNullable<MailHostedDomainVerifyResult['liveCheck']>> = {};
    for (const domain of domainsQuery.data?.domains ?? []) {
      const stored = liveChecks[domain.id];
      if (!stored) continue;
      const authoritativeCheckedMs = domain.checkedAt ? Date.parse(domain.checkedAt) : 0;
      if (authoritativeCheckedMs < stored.checkedAtMs) {
        out[domain.id] = stored.check;
      }
    }
    return out;
  }, [domainsQuery.data?.domains, liveChecks]);

  function invalidateAll() {
    void queryClient.invalidateQueries({ queryKey: ['mailHosted', 'domains', slug] });
    void queryClient.invalidateQueries({ queryKey: ['mailHosted', 'mailboxes', slug] });
  }

  const registerMutation = useMutation({
    mutationFn: (input: { domain: string; mxTarget?: string | undefined; spfInclude?: string | undefined }) =>
      client.mailHosted.registerDomain(input),
    onSuccess: (created) => {
      setRegisterSuccessVersion((v) => v + 1);
      const msg = t('registeredToast', { domain: created.domain });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const verifyMutation = useMutation({
    mutationFn: (domain: MailHostedDomainView) => client.mailHosted.verifyDomain({ id: domain.id }),
    onSuccess: (result) => {
      if (result.liveCheck) {
        setLiveChecks((prev) => ({
          ...prev,
          [result.id]: { checkedAtMs: Date.now(), check: result.liveCheck! },
        }));
      }
      const msg = t('verifyQueuedToast', { domain: result.domain });
      toast(msg);
      setLiveAnnouncement(
        result.liveCheck
          ? result.liveCheck.allVerified
            ? t('verifyLiveAllOk')
            : t('verifyLivePending')
          : msg,
      );
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const removeMutation = useMutation({
    mutationFn: (domain: MailHostedDomainView) => client.mailHosted.removeDomain({ id: domain.id }),
    onSuccess: (_, domain) => {
      const msg = t('removedDomainToast', { domain: domain.domain });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const createMailboxMutation = useMutation({
    mutationFn: (input: {
      hostedDomainId: string;
      localPart: string;
      displayName: string;
      quotaBytes?: number | undefined;
      initialPassword?: string | undefined;
    }) => client.mailHosted.createMailbox({ ...input, memberRole: 'manager' }),
    onSuccess: (created) => {
      setCreateSuccessVersion((v) => v + 1);
      const msg = t('createdMailboxToast', { address: created.emailAddress });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const aliasMutation = useMutation({
    mutationFn: ({ mailbox, aliases }: { mailbox: MailHostedMailboxView; aliases: string[] }) =>
      client.mailHosted.setAliases({ mailboxId: mailbox.id, aliases, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('aliasesUpdatedToast', { address: updated.emailAddress });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const suspendMutation = useMutation({
    mutationFn: (mailbox: MailHostedMailboxView) =>
      client.mailHosted.suspendMailbox({ mailboxId: mailbox.id, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('suspendedToast', { address: updated.emailAddress });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const resumeMutation = useMutation({
    mutationFn: (mailbox: MailHostedMailboxView) =>
      client.mailHosted.resumeMailbox({ mailboxId: mailbox.id, operatorManaged: false }),
    onSuccess: (updated) => {
      const msg = t('resumedToast', { address: updated.emailAddress });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const transferMutation = useMutation({
    mutationFn: (input: HostedMailboxTransferDraft) =>
      client.mailHosted.transferMailbox({ ...input, operatorManaged: false }),
    onSuccess: (res) => {
      setPendingTransfer(null);
      const msg = res.operatorManaged
        ? t('transferredOperatorToast', { source: res.sourceAddress, target: res.targetAddress })
        : t('transferredToast', { source: res.sourceAddress, target: res.targetAddress });
      toast(msg);
      setLiveAnnouncement(msg);
      invalidateAll();
    },
    onError: (err, variables) => {
      if (isStepUpRequired(err)) {
        setPendingTransfer(variables);
        return;
      }
      toast(errorMessage(err), 'error');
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
      members={members}
      loading={domainsQuery.isLoading || mailboxesQuery.isLoading}
      error={domainsQuery.error ?? mailboxesQuery.error}
      busyAction={busyAction}
      liveChecksByDomainId={activeLiveChecks}
      liveAnnouncement={liveAnnouncement}
      stepUpRequired={pendingTransfer !== null}
      registerSuccessVersion={registerSuccessVersion}
      createSuccessVersion={createSuccessVersion}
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
      onSetAliases={(mailbox, aliases) => aliasMutation.mutateAsync({ mailbox, aliases })}
      onSuspendMailbox={(mailbox) => suspendMutation.mutate(mailbox)}
      onResumeMailbox={(mailbox) => resumeMutation.mutate(mailbox)}
      onTransferMailbox={(input) => transferMutation.mutateAsync(input)}
    />
  );
}
