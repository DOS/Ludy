// SPDX-License-Identifier: AGPL-3.0-only
// Clone Contract for New Counterparty dialog preserving field layout and roles (#8070, Slice 54).
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { SIGN_MAX_SIGNERS } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage } from '../../lib/api.ts';
import {
  signApi,
  type SignFieldRecord,
  type SignSignerRecord,
} from '../../lib/sign-api.ts';
import {
  canSwapWithinSignerLimit,
  matchClonedSignerId,
  swapClonedSigner,
  validateCloneRecipients,
  type CloneRecipientValidationIssue,
  type CloneSignerOverride,
  type SignCloneFieldLike,
} from '../../lib/sign-clone-remap.ts';
import type { SignDeliveryMode } from '../../lib/sign-fields.ts';
import { ErrorText } from '../ui.tsx';
import {
  isSignerWorkspaceMemberRole,
  type SignerDirectoryOption,
} from './signer-panel.tsx';

interface CloneEnvelopeResult {
  envelopeId: string;
  swappedCount: number;
  partialWarning: boolean;
}

interface CloneEnvelopeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  envelopeTitle: string;
  canDuplicate: boolean;
  documentCount: number;
  signers: readonly SignSignerRecord[];
  fields: readonly SignFieldRecord[];
  directoryOptions?: readonly SignerDirectoryOption[] | undefined;
  onCompleted: (result: CloneEnvelopeResult) => void;
}

function buildInitialOverrides(
  signers: readonly SignSignerRecord[],
): Record<string, CloneSignerOverride> {
  const next: Record<string, CloneSignerOverride> = {};
  for (const signer of signers) {
    next[signer.id] = {
      signerId: signer.id,
      replace: false,
      name: '',
      email: '',
      phone: '',
      deliveryMode: signer.deliveryMode,
      requireEmailOtp: signer.requireEmailOtp,
    };
  }
  return next;
}

export function CloneEnvelopeDialog({
  open,
  onOpenChange,
  envelopeId,
  envelopeTitle,
  canDuplicate,
  documentCount,
  signers,
  fields,
  directoryOptions = [],
  onCompleted,
}: CloneEnvelopeDialogProps) {
  const t = useTranslations('sign.cloneDialog');
  const tRole = useTranslations('sign.signer.roles');
  const tMemberRole = useTranslations('sign.signer.directoryMemberRoles');
  const common = useTranslations('common');
  const idPrefix = useId();
  const wasOpenRef = useRef(false);

  const [newTitle, setNewTitle] = useState(() =>
    t('defaultTitle', { title: envelopeTitle }),
  );
  const [overrides, setOverrides] = useState<Record<string, CloneSignerOverride>>(() =>
    buildInitialOverrides(signers),
  );
  const [titleError, setTitleError] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly CloneRecipientValidationIssue[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const canSwap = canSwapWithinSignerLimit(signers.length, SIGN_MAX_SIGNERS);

  // Reset form ONLY on false -> true open transition so background polls never wipe user edits.
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setNewTitle(t('defaultTitle', { title: envelopeTitle }));
    setOverrides(buildInitialOverrides(signers));
    setTitleError(null);
    setIssues([]);
    setSubmitError(null);
  }, [open, envelopeTitle, signers, t]);

  const fieldCountBySigner = useMemo(() => {
    const counts = new Map<string, number>();
    for (const field of fields) {
      counts.set(field.signerId, (counts.get(field.signerId) ?? 0) + 1);
    }
    return counts;
  }, [fields]);

  const issueFor = (signerId: string, field: 'name' | 'email'): string | null => {
    const found = issues.find((item) => item.signerId === signerId && item.field === field);
    if (!found) return null;
    if (found.code === 'name_required') return t('nameRequired');
    if (found.code === 'email_required') return t('emailRequired');
    return t('emailInvalid');
  };

  const updateOverride = (
    signerId: string,
    patch: Partial<CloneSignerOverride>,
  ) => {
    setOverrides((prev) => {
      const current = prev[signerId] ?? {
        signerId,
        replace: false,
        name: '',
        email: '',
        phone: '',
        deliveryMode: 'link' as SignDeliveryMode,
        requireEmailOtp: false,
      };
      return {
        ...prev,
        [signerId]: { ...current, ...patch },
      };
    });
    setIssues((prev) =>
      prev.filter(
        (item) =>
          item.signerId !== signerId ||
          (patch.replace !== false && !(item.field in patch)),
      ),
    );
    setSubmitError(null);
  };

  const applyDirectoryPick = (signerId: string, optionKey: string) => {
    if (!optionKey) return;
    const picked = directoryOptions.find((opt) => opt.key === optionKey);
    if (!picked) return;
    updateOverride(signerId, {
      name: picked.name,
      email: picked.email ?? '',
      phone: picked.phone ?? '',
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || !canDuplicate) return;

    const trimmedTitle = newTitle.trim();
    if (!trimmedTitle) {
      setTitleError(t('newTitleRequired'));
      return;
    }
    setTitleError(null);

    const activeSwaps = canSwap
      ? signers.filter((signer) => Boolean(overrides[signer.id]?.replace))
      : [];

    if (activeSwaps.length > 0) {
      const validationIssues = validateCloneRecipients(overrides, signers);
      if (validationIssues.length > 0) {
        setIssues(validationIssues);
        return;
      }
    }

    setIssues([]);
    setSubmitError(null);
    setSubmitting(true);

    let duplicatedEnvelopeId: string | null = null;
    let swappedCount = 0;

    try {
      const dup = await signApi.duplicateEnvelope({
        envelopeId,
        title: trimmedTitle,
      });
      duplicatedEnvelopeId = dup.envelopeId;

      if (activeSwaps.length === 0) {
        onCompleted({
          envelopeId: dup.envelopeId,
          swappedCount: 0,
          partialWarning: false,
        });
        onOpenChange(false);
        return;
      }

      const cloned = await signApi.getEnvelope(dup.envelopeId);
      let currentFields: readonly SignCloneFieldLike[] = cloned.fields;
      const matchedClonedIds = new Set<string>();

      for (const origSigner of activeSwaps) {
        const override = overrides[origSigner.id];
        if (!override) continue;
        const oldClonedSignerId = matchClonedSignerId(
          signers,
          cloned.signers,
          origSigner.id,
          matchedClonedIds,
        );
        if (!oldClonedSignerId) {
          // Fail closed: an ambiguous or missing match moves no fields and the
          // caller gets the partial clone warning (#8113).
          throw new Error('CLONE_SIGNER_MATCH_FAILED');
        }
        matchedClonedIds.add(oldClonedSignerId);

        const emailTrimmed = override.email.trim();
        const phoneTrimmed = override.phone.trim();
        const dupEnvelopeId = dup.envelopeId;
        // swapClonedSigner persists the remapped fields BEFORE removing the old
        // signer (Postgres cascades field deletion) and rolls back the new signer
        // when the field write fails mid-swap (#8113).
        currentFields = await swapClonedSigner({
          api: {
            setFields: (targetId, nextFields) => signApi.setFields(targetId, nextFields),
            removeSigner: (targetId, signerId, options) =>
              signApi.removeSigner(
                targetId,
                signerId,
                options?.onlyIfNoFields ? { onlyIfNoFields: true } : undefined,
              ),
            getEnvelope: (targetId) => signApi.getEnvelope(targetId),
          },
          envelopeId: dupEnvelopeId,
          oldClonedSignerId,
          currentFields,
          addNewSigner: () =>
            signApi.addSigner({
              envelopeId: dupEnvelopeId,
              routingOrder: origSigner.routingOrder,
              signerRole: origSigner.signerRole,
              ...(origSigner.roleLabel ? { roleLabel: origSigner.roleLabel } : {}),
              name: override.name.trim(),
              ...(emailTrimmed ? { email: emailTrimmed } : {}),
              ...(phoneTrimmed ? { phone: phoneTrimmed } : {}),
              deliveryMode: override.deliveryMode,
              requireEmailOtp: Boolean(emailTrimmed) && override.requireEmailOtp,
            }),
        });
        swappedCount += 1;
      }

      onCompleted({
        envelopeId: dup.envelopeId,
        swappedCount,
        partialWarning: false,
      });
      onOpenChange(false);
    } catch (err) {
      if (duplicatedEnvelopeId) {
        onCompleted({
          envelopeId: duplicatedEnvelopeId,
          swappedCount,
          partialWarning: true,
        });
        onOpenChange(false);
        return;
      }
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-xl"
        closeLabel={common('close')}
        data-testid="sign-clone-envelope-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sign-clone-doc-count">
              {t('packetDocsCount', { count: String(Math.max(1, documentCount)) })}
            </Badge>
            <Badge variant="outline" data-testid="sign-clone-field-count">
              {t('preservedFieldsCount', { count: String(fields.length) })}
            </Badge>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>{t('newTitleLabel')}</Label>
            <Input
              id={`${idPrefix}-title`}
              value={newTitle}
              onChange={(e) => {
                setNewTitle(e.target.value);
                if (titleError) setTitleError(null);
              }}
              placeholder={t('newTitlePlaceholder')}
              maxLength={300}
              disabled={submitting}
              data-testid="sign-clone-title-input"
            />
            {titleError ? <ErrorText>{titleError}</ErrorText> : null}
          </div>

          {!canSwap ? (
            <Alert data-testid="sign-clone-signer-limit-notice">
              <AlertDescription>
                {t('signerLimitNotice', { max: String(SIGN_MAX_SIGNERS) })}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-2.5">
            <p className="text-sm font-medium text-foreground">{t('signersHeading')}</p>
            {signers.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noSignersNote')}</p>
            ) : (
              <div className="space-y-3">
                {signers.map((signer) => {
                  const override = overrides[signer.id];
                  const isReplacing = canSwap && Boolean(override?.replace);
                  const fieldCount = fieldCountBySigner.get(signer.id) ?? 0;
                  const nameErr = issueFor(signer.id, 'name');
                  const emailErr = issueFor(signer.id, 'email');

                  return (
                    <div
                      key={signer.id}
                      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                      data-testid={`sign-clone-signer-row-${signer.id}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">
                              {signer.name}
                            </span>
                            <Badge variant="outline">
                              {signer.roleLabel?.trim() || tRole(signer.signerRole)}
                            </Badge>
                            <Badge variant="secondary">
                              {t('signerFieldsCount', { count: String(fieldCount) })}
                            </Badge>
                          </div>
                          {signer.email ? (
                            <p className="truncate text-xs text-muted-foreground">
                              {signer.email}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant={!isReplacing ? 'default' : 'outline'}
                            aria-pressed={!isReplacing}
                            disabled={submitting}
                            className="max-md:min-h-11"
                            onClick={() => updateOverride(signer.id, { replace: false })}
                            data-testid={`sign-clone-keep-${signer.id}`}
                          >
                            {t('keepSigner')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={isReplacing ? 'default' : 'outline'}
                            aria-pressed={isReplacing}
                            disabled={submitting || !canSwap}
                            className="max-md:min-h-11"
                            onClick={() => updateOverride(signer.id, { replace: true })}
                            data-testid={`sign-clone-replace-${signer.id}`}
                          >
                            {t('replaceSigner')}
                          </Button>
                        </div>
                      </div>

                      {isReplacing && override ? (
                        <div className="space-y-2.5 border-t border-border pt-2.5">
                          {directoryOptions.length > 0 ? (
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-dir-${signer.id}`}>
                                {t('directoryPickLabel')}
                              </Label>
                              <NativeSelect
                                id={`${idPrefix}-dir-${signer.id}`}
                                value=""
                                disabled={submitting}
                                className="max-md:min-h-11"
                                onChange={(e) =>
                                  applyDirectoryPick(signer.id, e.target.value)
                                }
                                data-testid={`sign-clone-directory-${signer.id}`}
                              >
                                <NativeSelectOption value="">
                                  {t('directoryPickPlaceholder')}
                                </NativeSelectOption>
                                {directoryOptions.map((opt) => {
                                  const sourceTag =
                                    opt.source === 'team'
                                      ? isSignerWorkspaceMemberRole(opt.memberRole)
                                        ? `${t('directorySourceTeam')} · ${tMemberRole(opt.memberRole)}`
                                        : t('directorySourceTeam')
                                      : opt.source === 'crm'
                                        ? t('directorySourceCrm')
                                        : t('directorySourcePast');
                                  return (
                                    <NativeSelectOption key={opt.key} value={opt.key}>
                                      {opt.name}
                                      {opt.email ? ` (${opt.email})` : ''} [{sourceTag}]
                                    </NativeSelectOption>
                                  );
                                })}
                              </NativeSelect>
                            </div>
                          ) : null}

                          <div className="grid gap-2.5 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-name-${signer.id}`}>
                                {t('nameLabel')}
                              </Label>
                              <Input
                                id={`${idPrefix}-name-${signer.id}`}
                                value={override.name}
                                onChange={(e) =>
                                  updateOverride(signer.id, { name: e.target.value })
                                }
                                disabled={submitting}
                                data-testid={`sign-clone-name-${signer.id}`}
                              />
                              {nameErr ? <ErrorText>{nameErr}</ErrorText> : null}
                            </div>

                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-email-${signer.id}`}>
                                {t('emailLabel')}
                              </Label>
                              <Input
                                id={`${idPrefix}-email-${signer.id}`}
                                type="email"
                                value={override.email}
                                onChange={(e) =>
                                  updateOverride(signer.id, { email: e.target.value })
                                }
                                disabled={submitting}
                                data-testid={`sign-clone-email-${signer.id}`}
                              />
                              {emailErr ? <ErrorText>{emailErr}</ErrorText> : null}
                            </div>

                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-phone-${signer.id}`}>
                                {t('phoneLabel')}
                              </Label>
                              <Input
                                id={`${idPrefix}-phone-${signer.id}`}
                                type="tel"
                                value={override.phone}
                                onChange={(e) =>
                                  updateOverride(signer.id, { phone: e.target.value })
                                }
                                disabled={submitting}
                                data-testid={`sign-clone-phone-${signer.id}`}
                              />
                            </div>

                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-delivery-${signer.id}`}>
                                {t('deliveryModeLabel')}
                              </Label>
                              <NativeSelect
                                id={`${idPrefix}-delivery-${signer.id}`}
                                value={override.deliveryMode}
                                disabled={submitting}
                                onChange={(e) =>
                                  updateOverride(signer.id, {
                                    deliveryMode: e.target.value as SignDeliveryMode,
                                  })
                                }
                                data-testid={`sign-clone-delivery-${signer.id}`}
                              >
                                <NativeSelectOption value="link">
                                  {t('deliveryLink')}
                                </NativeSelectOption>
                                <NativeSelectOption value="email">
                                  {t('deliveryEmail')}
                                </NativeSelectOption>
                              </NativeSelect>
                            </div>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {submitError ? <ErrorText>{submitError}</ErrorText> : null}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              className="max-md:min-h-11"
              onClick={() => onOpenChange(false)}
            >
              {common('cancel')}
            </Button>
            <Button
              type="submit"
              loading={submitting}
              disabled={submitting || !canDuplicate}
              className="max-md:min-h-11"
              data-testid="sign-clone-submit-btn"
            >
              {submitting ? t('submittingLabel') : t('submitLabel')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
