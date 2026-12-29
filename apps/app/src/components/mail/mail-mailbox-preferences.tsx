// SPDX-License-Identifier: AGPL-3.0-only
// Sender name, signature and automatic Vy triage of one connected mailbox, edited in Mail settings (#13645).
import { useId, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { MailMailboxUpdateInput, MailMailboxView } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';

const SIGNATURE_MAX = 4000;

/** Mirrors `mail.mailbox.update`: the owner of a private mailbox, or an org admin or manager of a shared one, never an org viewer. */
export function canEditMailboxPreferences(
  mailbox: Pick<MailMailboxView, 'scope' | 'callerRole' | 'status'>,
  canManageShared: boolean,
  canConnect: boolean,
): boolean {
  if (!canConnect || mailbox.status === 'disconnecting' || mailbox.status === 'disconnected') return false;
  if (mailbox.scope === 'private') return mailbox.callerRole === 'owner';
  return canManageShared || mailbox.callerRole === 'manager';
}

export interface MailboxEditSession {
  mailboxId: string;
  token: number;
}

/** True only when the active edit form is the exact open session that started an async save. */
export function isCurrentMailboxEditSession(
  active: MailboxEditSession | null,
  mailboxId: string,
  token: number,
): boolean {
  return active !== null && active.mailboxId === mailboxId && active.token === token;
}

/** Only the settings the person changed, so saving one never overwrites what a co-manager changed in another. Null when nothing changed. */
export function mailboxPreferenceChanges(
  mailbox: Pick<MailMailboxView, 'id' | 'displayName' | 'signatureMarkdown' | 'autoAiTriageEnabled'>,
  form: { displayName: string; signature: string; autoTriage: boolean },
): MailMailboxUpdateInput | null {
  const displayName = form.displayName.trim();
  const signature = form.signature.replace(/\r\n?/g, '\n');
  const currentSignature = mailbox.signatureMarkdown.replace(/\r\n?/g, '\n');
  const changes = {
    ...(displayName !== mailbox.displayName ? { displayName } : {}),
    ...(signature !== currentSignature ? { signatureMarkdown: signature } : {}),
    ...(form.autoTriage !== mailbox.autoAiTriageEnabled ? { autoAiTriageEnabled: form.autoTriage } : {}),
  };
  return Object.keys(changes).length > 0 ? { mailboxId: mailbox.id, ...changes } : null;
}

export function MailboxPreferencesForm({
  mailbox: current,
  onSaved,
  onCancel,
}: {
  mailbox: MailMailboxView;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('ludyMail');
  // What the person started from: a background refetch must not turn an untouched field into a change.
  const [mailbox] = useState(current);
  const [displayName, setDisplayName] = useState(mailbox.displayName);
  const [signature, setSignature] = useState(mailbox.signatureMarkdown);
  const [autoTriage, setAutoTriage] = useState(mailbox.autoAiTriageEnabled);
  const [nameMissing, setNameMissing] = useState(false);

  const nameId = useId();
  const signatureId = useId();
  const triageId = useId();

  const saveMutation = useMutation({
    mutationFn: (changes: MailMailboxUpdateInput) => client.mail.mailboxUpdate(changes),
    onSuccess: async () => {
      // Wait for the list, so the composer already has the new signature when the form closes.
      await queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
      onSaved();
    },
  });

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (saveMutation.isPending) return;
    if (!displayName.trim()) {
      setNameMissing(true);
      return;
    }
    const changes = mailboxPreferenceChanges(mailbox, { displayName, signature, autoTriage });
    if (!changes) {
      onCancel();
      return;
    }
    saveMutation.mutate(changes);
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label={t('prefsFormLabel', { email: mailbox.emailAddress })}
      className="mt-3 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
      data-testid={`mail-prefs-form-${mailbox.id}`}
    >
      <div className="space-y-1">
        <label htmlFor={nameId} className="text-xs font-medium text-foreground">
          {t('prefsNameLabel')}
        </label>
        <Input
          id={nameId}
          type="text"
          autoFocus
          maxLength={200}
          value={displayName}
          aria-invalid={nameMissing || undefined}
          aria-describedby={nameMissing ? `${nameId}-error` : `${nameId}-hint`}
          onChange={(e) => {
            setDisplayName(e.target.value);
            setNameMissing(false);
          }}
          className="max-md:min-h-11"
          data-testid={`mail-prefs-name-${mailbox.id}`}
        />
        {nameMissing ? (
          <p id={`${nameId}-error`} role="alert" className="text-xs text-destructive">
            {t('prefsNameRequired')}
          </p>
        ) : (
          <p id={`${nameId}-hint`} className="text-xs text-muted-foreground">
            {t('prefsNameHint')}
          </p>
        )}
      </div>

      <div className="space-y-1">
        <label htmlFor={signatureId} className="text-xs font-medium text-foreground">
          {t('prefsSignatureLabel')}
        </label>
        <Textarea
          id={signatureId}
          rows={4}
          maxLength={SIGNATURE_MAX}
          value={signature}
          placeholder={t('signaturePlaceholder')}
          aria-describedby={`${signatureId}-hint`}
          onChange={(e) => setSignature(e.target.value)}
          data-testid={`mail-prefs-signature-${mailbox.id}`}
        />
        <p id={`${signatureId}-hint`} className="text-xs text-muted-foreground">
          {t('prefsSignatureHint')}
          {mailbox.scope === 'shared' ? ` ${t('prefsSignatureSharedHint')}` : ''}
        </p>
      </div>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <label htmlFor={triageId} className="text-xs font-medium text-foreground">
            {t('prefsTriageLabel')}
          </label>
          <p id={`${triageId}-hint`} className="text-xs text-muted-foreground">
            {t('prefsTriageHint')}
          </p>
        </div>
        <Switch
          id={triageId}
          checked={autoTriage}
          onCheckedChange={setAutoTriage}
          aria-describedby={`${triageId}-hint`}
          data-testid={`mail-prefs-triage-${mailbox.id}`}
        />
      </div>

      {saveMutation.error && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage(saveMutation.error)}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={saveMutation.isPending}
          onClick={onCancel}
          className="max-md:min-h-11"
          data-testid={`mail-prefs-cancel-${mailbox.id}`}
        >
          {t('prefsCancelBtn')}
        </Button>
        <Button
          type="submit"
          size="sm"
          loading={saveMutation.isPending}
          className="max-md:min-h-11"
          data-testid={`mail-prefs-save-${mailbox.id}`}
        >
          {t('prefsSaveBtn')}
        </Button>
      </div>
    </form>
  );
}
