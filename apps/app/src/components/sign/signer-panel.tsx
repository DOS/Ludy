// SPDX-License-Identifier: AGPL-3.0-only
// Left-rail signer roster, routing toggle, delivery/OTP settings, and active Zalo/email controls (#3325).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import type { SignSignerDirectoryItem, SignSignerRecord } from '../../lib/sign-api.ts';
import { DEFAULT_REMINDER_CADENCE_VALUES, isSignerStalledAfterReminders } from '../../lib/sign-reminders.ts';
import {
  SIGN_DELIVERY_MODES,
  SIGN_ROUTING_MODES,
  SIGN_SIGNER_ROLES,
  signerChipStyle,
  type SignDeliveryMode,
  type SignEnvelopeStatus,
  type SignRoutingMode,
  type SignSignerRole,
} from '../../lib/sign-fields.ts';
import {
  ACTING_DELEGATE_MODES,
  ACTING_DELEGATE_PRESETS,
  DEFAULT_ACTING_DELEGATE_PRESET,
  formatActingDelegateBaseTitle,
  formatActingDelegateMemoSummary,
  formatActingDelegateRoleLabel,
  formatActingDelegateRoleLabelWithMeta,
  isActingDelegateWindowInvalid,
  parseActingDelegateRoleLabel,
  type ActingDelegateMode,
} from '../../features/sign/acting-delegate.ts';
import { ErrorText, isEmailAddress } from '../ui.tsx';
import {
  FrequentSignersBar,
  SignerRolePresetsBar,
  VietnamMstField,
} from './frequent-signers-bar.tsx';
import { MstLookupChip } from './mst-lookup-chip.tsx';
import { appendMstToRoleLabel, validateVietnamMst } from '../../features/sign/vietnam-mst.ts';
import {
  loadSavedSignerContacts,
  normalizePhoneForIdentity,
  type ImportedSignerContact,
} from '../../features/sign/signer-contact-import.ts';
import { SignerContactImportModal } from './signer-contact-import-modal.tsx';

export interface AddSignerFormInput {
  name: string;
  email?: string;
  phone?: string;
  signerRole: SignSignerRole;
  roleLabel?: string;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
  passcode?: string;
  passcodeHint?: string;
  enableAllowDelegation?: boolean;
}

export type SignerDirectorySource = 'past' | 'crm' | 'team';

export const SIGNER_WORKSPACE_MEMBER_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type SignerWorkspaceMemberRole = (typeof SIGNER_WORKSPACE_MEMBER_ROLES)[number];

export function isSignerWorkspaceMemberRole(value: string | null | undefined): value is SignerWorkspaceMemberRole {
  return (
    value === 'owner' ||
    value === 'admin' ||
    value === 'member' ||
    value === 'viewer'
  );
}

export interface SignerDirectoryOption {
  key: string;
  name: string;
  email: string | null;
  phone: string | null;
  source: SignerDirectorySource;
  memberRole?: string | null | undefined;
  lastUsedAt?: string | null | undefined;
  useCount?: number | undefined;
  roleLabel?: string | null | undefined;
  company?: string | null | undefined;
  mst?: string | null | undefined;
  imported?: boolean | undefined;
}

export interface SignerCrmContactLike {
  name?: string | null | undefined;
  email?: string | null | undefined;
  phone?: string | null | undefined;
}

export interface SignerTeamMemberLike {
  userId?: string | null | undefined;
  displayName?: string | null | undefined;
  email?: string | null | undefined;
  role?: string | null | undefined;
}

export function mergeSignerDirectoryOptions(
  pastSigners: readonly (Pick<SignSignerDirectoryItem, 'name' | 'email' | 'phone'> & {
    lastUsedAt?: string | null | undefined;
    useCount?: number | undefined;
  })[],
  crmContacts: readonly SignerCrmContactLike[] = [],
  teamMembers: readonly SignerTeamMemberLike[] = [],
): SignerDirectoryOption[] {
  const seenComposite = new Map<string, number>();
  const indexByEmail = new Map<string, number>();
  const out: SignerDirectoryOption[] = [];

  const pickNewerTimestamp = (
    first: string | null | undefined,
    second: string | null | undefined,
  ): string | null => {
    const a = first?.trim() || null;
    const b = second?.trim() || null;
    if (!a) return b;
    if (!b) return a;
    const aMs = Date.parse(a);
    const bMs = Date.parse(b);
    if (!Number.isFinite(aMs)) return b;
    if (!Number.isFinite(bMs)) return a;
    return bMs > aMs ? b : a;
  };

  const add = (
    nameRaw: string | null | undefined,
    emailRaw: string | null | undefined,
    phoneRaw: string | null | undefined,
    source: SignerDirectorySource,
    memberRoleRaw?: string | null | undefined,
    lastUsedAtRaw?: string | null | undefined,
    useCountRaw?: number | undefined,
  ) => {
    const email = emailRaw?.trim() || null;
    const name = nameRaw?.trim() || (source === 'team' ? (email ?? '') : '');
    if (!name) return;
    const phone = phoneRaw?.trim() || null;
    const memberRole = memberRoleRaw?.trim().toLowerCase() || null;
    const lastUsedAt = lastUsedAtRaw?.trim() || null;
    const countIncrement =
      typeof useCountRaw === 'number' && Number.isFinite(useCountRaw) && useCountRaw > 0
        ? Math.floor(useCountRaw)
        : source === 'past'
          ? 1
          : 0;
    const emailKey = email ? email.toLowerCase() : null;
    const dedupeKey = `${emailKey ?? ''}|${phone ?? ''}|${name.toLowerCase()}`;

    const existingIdx = emailKey ? indexByEmail.get(emailKey) : seenComposite.get(dedupeKey);
    if (existingIdx !== undefined) {
      const existing = out[existingIdx];
      if (existing) {
        const mergedPhone = existing.phone ?? phone;
        const mergedLastUsedAt = pickNewerTimestamp(existing.lastUsedAt, lastUsedAt);
        const mergedUseCount = Math.max(existing.useCount ?? 0, countIncrement);
        const upgradeToTeam = source === 'team' && existing.source !== 'team';
        if (
          mergedPhone !== existing.phone ||
          mergedLastUsedAt !== (existing.lastUsedAt ?? null) ||
          mergedUseCount !== (existing.useCount ?? 0) ||
          upgradeToTeam
        ) {
          out[existingIdx] = {
            ...existing,
            phone: mergedPhone,
            ...(mergedLastUsedAt ? { lastUsedAt: mergedLastUsedAt } : {}),
            ...(mergedUseCount > 0 ? { useCount: mergedUseCount } : {}),
            ...(upgradeToTeam
              ? {
                  key: `team:${dedupeKey}`,
                  source: 'team',
                  ...(memberRole ? { memberRole } : {}),
                }
              : {}),
          };
        }
      }
      return;
    }

    const nextIdx = out.length;
    seenComposite.set(dedupeKey, nextIdx);
    if (emailKey) {
      indexByEmail.set(emailKey, nextIdx);
    }
    out.push({
      key: `${source}:${dedupeKey}`,
      name,
      email,
      phone,
      source,
      ...(memberRole ? { memberRole } : {}),
      ...(lastUsedAt ? { lastUsedAt } : {}),
      ...(countIncrement > 0 ? { useCount: countIncrement } : {}),
    });
  };

  for (const item of pastSigners) {
    add(item.name, item.email, item.phone, 'past', null, item.lastUsedAt, item.useCount);
  }
  for (const contact of crmContacts) {
    add(contact.name, contact.email, contact.phone, 'crm');
  }
  for (const member of teamMembers) {
    add(member.displayName, member.email, null, 'team', member.role);
  }
  return out;
}

export interface SignerPanelProps {
  envelopeStatus: SignEnvelopeStatus;
  routingMode: SignRoutingMode;
  autoRemindCadenceEnabled?: boolean | undefined;
  reminderMaxCount?: number | undefined;
  signers: readonly SignSignerRecord[];
  activeSignerId: string | null;
  busy?: boolean;
  onSelectSigner: (signerId: string) => void;
  onChangeRoutingMode: (mode: SignRoutingMode) => void;
  onAddSigner: (input: AddSignerFormInput) => Promise<void>;
  onRemoveSigner: (signerId: string) => Promise<void>;
  onMoveSigner: (signerId: string, direction: -1 | 1) => Promise<void>;
  onCopyZaloLink?: ((signerId: string) => Promise<void>) | undefined;
  onCopyZaloReminder?: ((signerId: string) => Promise<void>) | undefined;
  onRemindSigner?: ((signerId: string) => Promise<void>) | undefined;
  onRemindViaZalo?: ((signerId: string) => void) | undefined;
  onCorrectSigner?: ((signer: SignSignerRecord) => void) | undefined;
  onStartInPerson?: ((signerId: string) => void) | undefined;
  onOpenCounterQr?: ((signerId: string) => void) | undefined;
  currentUserId?: string | null | undefined;
  onStartSelfSign?: ((signerId: string) => void) | undefined;
  selfSignPendingId?: string | null | undefined;
  directoryOptions?: readonly SignerDirectoryOption[] | undefined;
  orgSlug?: string | undefined;
  allowDelegation?: boolean | undefined;
  // False when the caller reads the draft but may not change it (a meeting-minutes envelope of another member, #4530): the add form and the order and remove controls are not offered. Default true.
  canEditDraft?: boolean | undefined;
}

const SIGNER_STATUS_VARIANT = {
  waiting: 'outline',
  pending: 'warning',
  viewed: 'secondary',
  signed: 'success',
  declined: 'destructive',
  voided: 'destructive',
  expired: 'outline',
} as const;

export function SignerPanel({
  envelopeStatus,
  routingMode,
  autoRemindCadenceEnabled = false,
  reminderMaxCount = DEFAULT_REMINDER_CADENCE_VALUES.maxReminders,
  signers,
  activeSignerId,
  busy = false,
  onSelectSigner,
  onChangeRoutingMode,
  onAddSigner,
  onRemoveSigner,
  onMoveSigner,
  onCopyZaloLink,
  onCopyZaloReminder,
  onRemindSigner,
  onRemindViaZalo,
  onCorrectSigner,
  onStartInPerson,
  onOpenCounterQr,
  currentUserId,
  onStartSelfSign,
  selfSignPendingId,
  directoryOptions,
  orgSlug,
  allowDelegation = false,
  canEditDraft = true,
}: SignerPanelProps) {
  const t = useTranslations('sign');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const isDraft = envelopeStatus === 'draft';
  const canEdit = isDraft && canEditDraft;
  const isActiveEnvelope = envelopeStatus === 'sent' || envelopeStatus === 'in_progress';
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [signerRole, setSignerRole] = useState<SignSignerRole>('signer');
  const [roleLabel, setRoleLabel] = useState('');
  const [mst, setMst] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('link');
  const [requireEmailOtp, setRequireEmailOtp] = useState(false);
  const [passcodeEnabled, setPasscodeEnabled] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [passcodeHint, setPasscodeHint] = useState('');
  const [actingDelegateEnabled, setActingDelegateEnabled] = useState(false);
  const [actingMode, setActingMode] = useState<ActingDelegateMode>(DEFAULT_ACTING_DELEGATE_PRESET.mode);
  const [actingPrincipal, setActingPrincipal] = useState(DEFAULT_ACTING_DELEGATE_PRESET.principalTitle);
  const [actingDelegateTitle, setActingDelegateTitle] = useState(DEFAULT_ACTING_DELEGATE_PRESET.delegateTitle);
  const [actingAuthRef, setActingAuthRef] = useState('');
  const [actingValidFrom, setActingValidFrom] = useState('');
  const [actingValidUntil, setActingValidUntil] = useState('');
  const [enableEnvelopeDelegation, setEnableEnvelopeDelegation] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directorySearch, setDirectorySearch] = useState('');
  const [importModalOpen, setImportModalOpen] = useState(false);
  const importTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rolePrefilledRef = useRef(false);
  const mstPrefilledRef = useRef(false);
  const [importedContacts, setImportedContacts] = useState<readonly ImportedSignerContact[]>(() =>
    loadSavedSignerContacts(orgSlug, currentUserId),
  );

  useEffect(() => {
    setDirectoryOpen(false);
    setDirectorySearch('');
    setImportModalOpen(false);
    setImportedContacts(loadSavedSignerContacts(orgSlug, currentUserId));
  }, [orgSlug, currentUserId]);

  const effectiveDirectoryOptions = useMemo<readonly SignerDirectoryOption[]>(() => {
    const base = directoryOptions ?? [];
    if (importedContacts.length === 0) return base;
    const indexByEmail = new Map<string, number>();
    const indexByPhoneAndName = new Map<string, number>();
    const seenKeys = new Set<string>();
    const merged: SignerDirectoryOption[] = base.map((opt, idx) => {
      seenKeys.add(opt.key);
      if (opt.email) {
        indexByEmail.set(opt.email.trim().toLowerCase(), idx);
      } else if (opt.phone && opt.name) {
        const phoneDigits = normalizePhoneForIdentity(opt.phone);
        indexByPhoneAndName.set(`${phoneDigits}|${opt.name.trim().toLowerCase()}`, idx);
      }
      return opt;
    });
    for (const contact of importedContacts) {
      const emailLower = contact.email?.trim().toLowerCase() ?? '';
      let existingIdx: number | undefined;
      if (emailLower) {
        existingIdx = indexByEmail.get(emailLower);
      } else if (contact.phone && contact.name) {
        const phoneDigits = normalizePhoneForIdentity(contact.phone);
        existingIdx = indexByPhoneAndName.get(`${phoneDigits}|${contact.name.trim().toLowerCase()}`);
      }
      if (existingIdx !== undefined) {
        const existing = merged[existingIdx]!;
        merged[existingIdx] = {
          ...existing,
          phone: existing.phone ?? contact.phone,
          roleLabel: existing.roleLabel ?? contact.role,
          company: existing.company ?? contact.company,
          mst: existing.mst ?? contact.mst,
        };
        continue;
      }
      if (seenKeys.has(contact.id)) continue;
      seenKeys.add(contact.id);
      if (emailLower) {
        indexByEmail.set(emailLower, merged.length);
      } else if (contact.phone && contact.name) {
        const phoneDigits = normalizePhoneForIdentity(contact.phone);
        indexByPhoneAndName.set(`${phoneDigits}|${contact.name.trim().toLowerCase()}`, merged.length);
      }
      merged.push({
        key: contact.id,
        name: contact.name,
        email: contact.email,
        phone: contact.phone,
        source: 'crm',
        roleLabel: contact.role,
        company: contact.company,
        mst: contact.mst,
        imported: true,
      });
    }
    return merged;
  }, [directoryOptions, importedContacts]);

  const existingDirectoryEmails = useMemo(() => {
    const emails: string[] = [];
    for (const contact of importedContacts) {
      if (contact.email) emails.push(contact.email);
    }
    return emails;
  }, [importedContacts]);

  const existingDirectoryContactIds = useMemo(
    () => importedContacts.map((c) => c.id),
    [importedContacts],
  );

  const handlePickDirectoryOption = (option: SignerDirectoryOption) => {
    setName(option.name);
    setEmail(option.email ?? '');
    setPhone(option.phone ?? '');
    const nextRole = option.roleLabel ?? '';
    const nextMst = option.mst ?? '';
    if (nextRole) {
      setRoleLabel(nextRole);
      rolePrefilledRef.current = true;
    } else if (rolePrefilledRef.current) {
      setRoleLabel('');
      rolePrefilledRef.current = false;
    }
    if (nextMst) {
      setMst(nextMst);
      mstPrefilledRef.current = true;
    } else if (mstPrefilledRef.current) {
      setMst('');
      mstPrefilledRef.current = false;
    }
    setFormError(null);
    setDirectoryOpen(false);
    setDirectorySearch('');
  };

  const filteredDirectoryOptions = useMemo(() => {
    const list = effectiveDirectoryOptions;
    const term = directorySearch.trim().toLowerCase();
    if (!term) return list.slice(0, 20);
    return list
      .filter(
        (opt) =>
          opt.name.toLowerCase().includes(term) ||
          (opt.email?.toLowerCase().includes(term) ?? false) ||
          (opt.phone?.toLowerCase().includes(term) ?? false) ||
          (opt.company?.toLowerCase().includes(term) ?? false) ||
          (opt.mst?.toLowerCase().includes(term) ?? false) ||
          (opt.memberRole?.toLowerCase().includes(term) ?? false),
      )
      .slice(0, 20);
  }, [effectiveDirectoryOptions, directorySearch]);

  const actingFormattedMeta = useMemo(() => {
    if (!actingDelegateEnabled || signerRole === 'cc') {
      return { formatted: '', truncated: false };
    }
    return formatActingDelegateRoleLabelWithMeta({
      mode: actingMode,
      principalTitle: actingPrincipal,
      delegateTitle: actingDelegateTitle,
      authorizationRef: actingAuthRef,
      validFrom: actingValidFrom,
      validUntil: actingValidUntil,
    });
  }, [
    actingDelegateEnabled,
    signerRole,
    actingMode,
    actingPrincipal,
    actingDelegateTitle,
    actingAuthRef,
    actingValidFrom,
    actingValidUntil,
  ]);
  const actingFormattedPreview = actingFormattedMeta.formatted;
  const actingFormattedTruncated = actingFormattedMeta.truncated;

  const handleToggleActingDelegate = (nextEnabled: boolean) => {
    setActingDelegateEnabled(nextEnabled);
    setFormError(null);
    if (nextEnabled) {
      const principal = actingPrincipal.trim() ? actingPrincipal : DEFAULT_ACTING_DELEGATE_PRESET.principalTitle;
      const delegate = actingDelegateTitle.trim() ? actingDelegateTitle : DEFAULT_ACTING_DELEGATE_PRESET.delegateTitle;
      setActingPrincipal(principal);
      setActingDelegateTitle(delegate);
      setEnableEnvelopeDelegation(!allowDelegation);
    } else {
      setEnableEnvelopeDelegation(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    if (!trimmedName) {
      setFormError(t('signer.nameLabel'));
      return;
    }
    if ((deliveryMode === 'email' || requireEmailOtp) && !isEmailAddress(trimmedEmail)) {
      setFormError(t('signer.emailNeededForOtp'));
      return;
    }
    const useActingDelegate = actingDelegateEnabled && signerRole !== 'cc';
    if (useActingDelegate && (!actingPrincipal.trim() || !actingFormattedPreview)) {
      setFormError(t('signer.actingDelegate.principalRequiredError'));
      return;
    }
    if (useActingDelegate && isActingDelegateWindowInvalid(actingValidFrom, actingValidUntil)) {
      setFormError(t('signer.actingDelegate.invalidWindowError'));
      return;
    }
    if (useActingDelegate && actingFormattedTruncated) {
      setFormError(t('signer.actingDelegate.tooLongError'));
      return;
    }
    const trimmedMst = !useActingDelegate ? mst.trim() : '';
    const mstCheck = trimmedMst ? validateVietnamMst(trimmedMst) : null;
    if (mstCheck && !mstCheck.valid) {
      setFormError(
        mstCheck.errorCode === 'invalid_characters'
          ? t('signer.mstInvalidCharacters')
          : mstCheck.errorCode === 'invalid_branch_suffix'
            ? t('signer.mstInvalidBranchSuffix')
            : mstCheck.errorCode === 'individual_not_allowed'
              ? t('signer.mstIndividualNotAllowed')
              : t('signer.mstInvalidLength'),
      );
      return;
    }
    const baseRoleLabel = useActingDelegate ? actingFormattedPreview : roleLabel.trim();
    const effectiveRoleLabel =
      !useActingDelegate && mstCheck?.valid
        ? appendMstToRoleLabel(baseRoleLabel, mstCheck.normalized)
        : baseRoleLabel;
    const trimmedPasscode = passcodeEnabled && signerRole !== 'cc' ? passcode.trim() : '';
    if (passcodeEnabled && signerRole !== 'cc' && (trimmedPasscode.length < 4 || trimmedPasscode.length > 12)) {
      setFormError(t('signer.passcodeInvalidLength'));
      return;
    }
    const trimmedPasscodeHint = trimmedPasscode ? passcodeHint.trim() : '';
    setSubmitting(true);
    try {
      await onAddSigner({
        name: trimmedName,
        ...(trimmedEmail ? { email: trimmedEmail } : {}),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        signerRole,
        ...(effectiveRoleLabel ? { roleLabel: effectiveRoleLabel } : {}),
        deliveryMode,
        requireEmailOtp,
        ...(trimmedPasscode ? { passcode: trimmedPasscode } : {}),
        ...(trimmedPasscodeHint ? { passcodeHint: trimmedPasscodeHint } : {}),
        ...(useActingDelegate && enableEnvelopeDelegation && !allowDelegation
          ? { enableAllowDelegation: true }
          : {}),
      });
      setName('');
      setEmail('');
      setPhone('');
      setRoleLabel('');
      setMst('');
      rolePrefilledRef.current = false;
      mstPrefilledRef.current = false;
      setRequireEmailOtp(false);
      setPasscodeEnabled(false);
      setPasscode('');
      setPasscodeHint('');
      setActingDelegateEnabled(false);
      setActingMode(DEFAULT_ACTING_DELEGATE_PRESET.mode);
      setActingPrincipal(DEFAULT_ACTING_DELEGATE_PRESET.principalTitle);
      setActingDelegateTitle(DEFAULT_ACTING_DELEGATE_PRESET.delegateTitle);
      setActingAuthRef('');
      setActingValidFrom('');
      setActingValidUntil('');
      setEnableEnvelopeDelegation(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm">{t('signer.panelTitle', { count: String(signers.length) })}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="sign-routing-mode" className="text-xs">
            {t('routing.label')}
          </Label>
          <NativeSelect
            id="sign-routing-mode"
            value={routingMode}
            disabled={!canEdit || busy}
            className="w-full"
            onChange={(e) => onChangeRoutingMode(e.target.value as SignRoutingMode)}
          >
            {SIGN_ROUTING_MODES.map((mode) => (
              <NativeSelectOption key={mode} value={mode}>
                {t(`routing.${mode}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <p className="text-xs text-muted-foreground">
            {routingMode === 'sequential' ? t('routing.hintSequential') : t('routing.hintParallel')}
          </p>
        </div>

        {signers.length === 0 ? (
          <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">{t('signer.noSignersYet')}</p>
        ) : (
          <ul className="space-y-2" data-testid="signer-list">
            {signers.map((signer, index) => {
              const palette = signerChipStyle(index);
              const isSelected = signer.id === activeSignerId;
              const canLinkOrRemind = !isDraft && (signer.status === 'pending' || signer.status === 'viewed');
              const isUnsigned = signer.status === 'waiting' || signer.status === 'pending' || signer.status === 'viewed';
              const canCorrect = Boolean(onCorrectSigner && isActiveEnvelope && isUnsigned);
              const actingDelegate = parseActingDelegateRoleLabel(signer.roleLabel);
              const actingMemo = actingDelegate ? formatActingDelegateMemoSummary(actingDelegate, locale) : null;
              return (
                <li
                  key={signer.id}
                  data-testid={`signer-row-${signer.id}`}
                  className={cn(
                    'rounded-lg border p-2.5 transition-colors',
                    isSelected ? 'border-primary bg-primary/5' : 'bg-card',
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      disabled={signer.signerRole === 'cc'}
                      onClick={() => onSelectSigner(signer.id)}
                      data-testid={`signer-select-${signer.id}`}
                      className={cn(
                        'flex min-w-0 flex-1 items-start gap-2 text-left',
                        signer.signerRole === 'cc' && 'cursor-default opacity-80',
                      )}
                    >
                      <span className={cn('mt-1 size-2.5 shrink-0 rounded-full', palette.dot)} aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-foreground">{signer.name}</span>
                        {signer.email ? (
                          <span className="block truncate text-xs text-muted-foreground">{signer.email}</span>
                        ) : null}
                        {actingDelegate ? (
                          <span
                            className="mt-0.5 block text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                            data-testid={`signer-acting-delegate-label-${signer.id}`}
                          >
                            {formatActingDelegateBaseTitle(actingDelegate)}
                          </span>
                        ) : null}
                        {actingMemo ? (
                          <span
                            className="block text-xs text-muted-foreground [overflow-wrap:anywhere]"
                            data-testid={`signer-acting-delegate-memo-${signer.id}`}
                          >
                            {actingMemo}
                          </span>
                        ) : null}
                        {signer.delegatedFromName ? (
                          <span
                            className="mt-0.5 block truncate text-xs text-muted-foreground"
                            data-testid={`signer-delegated-${signer.id}`}
                          >
                            {signer.delegatedFromEmail
                              ? t('signer.delegatedBy', { name: signer.delegatedFromName, email: signer.delegatedFromEmail })
                              : t('signer.delegatedByNameOnly', { name: signer.delegatedFromName })}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    <Badge variant={SIGNER_STATUS_VARIANT[signer.status]} className="shrink-0">
                      {t(`signer.statuses.${signer.status}`)}
                    </Badge>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <Badge variant="secondary">{t(`signer.roles.${signer.signerRole}`)}</Badge>
                    {actingDelegate ? (
                      <Badge variant="warning" data-testid={`signer-acting-delegate-badge-${signer.id}`}>
                        {actingDelegate.mode === 'tl'
                          ? t('signer.actingDelegate.badgeTl')
                          : t('signer.actingDelegate.badgeKt')}
                      </Badge>
                    ) : null}
                    <Badge variant="outline">{t(`signer.deliveries.${signer.deliveryMode}`)}</Badge>
                    {routingMode === 'sequential' ? (
                      <Badge variant="outline">{t('signer.orderBadge', { order: String(signer.routingOrder) })}</Badge>
                    ) : null}
                    {signer.requireEmailOtp ? <Badge variant="outline">OTP</Badge> : null}
                    {signer.hasPasscode ? (
                      <Badge variant="outline" data-testid={`signer-passcode-badge-${signer.id}`}>
                        {t('signer.passcodeBadge')}
                      </Badge>
                    ) : null}
                    {signer.preExpiryRemindedAt ? (
                      signer.preExpiryRemindStatus === 'suppressed' ? (
                        <Badge variant="warning" data-testid={`signer-pre-expiry-suppressed-${signer.id}`}>
                          {t('signer.preExpirySuppressedBadge')}
                        </Badge>
                      ) : signer.preExpiryRemindStatus === 'failed' || signer.preExpiryRemindStatus === 'bounced' ? (
                        <Badge variant="destructive" data-testid={`signer-pre-expiry-failed-${signer.id}`}>
                          {t('signer.preExpiryFailedBadge')}
                        </Badge>
                      ) : signer.preExpiryRemindStatus === 'sent' || signer.preExpiryRemindStatus === 'delivered' ? (
                        <Badge variant="outline" data-testid={`signer-pre-expiry-reminded-${signer.id}`}>
                          {t('signer.preExpiryRemindedBadge')}
                        </Badge>
                      ) : (
                        <Badge variant="outline" data-testid={`signer-pre-expiry-queued-${signer.id}`}>
                          {t('signer.preExpiryQueuedBadge')}
                        </Badge>
                      )
                    ) : null}
                    {!isDraft &&
                    signer.signerRole !== 'cc' &&
                    (autoRemindCadenceEnabled || (signer.autoReminderCount ?? 0) > 0) ? (
                      <Badge variant="outline" data-testid={`signer-auto-remind-progress-${signer.id}`}>
                        {t('signer.autoRemindProgressBadge', {
                          count: String(signer.autoReminderCount ?? 0),
                          max: String(reminderMaxCount),
                        })}
                      </Badge>
                    ) : null}
                    {isSignerStalledAfterReminders(signer, {
                      status: envelopeStatus,
                      autoRemindCadenceEnabled,
                      reminderMaxCount,
                    }) ? (
                      <Badge variant="warning" data-testid={`signer-stalled-badge-${signer.id}`}>
                        {t('signer.stalledBadge')}
                      </Badge>
                    ) : null}
                    {isSelected && isDraft ? (
                      <Badge variant="default">{t('signer.activeChip')}</Badge>
                    ) : null}
                  </div>
                  {!isDraft && signer.signerRole !== 'cc' && signer.viewedAt ? (
                    <p
                      className="mt-1 text-xs text-primary [overflow-wrap:anywhere]"
                      data-testid={`signer-viewed-at-${signer.id}`}
                    >
                      {t('signer.viewedAtLabel', { date: f.dateTime(signer.viewedAt) })}
                    </p>
                  ) : !isDraft &&
                    signer.signerRole !== 'cc' &&
                    (signer.status === 'waiting' || signer.status === 'pending') &&
                    !signer.viewedAt ? (
                    <p
                      className="mt-1 text-xs text-muted-foreground"
                      data-testid={`signer-not-opened-${signer.id}`}
                    >
                      {t('signer.notOpenedLabel')}
                    </p>
                  ) : null}
                  {!isDraft && signer.lastAutoRemindedAt ? (
                    <p
                      className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      data-testid={`signer-last-auto-reminded-${signer.id}`}
                    >
                      {t('signer.lastAutoRemindedAt', { date: f.dateTime(signer.lastAutoRemindedAt) })}
                    </p>
                  ) : null}
                  {signer.status === 'declined' && signer.declineReason ? (
                    <p
                      className="mt-1.5 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
                      data-testid={`signer-decline-reason-${signer.id}`}
                    >
                      {t('signer.declineReasonNote', { reason: signer.declineReason })}
                    </p>
                  ) : null}

                  {canEdit ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {routingMode === 'sequential' ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={index === 0 || busy}
                            onClick={() => void onMoveSigner(signer.id, -1)}
                          >
                            {t('signer.moveUp')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={index === signers.length - 1 || busy}
                            onClick={() => void onMoveSigner(signer.id, 1)}
                          >
                            {t('signer.moveDown')}
                          </Button>
                        </>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void onRemoveSigner(signer.id)}
                      >
                        {t('signer.removeButton')}
                      </Button>
                    </div>
                  ) : null}

                  {(canLinkOrRemind &&
                    ((onStartSelfSign && currentUserId && signer.userId === currentUserId && signer.signerRole !== 'cc') ||
                      (onStartInPerson && signer.signerRole !== 'cc') ||
                      (onOpenCounterQr && isActiveEnvelope && signer.signerRole !== 'cc') ||
                      (onCopyZaloLink && signer.signerRole !== 'cc') ||
                      (onCopyZaloReminder && signer.signerRole !== 'cc') ||
                      (onRemindViaZalo && signer.signerRole !== 'cc' && signer.deliveryMode === 'link') ||
                      (onRemindSigner && signer.signerRole !== 'cc' && signer.deliveryMode === 'email' && signer.email))) ||
                  (canCorrect && onCorrectSigner) ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {canLinkOrRemind &&
                      isActiveEnvelope &&
                      onStartSelfSign &&
                      currentUserId &&
                      signer.userId === currentUserId &&
                      signer.signerRole !== 'cc' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className="min-h-11"
                          disabled={busy || Boolean(selfSignPendingId)}
                          loading={selfSignPendingId === signer.id}
                          onClick={() => onStartSelfSign(signer.id)}
                          data-testid={`signer-self-sign-btn-${signer.id}`}
                        >
                          {t('actions.startSelfSign')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      isActiveEnvelope &&
                      onOpenCounterQr &&
                      signer.signerRole !== 'cc' &&
                      !signer.userId ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className="min-h-11"
                          disabled={busy}
                          onClick={() => onOpenCounterQr(signer.id)}
                          data-testid={`signer-counter-qr-btn-${signer.id}`}
                        >
                          {t('actions.counterQr')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      onStartInPerson &&
                      signer.signerRole !== 'cc' &&
                      !signer.userId ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="max-sm:min-h-11"
                          disabled={busy}
                          onClick={() => onStartInPerson(signer.id)}
                          data-testid={`signer-in-person-btn-${signer.id}`}
                        >
                          {t('actions.startInPerson')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      onCopyZaloLink &&
                      signer.signerRole !== 'cc' &&
                      !(signer.userId && signer.userId !== currentUserId) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void onCopyZaloLink(signer.id)}
                        >
                          {t('actions.copyZalo')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      onCopyZaloReminder &&
                      signer.signerRole !== 'cc' &&
                      !(signer.userId && signer.userId !== currentUserId) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="max-sm:min-h-11"
                          disabled={busy}
                          onClick={() => void onCopyZaloReminder(signer.id)}
                          data-testid={`signer-copy-zalo-reminder-${signer.id}`}
                        >
                          {t('actions.copyZaloReminder')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      onRemindViaZalo &&
                      signer.signerRole !== 'cc' &&
                      signer.deliveryMode === 'link' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="max-sm:min-h-11"
                          disabled={busy}
                          onClick={() => onRemindViaZalo(signer.id)}
                          data-testid={`signer-remind-zalo-${signer.id}`}
                        >
                          {t('actions.remindZalo')}
                        </Button>
                      ) : null}
                      {canLinkOrRemind &&
                      onRemindSigner &&
                      signer.signerRole !== 'cc' &&
                      signer.deliveryMode === 'email' &&
                      signer.email ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void onRemindSigner(signer.id)}
                        >
                          {t('actions.remind')}
                        </Button>
                      ) : null}
                      {canCorrect && onCorrectSigner ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => onCorrectSigner(signer)}
                          data-testid={`signer-correct-${signer.id}`}
                        >
                          {t('signer.correctButton')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {canEdit ? (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 border-t pt-3" data-testid="add-signer-form">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">{t('signer.addTitle')}</h3>
              <div className="flex flex-wrap items-center gap-1">
                {effectiveDirectoryOptions.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs max-md:min-h-11"
                    onClick={() => setDirectoryOpen((prev) => !prev)}
                    aria-expanded={directoryOpen}
                    data-testid="signer-directory-toggle"
                  >
                    {t('signer.directoryPickLabel')}
                  </Button>
                ) : null}
                <Button
                  ref={importTriggerRef}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || submitting}
                  className="h-7 px-2 text-xs max-md:min-h-11"
                  onClick={() => setImportModalOpen(true)}
                  data-testid="signer-contact-import-open"
                >
                  {t('signer.importContactsButton')}
                </Button>
              </div>
            </div>
            {effectiveDirectoryOptions.length > 0 ? (
              <FrequentSignersBar
                options={effectiveDirectoryOptions}
                disabled={busy || submitting}
                onPick={handlePickDirectoryOption}
              />
            ) : null}
            {directoryOpen && effectiveDirectoryOptions.length > 0 ? (
              <div
                className="space-y-2 rounded-md border bg-muted/30 p-2"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setDirectoryOpen(false);
                }}
                data-testid="signer-directory-panel"
              >
                <Input
                  value={directorySearch}
                  onChange={(e) => setDirectorySearch(e.target.value)}
                  placeholder={t('signer.directorySearchPlaceholder')}
                  aria-label={t('signer.directoryPickLabel')}
                  className="h-8 text-xs max-md:min-h-11"
                  data-testid="signer-directory-search"
                />
                {filteredDirectoryOptions.length === 0 ? (
                  <p className="px-1 py-1 text-xs text-muted-foreground">{t('signer.directoryEmpty')}</p>
                ) : (
                  <ul className="max-h-44 space-y-1 overflow-y-auto" role="listbox" aria-label={t('signer.directoryPickLabel')}>
                    {filteredDirectoryOptions.map((option, optIdx) => {
                      const memberRoleLabel =
                        option.source === 'team' && isSignerWorkspaceMemberRole(option.memberRole)
                          ? t(`signer.directoryMemberRoles.${option.memberRole}`)
                          : null;
                      return (
                        <li key={option.key} role="none">
                          <button
                            type="button"
                            role="option"
                            aria-selected={false}
                            className="flex w-full items-start justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                            onClick={() => handlePickDirectoryOption(option)}
                            data-testid={`signer-directory-option-${optIdx}`}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-foreground">{option.name}</span>
                              {option.email || option.phone || option.company ? (
                                <span className="block truncate text-xs text-muted-foreground">
                                  {[option.email, option.phone, option.company].filter(Boolean).join(' · ')}
                                </span>
                              ) : null}
                            </span>
                            <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                              {option.source === 'team' ? (
                                <Badge
                                  variant="secondary"
                                  className="shrink-0 text-xs"
                                  data-testid={`signer-directory-source-team-${optIdx}`}
                                >
                                  {t('signer.directorySourceTeam')}
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="shrink-0 text-xs">
                                  {option.imported
                                    ? t('signer.directorySourceImported')
                                    : option.source === 'crm'
                                      ? t('signer.directorySourceCrm')
                                      : t('signer.directorySourcePast')}
                                </Badge>
                              )}
                              {memberRoleLabel ? (
                                <Badge
                                  variant="outline"
                                  className="shrink-0 text-xs"
                                  data-testid={`signer-directory-role-${optIdx}`}
                                >
                                  {memberRoleLabel}
                                </Badge>
                              ) : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : null}
            {formError ? <ErrorText>{formError}</ErrorText> : null}

            <div className="space-y-1">
              <Label htmlFor="signer-name" className="text-xs">
                {t('signer.nameLabel')}
              </Label>
              <Input id="signer-name" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>

            <div className="space-y-1">
              <Label htmlFor="signer-email" className="text-xs">
                {t('signer.emailLabel')}
              </Label>
              <Input id="signer-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="signer-role" className="text-xs">
                  {t('signer.roleLabel')}
                </Label>
                <NativeSelect
                  id="signer-role"
                  value={signerRole}
                  className="w-full"
                  onChange={(e) => {
                    const nextRole = e.target.value as SignSignerRole;
                    setSignerRole(nextRole);
                    if (nextRole === 'cc') {
                      setActingDelegateEnabled(false);
                      setEnableEnvelopeDelegation(false);
                    }
                  }}
                >
                  {SIGN_SIGNER_ROLES.map((role) => (
                    <NativeSelectOption key={role} value={role}>
                      {t(`signer.roles.${role}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor="signer-delivery" className="text-xs">
                  {t('signer.deliveryLabel')}
                </Label>
                <NativeSelect
                  id="signer-delivery"
                  value={deliveryMode}
                  className="w-full"
                  onChange={(e) => setDeliveryMode(e.target.value as SignDeliveryMode)}
                >
                  {SIGN_DELIVERY_MODES.map((mode) => (
                    <NativeSelectOption key={mode} value={mode}>
                      {t(`signer.deliveries.${mode}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="signer-phone" className="text-xs">
                  {t('signer.phoneLabel')}
                </Label>
                <Input id="signer-phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="signer-role-label" className="text-xs">
                  {t('signer.roleLabelHint')}
                </Label>
                <Input
                  id="signer-role-label"
                  maxLength={100}
                  value={actingDelegateEnabled && signerRole !== 'cc' ? actingFormattedPreview : roleLabel}
                  readOnly={actingDelegateEnabled && signerRole !== 'cc'}
                  onChange={(e) => {
                    rolePrefilledRef.current = false;
                    setRoleLabel(e.target.value);
                  }}
                />
              </div>
            </div>

            {!(actingDelegateEnabled && signerRole !== 'cc') ? (
              <>
                <SignerRolePresetsBar
                  value={roleLabel}
                  disabled={busy || submitting}
                  onSelect={(presetLabel) => {
                    rolePrefilledRef.current = false;
                    setRoleLabel(presetLabel);
                    setFormError(null);
                  }}
                />

                <VietnamMstField
                  value={mst}
                  disabled={busy || submitting}
                  onChange={(nextMst) => {
                    mstPrefilledRef.current = false;
                    setMst(nextMst);
                    setFormError(null);
                  }}
                />

                <MstLookupChip
                  taxCode={mst}
                  currentName={name}
                  disabled={busy || submitting}
                  testIdPrefix="signer-mst"
                  onApply={(fields) => {
                    mstPrefilledRef.current = false;
                    setMst(fields.normalizedTaxCode);
                    if (fields.legalName !== undefined) {
                      setName(fields.legalName);
                    }
                    setFormError(null);
                  }}
                />
              </>
            ) : mst.trim() ? (
              <p className="text-xs text-muted-foreground" data-testid="signer-vietnam-mst-acting-note">
                {t('signer.mstOmittedInActingMode')}
              </p>
            ) : null}

            {signerRole !== 'cc' ? (
              <div className="space-y-2">
                <label
                  htmlFor="signer-acting-delegate-checkbox"
                  className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
                >
                  <Checkbox
                    id="signer-acting-delegate-checkbox"
                    checked={actingDelegateEnabled}
                    onCheckedChange={(checked) => handleToggleActingDelegate(Boolean(checked))}
                    data-testid="signer-acting-delegate-toggle"
                  />
                  <span className="font-medium">{t('signer.actingDelegate.toggleLabel')}</span>
                </label>

                {actingDelegateEnabled ? (
                  <div
                    className="space-y-2.5 rounded-md border border-border bg-muted/20 p-2.5"
                    data-testid="signer-acting-delegate-panel"
                  >
                    <p className="text-xs text-muted-foreground">{t('signer.actingDelegate.toggleHint')}</p>

                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('signer.actingDelegate.presetsLabel')}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {ACTING_DELEGATE_PRESETS.map((preset) => {
                          const presetLabel = formatActingDelegateRoleLabel(preset);
                          const isSelectedPreset =
                            actingMode === preset.mode &&
                            actingPrincipal.trim() === preset.principalTitle &&
                            actingDelegateTitle.trim() === preset.delegateTitle;
                          return (
                            <Button
                              key={preset.id}
                              type="button"
                              size="sm"
                              variant={isSelectedPreset ? 'secondary' : 'outline'}
                              className="min-h-11 text-xs"
                              onClick={() => {
                                setActingMode(preset.mode);
                                setActingPrincipal(preset.principalTitle);
                                setActingDelegateTitle(preset.delegateTitle);
                                setFormError(null);
                              }}
                              data-testid={`signer-acting-preset-${preset.id}`}
                            >
                              {presetLabel}
                            </Button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor="signer-acting-mode" className="text-xs">
                        {t('signer.actingDelegate.modeLabel')}
                      </Label>
                      <NativeSelect
                        id="signer-acting-mode"
                        value={actingMode}
                        className="w-full"
                        onChange={(e) => {
                          setActingMode(e.target.value as ActingDelegateMode);
                        }}
                        data-testid="signer-acting-mode-select"
                      >
                        {ACTING_DELEGATE_MODES.map((mode) => (
                          <NativeSelectOption key={mode} value={mode}>
                            {t(`signer.actingDelegate.modes.${mode}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="signer-acting-principal" className="text-xs">
                          {t('signer.actingDelegate.principalLabel')}
                        </Label>
                        <Input
                          id="signer-acting-principal"
                          value={actingPrincipal}
                          placeholder={t('signer.actingDelegate.principalPlaceholder')}
                          className="min-h-11 sm:min-h-9"
                          onChange={(e) => {
                            setActingPrincipal(e.target.value);
                          }}
                          data-testid="signer-acting-principal-input"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="signer-acting-delegate-title" className="text-xs">
                          {t('signer.actingDelegate.delegateLabel')}
                        </Label>
                        <Input
                          id="signer-acting-delegate-title"
                          value={actingDelegateTitle}
                          placeholder={t('signer.actingDelegate.delegatePlaceholder')}
                          className="min-h-11 sm:min-h-9"
                          onChange={(e) => {
                            setActingDelegateTitle(e.target.value);
                          }}
                          data-testid="signer-acting-delegate-input"
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor="signer-acting-auth-ref" className="text-xs">
                        {t('signer.actingDelegate.authRefLabel')}
                      </Label>
                      <Input
                        id="signer-acting-auth-ref"
                        value={actingAuthRef}
                        placeholder={t('signer.actingDelegate.authRefPlaceholder')}
                        className="min-h-11 sm:min-h-9"
                        onChange={(e) => {
                          setActingAuthRef(e.target.value);
                        }}
                        data-testid="signer-acting-auth-ref-input"
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="signer-acting-valid-from" className="text-xs">
                          {t('signer.actingDelegate.validFromLabel')}
                        </Label>
                        <Input
                          id="signer-acting-valid-from"
                          type="date"
                          value={actingValidFrom}
                          className="min-h-11 sm:min-h-9"
                          onChange={(e) => {
                            setActingValidFrom(e.target.value);
                          }}
                          data-testid="signer-acting-valid-from-input"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="signer-acting-valid-until" className="text-xs">
                          {t('signer.actingDelegate.validUntilLabel')}
                        </Label>
                        <Input
                          id="signer-acting-valid-until"
                          type="date"
                          value={actingValidUntil}
                          className="min-h-11 sm:min-h-9"
                          onChange={(e) => {
                            setActingValidUntil(e.target.value);
                          }}
                          data-testid="signer-acting-valid-until-input"
                        />
                      </div>
                    </div>

                    {actingFormattedPreview ? (
                      <div className="space-y-0.5 rounded border border-border bg-card px-2.5 py-1.5 text-xs">
                        <p className="text-muted-foreground">{t('signer.actingDelegate.previewLabel')}</p>
                        <p
                          className="font-medium text-foreground [overflow-wrap:anywhere]"
                          data-testid="signer-acting-preview"
                        >
                          {actingFormattedPreview}
                        </p>
                        {actingFormattedTruncated ? (
                          <p
                            className="text-xs text-destructive"
                            data-testid="signer-acting-truncated-warning"
                          >
                            {t('signer.actingDelegate.tooLongError')}
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    {!allowDelegation ? (
                      <label
                        htmlFor="signer-acting-enable-delegation"
                        className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
                      >
                        <Checkbox
                          id="signer-acting-enable-delegation"
                          checked={enableEnvelopeDelegation}
                          onCheckedChange={(checked) => setEnableEnvelopeDelegation(Boolean(checked))}
                          data-testid="signer-acting-enable-delegation-checkbox"
                        />
                        <span>{t('signer.actingDelegate.enableEnvelopeDelegationLabel')}</span>
                      </label>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <label htmlFor="signer-otp-checkbox" className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground sm:min-h-9">
              <Checkbox id="signer-otp-checkbox" checked={requireEmailOtp} onCheckedChange={(checked) => setRequireEmailOtp(Boolean(checked))} />
              <span>{t('signer.otpLabel')}</span>
            </label>

            {signerRole !== 'cc' ? (
              <div className="space-y-2">
                <label
                  htmlFor="signer-passcode-checkbox"
                  className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground sm:min-h-9"
                >
                  <Checkbox
                    id="signer-passcode-checkbox"
                    checked={passcodeEnabled}
                    onCheckedChange={(checked) => {
                      const next = Boolean(checked);
                      setPasscodeEnabled(next);
                      if (!next) {
                        setPasscode('');
                        setPasscodeHint('');
                      }
                    }}
                    data-testid="signer-passcode-toggle"
                  />
                  <span>{t('signer.passcodeToggleLabel')}</span>
                </label>
                {passcodeEnabled ? (
                  <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
                    <div className="space-y-1">
                      <Label htmlFor="signer-passcode-input" className="text-xs">
                        {t('signer.passcodeInputLabel')}
                      </Label>
                      <Input
                        id="signer-passcode-input"
                        type="text"
                        maxLength={12}
                        autoComplete="off"
                        value={passcode}
                        onChange={(e) => setPasscode(e.target.value)}
                        placeholder={t('signer.passcodeInputPlaceholder')}
                        className="min-h-11 font-mono sm:min-h-9"
                        data-testid="signer-passcode-input"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="signer-passcode-hint-input" className="text-xs">
                        {t('signer.passcodeHintLabel')}
                      </Label>
                      <Input
                        id="signer-passcode-hint-input"
                        type="text"
                        maxLength={120}
                        value={passcodeHint}
                        onChange={(e) => setPasscodeHint(e.target.value)}
                        placeholder={t('signer.passcodeHintPlaceholder')}
                        className="min-h-11 sm:min-h-9"
                        data-testid="signer-passcode-hint-input"
                      />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <Button type="submit" variant="secondary" size="sm" className="w-full" loading={submitting} disabled={busy}>
              {t('signer.addButton')}
            </Button>
          </form>
        ) : null}
        {canEdit ? (
          <SignerContactImportModal
            open={importModalOpen}
            onOpenChange={setImportModalOpen}
            orgSlug={orgSlug}
            userId={currentUserId}
            existingEmails={existingDirectoryEmails}
            existingContactIds={existingDirectoryContactIds}
            triggerRef={importTriggerRef}
            onContactsSaved={(contacts) => {
              setImportedContacts((prev) => {
                const reloaded = loadSavedSignerContacts(orgSlug, currentUserId);
                if (reloaded.length > 0) return reloaded;
                const byId = new Map(prev.map((c) => [c.id, c]));
                for (const c of contacts) byId.set(c.id, c);
                return Array.from(byId.values());
              });
            }}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}
