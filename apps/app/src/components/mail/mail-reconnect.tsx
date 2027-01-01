// SPDX-License-Identifier: AGPL-3.0-only
// A connected mailbox whose password or sign-in expired: the notice above the email list and the form that reconnects it (#13945).
import { useId, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { MailConnectImapInput, MailMailboxView, MailProviderStatusView } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';

/**
 * Mirrors the server: `mail.mailbox.connect` for the owner of a private mailbox, `mail.mailbox.connect_shared` for an
 * org owner or admin, and a Google or Microsoft sign-in for an org owner or admin only.
 */
export function canReconnectMailbox(
  mailbox: Pick<MailMailboxView, 'scope' | 'provider' | 'callerRole' | 'status'>,
  canManageShared: boolean,
  canConnect: boolean,
): boolean {
  if (!canConnect || mailbox.status !== 'needs_reauth') return false;
  if (mailbox.scope === 'private' && mailbox.callerRole !== 'owner') return false;
  if (mailbox.provider === 'imap_smtp') return mailbox.scope === 'private' || canManageShared;
  return (mailbox.provider === 'gmail' || mailbox.provider === 'outlook') && canManageShared;
}

/** An admin can reconnect a shared mailbox, but never someone else's private one: its owner needs the role instead. */
export function reconnectHelpKey(scope: MailMailboxView['scope']): 'reconnectAskAdmin' | 'reconnectAskRole' {
  return scope === 'shared' ? 'reconnectAskAdmin' : 'reconnectAskRole';
}

/** What an IMAP/SMTP reconnect sends: the saved servers, scope and sender name, so the server finds the same mailbox. Omits username when blank so the server keeps the saved sealed username (#13946). */
export function imapReconnectInput(
  mailbox: MailMailboxView,
  login: { username: string; password: string },
): MailConnectImapInput {
  const username = login.username.trim();
  return {
    scope: mailbox.scope,
    emailAddress: mailbox.emailAddress,
    displayName: mailbox.displayName || mailbox.emailAddress,
    imapHost: mailbox.imapHost ?? '',
    imapPort: 993,
    smtpHost: mailbox.smtpHost ?? '',
    smtpPort: mailbox.smtpPort === 465 ? 465 : 587,
    ...(username ? { username } : {}),
    password: login.password,
  };
}

/** Shown while the open mailbox needs a new sign-in: the list below it looks normal but gets no new email. */
export function MailReconnectNotice({
  mailbox,
  canReconnect,
  onReconnect,
}: {
  mailbox: Pick<MailMailboxView, 'emailAddress' | 'scope' | 'status'>;
  canReconnect: boolean;
  onReconnect: () => void;
}) {
  const t = useTranslations('ludyMail');
  if (mailbox.status !== 'needs_reauth') return null;
  return (
    <Alert className="rounded-none border-x-0 border-t-0" data-testid="mail-reconnect-notice">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-foreground">
        <span className="min-w-0 break-words">
          {t('reconnectNotice', { email: mailbox.emailAddress })}
          {canReconnect ? '' : ` ${t(reconnectHelpKey(mailbox.scope))}`}
        </span>
        {canReconnect && (
          <Button
            type="button"
            size="sm"
            onClick={onReconnect}
            className="max-md:min-h-11"
            data-testid="mail-reconnect-notice-btn"
          >
            {t('reconnectBtn')}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

export function MailboxReconnectForm({
  mailbox,
  providerStatus,
  oauthPending,
  onStartOAuth,
  onReconnected,
  onCancel,
}: {
  mailbox: MailMailboxView;
  providerStatus: MailProviderStatusView | null;
  oauthPending: boolean;
  onStartOAuth: () => void;
  onReconnected: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('ludyMail');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const usernameId = useId();
  const passwordId = useId();

  const isImap = mailbox.provider === 'imap_smtp';
  const available =
    providerStatus === null ||
    (isImap
      ? providerStatus.imapSmtpEnabled
      : mailbox.provider === 'gmail'
        ? providerStatus.gmailConfigured
        : providerStatus.outlookConfigured);

  // gcTime 0: the query cache must not keep this call, and the password in it, after the form closes.
  const reconnectMutation = useMutation({
    gcTime: 0,
    mutationFn: () => client.mail.mailboxConnectImap(imapReconnectInput(mailbox, { username, password })),
    onSuccess: () => {
      // Not awaited: the refreshed list removes this form, and with it the callback that closes the dialog.
      void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
    },
  });

  const pending = reconnectMutation.isPending || oauthPending;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (pending || !available) return;
    if (!isImap) {
      onStartOAuth();
      return;
    }
    if (!password) return;
    // Per-call callback: a form closed meanwhile must not close a dialog the person opened again.
    reconnectMutation.mutate(undefined, { onSuccess: onReconnected });
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label={t('reconnectFormLabel', { email: mailbox.emailAddress })}
      className="mt-3 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
      data-testid={`mail-reconnect-form-${mailbox.id}`}
    >
      <p className="text-xs text-muted-foreground">
        {isImap
          ? t('reconnectImapHint', { imapHost: mailbox.imapHost ?? '', smtpHost: mailbox.smtpHost ?? '' })
          : t('reconnectOAuthHint', { email: mailbox.emailAddress })}
      </p>

      {isImap && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={usernameId} className="text-xs font-medium text-foreground">
              {t('usernameLabel')}
            </label>
            <Input
              id={usernameId}
              type="text"
              autoComplete="off"
              placeholder={t('reconnectUsernamePlaceholder')}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="max-md:min-h-11"
              data-testid={`mail-reconnect-username-${mailbox.id}`}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={passwordId} className="text-xs font-medium text-foreground">
              {t('passwordLabel')}
            </label>
            <Input
              id={passwordId}
              type="password"
              required
              autoFocus
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="max-md:min-h-11"
              data-testid={`mail-reconnect-password-${mailbox.id}`}
            />
          </div>
        </div>
      )}

      {!available && (
        <p className="text-xs text-muted-foreground">
          {isImap ? t('connectImapDisabled') : t('providerNotConfigured')}
        </p>
      )}
      {reconnectMutation.error && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(reconnectMutation.error)}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={onCancel}
          className="max-md:min-h-11"
          data-testid={`mail-reconnect-cancel-${mailbox.id}`}
        >
          {t('prefsCancelBtn')}
        </Button>
        <Button
          type="submit"
          size="sm"
          autoFocus={!isImap}
          disabled={!available}
          loading={pending}
          className="max-md:min-h-11"
          data-testid={`mail-reconnect-submit-${mailbox.id}`}
        >
          {isImap
            ? t('reconnectBtn')
            : t(mailbox.provider === 'gmail' ? 'reconnectGoogleBtn' : 'reconnectMicrosoftBtn')}
        </Button>
      </div>
    </form>
  );
}
