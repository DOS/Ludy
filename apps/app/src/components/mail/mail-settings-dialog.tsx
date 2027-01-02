// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox connection, settings, shared-mailbox member management, and company-domain slot dialog for Ludy Mail (#13558).
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type {
  MailMailboxMemberView,
  MailMailboxScope,
  MailMailboxView,
  MailMemberRole,
  MailOAuthProvider,
  MailProviderStatusView,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Separator } from '@ludy/ui/components/separator';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { rememberOAuthAttempt } from '../../lib/oauth.ts';
import {
  MailboxPreferencesForm,
  canEditMailboxPreferences,
  isCurrentMailboxEditSession,
  type MailboxEditSession,
} from './mail-mailbox-preferences.tsx';
import { canDisconnectMailbox } from './mail-mappers.ts';
import { MailboxReconnectForm, canReconnectMailbox, reconnectHelpKey } from './mail-reconnect.tsx';
import { MAIL_SERVER_PRESETS, resolveMailServerForm, type MailServerPresetId } from './mail-server-presets.ts';
import { MAIL_ACCOUNT_STATUS_LABELS } from './mail-utils.ts';

export type MailSettingsTab = 'connect' | 'mailboxes' | 'domains';

export interface OrgMemberOption {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
}

export interface MailSettingsDialogProps {
  open: boolean;
  initialTab?: MailSettingsTab | undefined;
  /** Opens the reconnect form of this mailbox on the mailboxes tab. */
  initialReconnectId?: string | undefined;
  slug: string;
  mailboxes: MailMailboxView[];
  providerStatus: MailProviderStatusView | null;
  providerStatusLoading?: boolean | undefined;
  providerStatusError?: boolean | undefined;
  onRetryProviderStatus?: (() => void) | undefined;
  orgMembers: readonly OrgMemberOption[];
  canManageShared: boolean;
  canConnect: boolean;
  defaultEmail?: string | undefined;
  defaultDisplayName?: string | undefined;
  hostedDomainsSlot?: ReactNode | undefined;
  onOpenChange: (open: boolean) => void;
  onMailboxConnected?: ((mailbox: MailMailboxView) => void) | undefined;
  onMailboxDisconnected?: ((mailboxId: string) => void) | undefined;
  onStatusAnnouncement?: ((message: string) => void) | undefined;
}

const MAIL_OAUTH_SCOPE_KEY = 'ludy.mail.oauth.scope.';

export function rememberMailOAuthScope(state: string, scope: MailMailboxScope): void {
  try {
    sessionStorage.setItem(MAIL_OAUTH_SCOPE_KEY + state, scope);
  } catch {
    // Ignore private-mode storage errors.
  }
}

export function takeMailOAuthScope(state: string): MailMailboxScope {
  try {
    const raw = sessionStorage.getItem(MAIL_OAUTH_SCOPE_KEY + state);
    sessionStorage.removeItem(MAIL_OAUTH_SCOPE_KEY + state);
    return raw === 'shared' ? 'shared' : 'private';
  } catch {
    return 'private';
  }
}

function SharedMailboxMembersSection({
  mailbox,
  orgMembers,
  onStatusAnnouncement,
}: {
  mailbox: MailMailboxView;
  orgMembers: readonly OrgMemberOption[];
  onStatusAnnouncement?: ((message: string) => void) | undefined;
}) {
  const t = useTranslations('ludyMail');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [selectedRole, setSelectedRole] = useState<MailMemberRole>('sender');
  const [feedback, setFeedback] = useState<string | null>(null);
  const memberSelectId = useId();
  const roleSelectId = useId();

  const membersQuery = useQuery({
    ...orpc.mail.mailboxMembers.queryOptions({ input: { mailboxId: mailbox.id } }),
    staleTime: 15_000,
  });

  const setMemberMutation = useMutation({
    mutationFn: () =>
      client.mail.mailboxMemberSet({
        mailboxId: mailbox.id,
        userId: selectedUserId,
        role: selectedRole,
      }),
    onSuccess: () => {
      setSelectedUserId('');
      setFeedback(t('memberUpdated'));
      onStatusAnnouncement?.(t('memberUpdated'));
      void queryClient.invalidateQueries({
        queryKey: orpc.mail.mailboxMembers.queryKey({ input: { mailboxId: mailbox.id } }),
      });
    },
  });

  const removeMemberMutation = useMutation({
    mutationFn: (userId: string) =>
      client.mail.mailboxMemberRemove({
        mailboxId: mailbox.id,
        userId,
      }),
    onSuccess: () => {
      setFeedback(t('memberRemoved'));
      onStatusAnnouncement?.(t('memberRemoved'));
      void queryClient.invalidateQueries({
        queryKey: orpc.mail.mailboxMembers.queryKey({ input: { mailboxId: mailbox.id } }),
      });
    },
  });

  const members: MailMailboxMemberView[] = membersQuery.data ?? [];

  return (
    <div
      className="mt-3 space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
      data-testid={`mail-shared-members-${mailbox.id}`}
    >
      <div className="text-xs font-medium text-foreground">{t('membersTitle')}</div>

      {members.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('membersEmpty')}</p>
      ) : (
        <ul className="space-y-1.5">
          {members.map((member) => (
            <li
              key={member.id}
              data-testid={`mail-shared-member-row-${member.userId}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground">
                  {member.name || member.email || member.userId}
                </div>
                {member.email && member.name && (
                  <div className="truncate text-muted-foreground">{member.email}</div>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <Badge variant="outline">
                  {member.role === 'manager'
                    ? t('memberRoleManager')
                    : member.role === 'sender'
                      ? t('memberRoleSender')
                      : t('memberRoleViewer')}
                </Badge>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={removeMemberMutation.isPending}
                  onClick={() => removeMemberMutation.mutate(member.userId)}
                  data-testid={`mail-shared-member-remove-${member.userId}`}
                  className="max-md:min-h-11"
                >
                  {t('memberRemoveBtn')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto_auto]">
        <div className="flex flex-col gap-1">
          <label htmlFor={memberSelectId} className="sr-only">
            {t('memberSelectLabel')}
          </label>
          <NativeSelect
            id={memberSelectId}
            size="sm"
            value={selectedUserId}
            onChange={(e) => setSelectedUserId(e.target.value)}
            data-testid={`mail-shared-member-select-${mailbox.id}`}
          >
            <NativeSelectOption value="">{t('memberSelectPlaceholder')}</NativeSelectOption>
            {orgMembers.map((m) => (
              <NativeSelectOption key={m.userId} value={m.userId}>
                {m.displayName ? `${m.displayName} (${m.email})` : m.email}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor={roleSelectId} className="sr-only">
            {t('memberRoleLabel')}
          </label>
          <NativeSelect
            id={roleSelectId}
            size="sm"
            value={selectedRole}
            onChange={(e) => setSelectedRole(e.target.value as MailMemberRole)}
            data-testid={`mail-shared-member-role-${mailbox.id}`}
          >
            <NativeSelectOption value="manager">{t('memberRoleManager')}</NativeSelectOption>
            <NativeSelectOption value="sender">{t('memberRoleSender')}</NativeSelectOption>
            <NativeSelectOption value="viewer">{t('memberRoleViewer')}</NativeSelectOption>
          </NativeSelect>
        </div>

        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!selectedUserId || setMemberMutation.isPending}
          loading={setMemberMutation.isPending}
          onClick={() => setMemberMutation.mutate()}
          data-testid={`mail-shared-member-add-${mailbox.id}`}
          className="max-md:min-h-11"
        >
          {t('memberAddBtn')}
        </Button>
      </div>

      {feedback && <p className="text-xs text-muted-foreground">{feedback}</p>}
      {(setMemberMutation.error || removeMemberMutation.error) && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(setMemberMutation.error ?? removeMemberMutation.error)}
        </p>
      )}
    </div>
  );
}

export function MailOAuthConnectButtons({
  providerStatus,
  providerStatusLoading,
  providerStatusError,
  onRetryProviderStatus,
  canManageShared,
  pending,
  onStartOAuth,
}: {
  providerStatus: MailProviderStatusView | null;
  providerStatusLoading?: boolean | undefined;
  providerStatusError?: boolean | undefined;
  onRetryProviderStatus?: (() => void) | undefined;
  canManageShared: boolean;
  pending: boolean;
  onStartOAuth: (provider: MailOAuthProvider) => void;
}) {
  const t = useTranslations('ludyMail');
  const isChecking = Boolean(providerStatusLoading) || (providerStatus === null && !providerStatusError);
  const isLoadError = !isChecking && Boolean(providerStatusError) && providerStatus === null;
  const items: ReadonlyArray<{
    provider: MailOAuthProvider;
    configured: boolean;
    label: string;
    testId: string;
  }> = [
    {
      provider: 'gmail',
      configured: Boolean(providerStatus?.gmailConfigured),
      label: t('connectGmail'),
      testId: 'mail-connect-gmail-btn',
    },
    {
      provider: 'outlook',
      configured: Boolean(providerStatus?.outlookConfigured),
      label: t('connectOutlook'),
      testId: 'mail-connect-outlook-btn',
    },
  ];
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {items.map((item) => {
          const statusBadge = isChecking
            ? { label: t('providerStatusChecking'), variant: 'secondary' as const }
            : !isLoadError && providerStatus !== null && !item.configured
              ? { label: t('providerNotConfigured'), variant: 'outline' as const }
              : null;
          const enabled = !isChecking && !isLoadError && providerStatus !== null && item.configured;
          return (
            <Button
              key={item.provider}
              type="button"
              variant="outline"
              disabled={!canManageShared || !enabled || pending}
              aria-busy={isChecking || undefined}
              onClick={() => onStartOAuth(item.provider)}
              data-testid={item.testId}
              className="h-auto min-h-9 w-full min-w-0 flex-col items-start justify-center gap-1 py-2 text-left whitespace-normal max-md:min-h-11"
            >
              <span className="leading-snug">{item.label}</span>
              {statusBadge && (
                <Badge
                  variant={statusBadge.variant}
                  className="h-auto max-w-full shrink whitespace-normal text-left leading-tight"
                >
                  {statusBadge.label}
                </Badge>
              )}
            </Button>
          );
        })}
      </div>
      {isLoadError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="mail-oauth-provider-status-error"
        >
          <span>{t('providerStatusLoadError')}</span>
          {onRetryProviderStatus && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={onRetryProviderStatus}
              data-testid="mail-oauth-provider-status-retry"
              className="max-md:min-h-11"
            >
              {t('providerStatusRetry')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function MailSettingsDialog({
  open,
  initialTab = 'connect',
  initialReconnectId,
  slug,
  mailboxes,
  providerStatus,
  providerStatusLoading,
  providerStatusError,
  onRetryProviderStatus,
  orgMembers,
  canManageShared,
  canConnect,
  defaultEmail = '',
  defaultDisplayName = '',
  hostedDomainsSlot,
  onOpenChange,
  onMailboxConnected,
  onMailboxDisconnected,
  onStatusAnnouncement,
}: MailSettingsDialogProps) {
  const t = useTranslations('ludyMail');
  const [tab, setTab] = useState<MailSettingsTab>(initialTab);
  const [scope, setScope] = useState<MailMailboxScope>('private');

  // Sandbox connect state
  const [sandboxEmail, setSandboxEmail] = useState(defaultEmail || 'demo@sandbox.ludy.local');
  const [sandboxName, setSandboxName] = useState(defaultDisplayName || 'Hộp thư mẫu');
  const [sandboxSeedDemo, setSandboxSeedDemo] = useState(true);

  // Custom IMAP/SMTP connect state
  const [imapEmail, setImapEmail] = useState(defaultEmail);
  const [imapDisplayName, setImapDisplayName] = useState(defaultDisplayName);
  // null until the person edits the field: it then follows the address and the provider (#14009).
  const [serverPresetId, setServerPresetId] = useState<MailServerPresetId | null>(null);
  const [imapHostEdit, setImapHost] = useState<string | null>(null);
  const [smtpHostEdit, setSmtpHost] = useState<string | null>(null);
  const [smtpPortEdit, setSmtpPort] = useState<465 | 587 | null>(null);
  const [imapUsernameEdit, setImapUsername] = useState<string | null>(null);
  const {
    preset: serverPreset,
    imapHost,
    smtpHost,
    smtpPort,
    username: imapUsername,
    passwordAccepted,
  } = resolveMailServerForm({
    email: imapEmail,
    presetId: serverPresetId,
    imapHost: imapHostEdit,
    smtpHost: smtpHostEdit,
    smtpPort: smtpPortEdit,
    username: imapUsernameEdit,
  });
  const [imapPassword, setImapPassword] = useState('');
  const [signatureMarkdown, setSignatureMarkdown] = useState('');
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [reconnectId, setReconnectId] = useState<string | null>(null);
  const reconnectButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [editSession, setEditSession] = useState<MailboxEditSession | null>(null);
  const editSessionRef = useRef(editSession);
  editSessionRef.current = editSession;
  const editSessionSeqRef = useRef(0);
  const [savedId, setSavedId] = useState<string | null>(null);
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const [oauthRedirectError, setOauthRedirectError] = useState<string | null>(null);

  const scopeFieldId = useId();
  const sandboxEmailId = useId();
  const sandboxNameId = useId();
  const imapEmailId = useId();
  const imapNameId = useId();
  const serverPresetFieldId = useId();
  const serverHintId = useId();
  const imapHostId = useId();
  const smtpHostId = useId();
  const smtpPortId = useId();
  const imapUserId = useId();
  const imapPassId = useId();
  const sigId = useId();

  const effectiveScope: MailMailboxScope = canManageShared ? scope : 'private';

  const startOAuthMutation = useMutation({
    mutationFn: (input: { provider: MailOAuthProvider; scope: MailMailboxScope; mailboxId?: string }) =>
      client.mail.mailboxStartOAuth(input),
    onSuccess: (res, { scope: startedScope }) => {
      try {
        const parsed = new URL(res.authorizeUrl);
        if (parsed.protocol !== 'https:') {
          setOauthRedirectError(t('oauthError'));
          return;
        }
      } catch {
        setOauthRedirectError(t('oauthError'));
        return;
      }
      setOauthRedirectError(null);
      rememberOAuthAttempt(res.state, slug);
      rememberMailOAuthScope(res.state, startedScope);
      window.location.assign(res.authorizeUrl);
    },
  });

  const connectSandboxMutation = useMutation({
    mutationFn: () =>
      client.mail.mailboxConnectSandbox({
        scope: effectiveScope,
        emailAddress: sandboxEmail.trim(),
        displayName: sandboxName.trim() || sandboxEmail.trim(),
        seedDemoThread: sandboxSeedDemo,
      }),
    onSuccess: (mailbox) => {
      void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
      onMailboxConnected?.(mailbox);
      onOpenChange(false);
    },
  });

  const connectImapMutation = useMutation({
    mutationFn: () =>
      client.mail.mailboxConnectImap({
        scope: effectiveScope,
        emailAddress: imapEmail.trim(),
        displayName: imapDisplayName.trim() || imapEmail.trim(),
        imapHost: imapHost.trim(),
        imapPort: 993,
        smtpHost: smtpHost.trim(),
        smtpPort,
        username: imapUsername.trim() || imapEmail.trim(),
        password: imapPassword,
        ...(signatureMarkdown.trim() ? { signatureMarkdown: signatureMarkdown.trim() } : {}),
      }),
    onSuccess: (mailbox) => {
      setImapPassword('');
      void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
      onMailboxConnected?.(mailbox);
      onOpenChange(false);
    },
  });

  const disconnectMutation = useMutation({
    mutationFn: (mailboxId: string) => client.mail.mailboxDisconnect({ mailboxId }),
    onSuccess: (_, mailboxId) => {
      setDisconnectingId(null);
      onStatusAnnouncement?.(t('disconnectSuccess'));
      void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
      onMailboxDisconnected?.(mailboxId);
    },
  });

  // Closing the form puts the keyboard back on the button that opened it.
  // Each open gets a monotonic token so an earlier in-flight save cannot close a reopened form for the same mailbox.
  const closePreferences = (mailboxId: string, token: number, saved: boolean) => {
    const active = editSessionRef.current;
    const matchesCurrent = isCurrentMailboxEditSession(active, mailboxId, token);
    if (saved) {
      onStatusAnnouncement?.(t('prefsSaved'));
      if (matchesCurrent || active?.mailboxId !== mailboxId) {
        setSavedId(mailboxId);
      }
    } else if (matchesCurrent) {
      setSavedId(null);
    }
    if (!matchesCurrent) return;
    setEditSession(null);
    editButtonRefs.current.get(mailboxId)?.focus();
  };

  const handleSandboxSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!sandboxEmail.trim() || connectSandboxMutation.isPending) return;
    connectSandboxMutation.mutate();
  };

  const handleImapSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!passwordAccepted) return;
    if (!imapEmail.trim() || !imapHost.trim() || !smtpHost.trim() || !imapPassword || connectImapMutation.isPending) {
      return;
    }
    connectImapMutation.mutate();
  };

  useEffect(() => {
    if (!open) {
      setEditSession(null);
      setReconnectId(null);
      return;
    }
    setTab(initialTab);
    setReconnectId(initialReconnectId ?? null);
    setDisconnectingId(null);
    setEditSession(null);
    setSavedId(null);
    setOauthRedirectError(null);
    startOAuthMutation.reset();
    connectSandboxMutation.reset();
    connectImapMutation.reset();
    disconnectMutation.reset();
  }, [initialReconnectId, initialTab, open]);

  useEffect(() => {
    if (defaultEmail) {
      setSandboxEmail((prev) => (prev === '' || prev === 'demo@sandbox.ludy.local' ? defaultEmail : prev));
      setImapEmail((prev) => (prev === '' ? defaultEmail : prev));
    }
    if (defaultDisplayName) {
      setSandboxName((prev) => (prev === '' || prev === 'Hộp thư mẫu' ? defaultDisplayName : prev));
      setImapDisplayName((prev) => (prev === '' ? defaultDisplayName : prev));
    }
  }, [defaultDisplayName, defaultEmail]);

  const activeError =
    oauthRedirectError ??
    startOAuthMutation.error ??
    connectSandboxMutation.error ??
    connectImapMutation.error ??
    disconnectMutation.error;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('settingsClose')}
        className={cn(tab === 'domains' ? 'sm:max-w-4xl' : 'sm:max-w-2xl')}
        data-testid="mail-settings-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('settingsTitle')}</DialogTitle>
          <DialogDescription>{t('emptyDescription')}</DialogDescription>
        </DialogHeader>

        <div
          role="tablist"
          aria-label={t('settingsTitle')}
          className="flex flex-wrap gap-1 border-b border-border pb-2"
        >
          {(
            [
              { id: 'connect', label: t('settingsTabConnect') },
              { id: 'mailboxes', label: t('settingsTabMailboxes') },
              { id: 'domains', label: t('settingsTabDomains') },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            return (
              <Button
                key={item.id}
                type="button"
                role="tab"
                size="sm"
                aria-selected={active}
                variant={active ? 'secondary' : 'ghost'}
                onClick={() => {
                  setTab(item.id);
                  setEditSession(null);
                  setReconnectId(null);
                }}
                data-testid={`mail-settings-tab-${item.id}`}
                className="max-md:min-h-11"
              >
                {item.label}
              </Button>
            );
          })}
        </div>

        {activeError && (
          <Alert variant="destructive" data-testid="mail-settings-error">
            <AlertDescription>
              {typeof activeError === 'string' ? activeError : errorMessage(activeError)}
            </AlertDescription>
          </Alert>
        )}

        {tab === 'connect' && (
          <div className="space-y-5" data-testid="mail-settings-connect-panel">
            {!canConnect ? (
              <p className="text-sm text-muted-foreground">{t('emptyViewerNote')}</p>
            ) : (
              <>
                {canManageShared && (
                  <div className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
                    <label htmlFor={scopeFieldId} className="text-xs font-medium text-foreground">
                      {t('scopeLabel')}
                    </label>
                    <NativeSelect
                      id={scopeFieldId}
                      size="sm"
                      value={effectiveScope}
                      onChange={(e) => setScope(e.target.value as MailMailboxScope)}
                      data-testid="mail-connect-scope-select"
                    >
                      <NativeSelectOption value="private">{t('scopePrivate')}</NativeSelectOption>
                      <NativeSelectOption value="shared">{t('scopeShared')}</NativeSelectOption>
                    </NativeSelect>
                    <p className="text-xs text-muted-foreground">
                      {effectiveScope === 'shared' ? t('scopeSharedHint') : t('scopePrivateHint')}
                    </p>
                  </div>
                )}

                {providerStatus?.sandboxAvailable && (
                  <form
                    onSubmit={handleSandboxSubmit}
                    className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3.5"
                    data-testid="mail-connect-sandbox-form"
                  >
                    <div className="space-y-0.5">
                      <h3 className="text-sm font-semibold text-foreground">{t('sandboxSectionTitle')}</h3>
                      <p className="text-xs text-muted-foreground">{t('sandboxSectionHint')}</p>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <label htmlFor={sandboxEmailId} className="text-xs font-medium text-foreground">
                          {t('emailAddressLabel')}
                        </label>
                        <Input
                          id={sandboxEmailId}
                          type="email"
                          required
                          value={sandboxEmail}
                          onChange={(e) => setSandboxEmail(e.target.value)}
                          placeholder="demo@sandbox.ludy.local"
                          data-testid="mail-connect-sandbox-email"
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor={sandboxNameId} className="text-xs font-medium text-foreground">
                          {t('displayNameLabel')}
                        </label>
                        <Input
                          id={sandboxNameId}
                          type="text"
                          required
                          value={sandboxName}
                          onChange={(e) => setSandboxName(e.target.value)}
                          placeholder={t('displayNamePlaceholder')}
                          data-testid="mail-connect-sandbox-name"
                        />
                      </div>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={sandboxSeedDemo}
                        onCheckedChange={(checked) => setSandboxSeedDemo(Boolean(checked))}
                        data-testid="mail-connect-sandbox-seed"
                      />
                      <span>{t('sandboxSeedDemo')}</span>
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      loading={connectSandboxMutation.isPending}
                      data-testid="mail-connect-sandbox-submit"
                      className="max-md:min-h-11"
                    >
                      {t('connectSandboxSubmit')}
                    </Button>
                  </form>
                )}

                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('oauthSectionTitle')}</h3>
                  {!canManageShared && (
                    <p className="text-xs text-muted-foreground" data-testid="mail-oauth-admin-only-hint">
                      {t('oauthAdminOnlyHint')}
                    </p>
                  )}
                  <MailOAuthConnectButtons
                    providerStatus={providerStatus}
                    providerStatusLoading={providerStatusLoading}
                    providerStatusError={providerStatusError}
                    onRetryProviderStatus={onRetryProviderStatus}
                    canManageShared={canManageShared}
                    pending={startOAuthMutation.isPending}
                    onStartOAuth={(provider) => startOAuthMutation.mutate({ provider, scope: effectiveScope })}
                  />
                </div>

                <Separator />

                <form
                  onSubmit={handleImapSubmit}
                  className="space-y-3"
                  data-testid="mail-connect-imap-form"
                >
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-foreground">{t('imapSectionTitle')}</h3>
                    <p className="text-xs text-muted-foreground">{t('imapSecurityHint')}</p>
                  </div>
                  {providerStatus && !providerStatus.imapSmtpEnabled && (
                    <p className="text-xs text-muted-foreground">{t('connectImapDisabled')}</p>
                  )}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label htmlFor={imapEmailId} className="text-xs font-medium text-foreground">
                        {t('emailAddressLabel')}
                      </label>
                      <Input
                        id={imapEmailId}
                        type="email"
                        required
                        value={imapEmail}
                        onChange={(e) => setImapEmail(e.target.value)}
                        placeholder={t('emailAddressPlaceholder')}
                        data-testid="mail-imap-email"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={imapNameId} className="text-xs font-medium text-foreground">
                        {t('displayNameLabel')}
                      </label>
                      <Input
                        id={imapNameId}
                        type="text"
                        required
                        value={imapDisplayName}
                        onChange={(e) => setImapDisplayName(e.target.value)}
                        placeholder={t('displayNamePlaceholder')}
                        data-testid="mail-imap-display-name"
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <label htmlFor={serverPresetFieldId} className="text-xs font-medium text-foreground">
                        {t('serverPresetLabel')}
                      </label>
                      <NativeSelect
                        id={serverPresetFieldId}
                        value={serverPreset.id}
                        onChange={(e) => {
                          setServerPresetId(e.target.value as MailServerPresetId);
                          setImapHost(null);
                          setSmtpHost(null);
                          setSmtpPort(null);
                        }}
                        aria-describedby={serverHintId}
                        className="w-full max-md:min-h-11"
                        data-testid="mail-imap-provider"
                      >
                        {MAIL_SERVER_PRESETS.map(({ id, label }) => (
                          <NativeSelectOption key={id} value={id}>
                            {'name' in label ? label.name : t(label.key)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <p
                        id={serverHintId}
                        role="status"
                        className="text-xs text-muted-foreground"
                        data-testid="mail-imap-provider-hint"
                      >
                        {t(
                          serverPreset.id === 'microsoft' && !(canManageShared && providerStatus?.outlookConfigured)
                            ? 'serverHintMicrosoftUnavailable'
                            : serverPreset.hintKey,
                        )}
                      </p>
                      {serverPreset.helpUrl && (
                        <a
                          href={serverPreset.helpUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center text-xs text-primary underline underline-offset-2 max-md:min-h-11"
                          data-testid="mail-imap-provider-help"
                        >
                          {t('serverHelpLink')}
                        </a>
                      )}
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={imapHostId} className="text-xs font-medium text-foreground">
                        {t('imapHostLabel')} (993)
                      </label>
                      <Input
                        id={imapHostId}
                        type="text"
                        required
                        value={imapHost}
                        onChange={(e) => setImapHost(e.target.value)}
                        placeholder={t('imapHostPlaceholder')}
                        data-testid="mail-imap-host"
                      />
                    </div>
                    <div className="grid grid-cols-[1fr_92px] gap-2">
                      <div className="space-y-1">
                        <label htmlFor={smtpHostId} className="text-xs font-medium text-foreground">
                          {t('smtpHostLabel')}
                        </label>
                        <Input
                          id={smtpHostId}
                          type="text"
                          required
                          value={smtpHost}
                          onChange={(e) => setSmtpHost(e.target.value)}
                          placeholder={t('smtpHostPlaceholder')}
                          data-testid="mail-smtp-host"
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor={smtpPortId} className="text-xs font-medium text-foreground">
                          {t('smtpPortLabel')}
                        </label>
                        <NativeSelect
                          id={smtpPortId}
                          size="sm"
                          value={String(smtpPort)}
                          onChange={(e) => setSmtpPort(e.target.value === '465' ? 465 : 587)}
                          data-testid="mail-smtp-port"
                        >
                          <NativeSelectOption value="587">587</NativeSelectOption>
                          <NativeSelectOption value="465">465</NativeSelectOption>
                        </NativeSelect>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={imapUserId} className="text-xs font-medium text-foreground">
                        {t('usernameLabel')}
                      </label>
                      <Input
                        id={imapUserId}
                        type="text"
                        required
                        value={imapUsername}
                        onChange={(e) => setImapUsername(e.target.value)}
                        placeholder={t('usernamePlaceholder')}
                        data-testid="mail-imap-username"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={imapPassId} className="text-xs font-medium text-foreground">
                        {t('passwordLabel')}
                      </label>
                      <Input
                        id={imapPassId}
                        type="password"
                        required
                        autoComplete="new-password"
                        value={imapPassword}
                        onChange={(e) => setImapPassword(e.target.value)}
                        data-testid="mail-imap-password"
                      />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={sigId} className="text-xs font-medium text-foreground">
                      {t('signatureLabel')}
                    </label>
                    <Textarea
                      id={sigId}
                      rows={2}
                      value={signatureMarkdown}
                      onChange={(e) => setSignatureMarkdown(e.target.value)}
                      placeholder={t('signaturePlaceholder')}
                      data-testid="mail-imap-signature"
                    />
                  </div>
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    disabled={!passwordAccepted || (providerStatus ? !providerStatus.imapSmtpEnabled : false)}
                    loading={connectImapMutation.isPending}
                    data-testid="mail-connect-imap-submit"
                    className="max-md:min-h-11"
                  >
                    {t('connectImapSubmit')}
                  </Button>
                </form>
              </>
            )}
          </div>
        )}

        {tab === 'mailboxes' && (
          <div className="space-y-3" data-testid="mail-settings-mailboxes-panel">
            {mailboxes.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('connectedMailboxesEmpty')}</p>
            ) : (
              <ul className="space-y-3">
                {mailboxes.map((mailbox) => {
                  const statusKey =
                    mailbox.status === 'disconnecting' ? 'disconnected' : mailbox.status;
                  const canDisconnect = canDisconnectMailbox(mailbox, canManageShared, canConnect);
                  const canEdit = canEditMailboxPreferences(mailbox, canManageShared, canConnect);
                  const editing = canEdit && editSession?.mailboxId === mailbox.id;
                  const canReconnect = canReconnectMailbox(mailbox, canManageShared, canConnect);
                  const reconnecting = canReconnect && reconnectId === mailbox.id;
                  return (
                    <li
                      key={mailbox.id}
                      data-testid={`mail-settings-mailbox-${mailbox.id}`}
                      className="rounded-xl border border-border bg-card p-3.5"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-foreground">
                              {mailbox.displayName || mailbox.emailAddress}
                            </span>
                            <Badge variant="outline">
                              {mailbox.scope === 'shared' ? t('scopeShared') : t('scopePrivate')}
                            </Badge>
                            <Badge variant="secondary">{mailbox.provider}</Badge>
                            <Badge variant={mailbox.status === 'active' ? 'success' : 'warning'}>
                              {MAIL_ACCOUNT_STATUS_LABELS[statusKey]}
                            </Badge>
                          </div>
                          <div className="truncate text-xs text-muted-foreground">
                            {mailbox.emailAddress}
                          </div>
                        </div>

                        {(canEdit || canDisconnect || canReconnect) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {canReconnect && (
                              <Button
                                ref={(node: HTMLButtonElement | null) => {
                                  if (node) reconnectButtonRefs.current.set(mailbox.id, node);
                                  else reconnectButtonRefs.current.delete(mailbox.id);
                                }}
                                type="button"
                                size="xs"
                                aria-label={t('reconnectAria', { email: mailbox.emailAddress })}
                                aria-expanded={reconnecting}
                                onClick={() => {
                                  setSavedId(null);
                                  setEditSession(null);
                                  setReconnectId(reconnecting ? null : mailbox.id);
                                }}
                                data-testid={`mail-reconnect-btn-${mailbox.id}`}
                                className="max-md:min-h-11"
                              >
                                {t('reconnectBtn')}
                              </Button>
                            )}
                            {canEdit && (
                              <Button
                                ref={(node: HTMLButtonElement | null) => {
                                  if (node) editButtonRefs.current.set(mailbox.id, node);
                                  else editButtonRefs.current.delete(mailbox.id);
                                }}
                                type="button"
                                size="xs"
                                variant="outline"
                                aria-label={t('prefsEditAria', { email: mailbox.emailAddress })}
                                aria-expanded={editing}
                                onClick={() => {
                                  setSavedId(null);
                                  setReconnectId(null);
                                  setEditSession(
                                    editing ? null : { mailboxId: mailbox.id, token: ++editSessionSeqRef.current },
                                  );
                                }}
                                data-testid={`mail-prefs-edit-${mailbox.id}`}
                                className="max-md:min-h-11"
                              >
                                {t('prefsEditBtn')}
                              </Button>
                            )}
                            {canDisconnect && (disconnectingId === mailbox.id ? (
                              <>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => setDisconnectingId(null)}
                                  className="max-md:min-h-11"
                                >
                                  {t('sendConfirmCancel')}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="destructive"
                                  loading={disconnectMutation.isPending}
                                  onClick={() => disconnectMutation.mutate(mailbox.id)}
                                  data-testid={`mail-disconnect-confirm-${mailbox.id}`}
                                  className="max-md:min-h-11"
                                >
                                  {t('disconnectBtn')}
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => setDisconnectingId(mailbox.id)}
                                data-testid={`mail-disconnect-btn-${mailbox.id}`}
                                className="max-md:min-h-11"
                              >
                                {t('disconnectBtn')}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>

                      {mailbox.status === 'needs_reauth' && !canReconnect && (
                        <p className="mt-2 text-xs text-muted-foreground">{t(reconnectHelpKey(mailbox.scope))}</p>
                      )}
                      {reconnecting && (
                        <MailboxReconnectForm
                          mailbox={mailbox}
                          providerStatus={providerStatus}
                          oauthPending={startOAuthMutation.isPending}
                          onStartOAuth={() => {
                            if (mailbox.provider !== 'gmail' && mailbox.provider !== 'outlook') return;
                            startOAuthMutation.mutate({
                              provider: mailbox.provider,
                              scope: mailbox.scope,
                              mailboxId: mailbox.id,
                            });
                          }}
                          onReconnected={() => {
                            onStatusAnnouncement?.(t('reconnectSaved'));
                            onOpenChange(false);
                          }}
                          onCancel={() => {
                            setReconnectId(null);
                            reconnectButtonRefs.current.get(mailbox.id)?.focus();
                          }}
                        />
                      )}
                      {editing && editSession && (
                        <MailboxPreferencesForm
                          key={`${mailbox.id}:${editSession.token}`}
                          mailbox={mailbox}
                          onSaved={() => closePreferences(mailbox.id, editSession.token, true)}
                          onCancel={() => closePreferences(mailbox.id, editSession.token, false)}
                        />
                      )}
                      {savedId === mailbox.id && (
                        <p role="status" className="mt-2 text-xs text-muted-foreground">
                          {t('prefsSaved')}
                        </p>
                      )}

                      {mailbox.scope === 'shared' &&
                        (canManageShared || mailbox.callerRole === 'manager') && (
                          <SharedMailboxMembersSection
                            mailbox={mailbox}
                            orgMembers={orgMembers}
                            onStatusAnnouncement={onStatusAnnouncement}
                          />
                        )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {tab === 'domains' && (
          <div className="space-y-3" data-testid="mail-settings-domains-panel">
            {hostedDomainsSlot ? (
              hostedDomainsSlot
            ) : (
              <div className={cn('space-y-3 rounded-xl border border-border bg-muted/30 p-4')}>
                <h3 className="text-sm font-semibold text-foreground">{t('domainsSlotTitle')}</h3>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('domainsSlotDescription')}
                </p>
                <Link
                  to="/$slug/settings/connections"
                  params={{ slug }}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex h-9 items-center justify-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-accent max-md:min-h-11"
                  data-testid="mail-domains-settings-link"
                >
                  {t('domainsSlotCta')}
                </Link>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
