// SPDX-License-Identifier: AGPL-3.0-only
// Vy Invite Copy Composer (#6411): generates toned VI/EN invitation subject & message drafts via orpc.sign.ai.draft_invite,
// renders tainted output inside <ProposalSurface>, and applies ONLY on explicit human Apply click (never auto-saves or auto-sends).
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_INVITE_DRAFT_TONES,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignInviteDraftTone,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { errorMessage, orpc } from '../../lib/api.ts';
import { isConfidentialAiDraftRefusal } from '../../lib/sign-expiring-links.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface VyInviteComposerProps {
  envelopeId?: string | undefined;
  signerId?: string | undefined;
  docTitle?: string | undefined;
  recipientRoleLabel?: string | undefined;
  recipientName?: string | undefined;
  hasPasscode?: boolean | undefined;
  passcodeHint?: string | null | undefined;
  disabled?: boolean | undefined;
  showReminderToggle?: boolean | undefined;
  defaultIsReminder?: boolean | undefined;
  triggerTestId?: string | undefined;
  testIdPrefix?: string | undefined;
  onApply: (draft: { subject: string; message: string }) => void;
  onDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
  initialResult?: SignInviteDraftResult | null | undefined;
}

export function VyInviteComposer({
  envelopeId,
  signerId,
  docTitle,
  recipientRoleLabel,
  recipientName,
  hasPasscode,
  passcodeHint,
  disabled = false,
  showReminderToggle = true,
  defaultIsReminder = false,
  triggerTestId = 'sign-vy-invite-btn',
  testIdPrefix = 'sign-vy-invite',
  onApply,
  onDraftOverride,
  initialResult = null,
}: VyInviteComposerProps) {
  const t = useTranslations('sign.inviteComposer');
  const tExpiring = useTranslations('sign.expiringLinks');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const [tone, setTone] = useState<SignInviteDraftTone>('formal');
  const [language, setLanguage] = useState<'vi' | 'en'>(locale);
  const [isReminder, setIsReminder] = useState(defaultIsReminder);
  const [result, setResult] = useState<SignInviteDraftResult | null>(initialResult);
  const [dismissed, setDismissed] = useState(false);

  const draftOrpc = (
    orpc as {
      sign?: {
        ai?: {
          draft_invite?: typeof orpc.sign.ai.draft_invite;
        };
      };
    } | undefined
  )?.sign?.ai?.draft_invite;

  // The server refuses HR contracts and meeting minutes (#8552): show the confidential note in place, no error toast.
  const notifyDraftError = (err: unknown) => {
    if (isConfidentialAiDraftRefusal(err)) return;
    toast(errorMessage(err), 'error');
  };

  const draftMutation = useMutation(
    onDraftOverride
      ? {
          mutationFn: onDraftOverride,
          onSuccess: (res) => {
            setResult(res);
            setDismissed(false);
          },
          onError: notifyDraftError,
        }
      : draftOrpc
        ? {
            ...draftOrpc.mutationOptions(),
            onSuccess: (res) => {
              setResult(res);
              setDismissed(false);
            },
            onError: notifyDraftError,
          }
        : {
            mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
              throw new Error('sign.ai.draft_invite unavailable');
            },
          },
  );

  const cleanDocTitle = docTitle?.trim() || undefined;
  const cleanRoleLabel = recipientRoleLabel?.trim() || undefined;
  const cleanRecipientName = recipientName?.trim() || undefined;
  const canDraft = Boolean(envelopeId || cleanDocTitle);

  const handleDraft = () => {
    if (!canDraft || disabled || draftMutation.isPending) return;
    draftMutation.mutate({
      ...(envelopeId ? { envelopeId } : {}),
      ...(signerId ? { signerId } : {}),
      ...(cleanDocTitle ? { docTitle: cleanDocTitle.slice(0, 300) } : {}),
      ...(cleanRoleLabel ? { recipientRoleLabel: cleanRoleLabel.slice(0, 120) } : {}),
      ...(cleanRecipientName ? { recipientName: cleanRecipientName.slice(0, 200) } : {}),
      ...(hasPasscode !== undefined ? { hasPasscode } : {}),
      ...(hasPasscode && passcodeHint?.trim() ? { passcodeHint: passcodeHint.trim().slice(0, 120) } : {}),
      tone,
      language,
      isReminder,
    });
  };

  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3" data-testid={`${testIdPrefix}-section`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">{t('heading')}</p>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <AiActionButton
          aiModule="sign"
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0 gap-1.5"
          disabled={disabled || !canDraft || draftMutation.isPending}
          loading={draftMutation.isPending}
          onClick={handleDraft}
          data-testid={triggerTestId}
        >
          <NavIcon name="appAi" className="text-proposal" />
          <span>{draftMutation.isPending ? t('draftingButton') : t('draftButton')}</span>
        </AiActionButton>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${idPrefix}-tone`} className="text-xs">
            {t('toneLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-tone`}
            className="min-h-11 w-full [&_select]:min-h-11"
            disabled={disabled || draftMutation.isPending}
            value={tone}
            onChange={(e) => setTone(e.target.value as SignInviteDraftTone)}
            data-testid={`${testIdPrefix}-tone-select`}
          >
            {SIGN_INVITE_DRAFT_TONES.map((toneKey) => (
              <NativeSelectOption key={toneKey} value={toneKey}>
                {t(`tones.${toneKey}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${idPrefix}-language`} className="text-xs">
            {t('languageLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-language`}
            className="min-h-11 w-full [&_select]:min-h-11"
            disabled={disabled || draftMutation.isPending}
            value={language}
            onChange={(e) => setLanguage(e.target.value === 'en' ? 'en' : 'vi')}
            data-testid={`${testIdPrefix}-language-select`}
          >
            <NativeSelectOption value="vi">{t('languages.vi')}</NativeSelectOption>
            <NativeSelectOption value="en">{t('languages.en')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      {showReminderToggle ? (
        <label
          htmlFor={`${idPrefix}-reminder`}
          className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground"
        >
          <Checkbox
            id={`${idPrefix}-reminder`}
            checked={isReminder}
            disabled={disabled || draftMutation.isPending}
            onCheckedChange={(checked) => setIsReminder(checked === true)}
            data-testid={`${testIdPrefix}-reminder-checkbox`}
          />
          <span>{t('reminderToggleLabel')}</span>
        </label>
      ) : null}

      {/* Always mounted, so a screen reader announces the confidential note when it appears (#8552). */}
      <div role="status" aria-live="polite">
        {isConfidentialAiDraftRefusal(draftMutation.error) ? (
          <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-confidential`}>
            {tExpiring('confidentialNote')}
          </p>
        ) : null}
      </div>
      {draftMutation.error && !isConfidentialAiDraftRefusal(draftMutation.error) ? (
        <ErrorText>{errorMessage(draftMutation.error)}</ErrorText>
      ) : null}

      {result && !dismissed ? (
        <ProposalSurface
          proposed
          className="space-y-2.5 p-3"
          data-testid={`${testIdPrefix}-proposal`}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('proposalTitle')}
            badgeLabel={result.ai === 'used' ? t('proposedBadge') : t(`statuses.${result.ai}`)}
            badgeVariant={result.ai === 'used' ? 'proposal' : 'secondary'}
            tag={result.ai === 'used' ? 'ai' : 'rule'}
            source={t('advisoryHint')}
          />

          {result.ai !== 'used' ? (
            <Badge variant="outline" data-testid={`${testIdPrefix}-status-badge`}>
              {t(`statusNotices.${result.ai}`)}
            </Badge>
          ) : null}

          <div className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs">
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-muted-foreground">{t('previewSubjectLabel')}</p>
              <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-subject`}>
                {result.subject}
              </p>
            </div>
            <div className="min-w-0 space-y-0.5 border-t border-border pt-2">
              <p className="font-medium text-muted-foreground">
                {result.passcodeBubble ? t('bubble1Label') : t('previewMessageLabel')}
              </p>
              <p className="whitespace-pre-line text-foreground [overflow-wrap:anywhere]" data-testid={`${testIdPrefix}-message`}>
                {result.message}
              </p>
            </div>
            {result.passcodeBubble ? (
              <div
                className="min-w-0 space-y-1 border-t border-border pt-2"
                data-testid={`${testIdPrefix}-passcode-bubble-card`}
              >
                <p className="font-medium text-muted-foreground">{t('bubble2Label')}</p>
                <p
                  className="whitespace-pre-line rounded bg-muted/40 p-2 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                  data-testid={`${testIdPrefix}-passcode-bubble`}
                >
                  {result.passcodeBubble}
                </p>
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={disabled}
              onClick={() => {
                onApply({ subject: result.subject, message: result.message });
                toast(t('appliedToast'));
              }}
              data-testid={`${testIdPrefix}-apply-btn`}
            >
              {t('applyButton')}
            </Button>
            {result.passcodeBubble ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    void navigator.clipboard?.writeText(result.message);
                    toast(t('copiedBubble1Toast'));
                  }}
                  data-testid={`${testIdPrefix}-copy-bubble1-btn`}
                >
                  {t('copyBubble1')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    if (result.passcodeBubble) {
                      void navigator.clipboard?.writeText(result.passcodeBubble);
                      toast(t('copiedBubble2Toast'));
                    }
                  }}
                  data-testid={`${testIdPrefix}-copy-bubble2-btn`}
                >
                  {t('copyBubble2')}
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
              onClick={() => setDismissed(true)}
              data-testid={`${testIdPrefix}-dismiss-btn`}
            >
              {t('dismissButton')}
            </Button>
          </div>
        </ProposalSurface>
      ) : null}
    </div>
  );
}
