// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click Clone Envelope for New Counterparty modal (Wave 47B, Slice 155, #12731).
// Clones a sent or completed contract's documents and field layout while clearing
// previous counterparty name, email, phone, and MST, and pinning org/session scope
// across every async write step (#12657 pattern). 100% deterministic / AI-off.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { SIGN_MAX_SIGNERS, zSignSignerAddInput } from '@ludy/kernel-contract';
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
import {
  appendMstToRoleLabel,
  stripMstFromRoleLabel,
  validateVietnamMst,
  type VietnamMstErrorCode,
} from '../../features/sign/vietnam-mst.ts';
import { errorMessage, getCurrentOrg, queryClient } from '../../lib/api.ts';
import {
  formatSignSessionError,
  readVerifiedSession,
  signApi,
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  type SignFieldRecord,
  type SignSignerRecord,
} from '../../lib/sign-api.ts';
import {
  canSwapWithinSignerLimit,
  matchClonedSignerId,
  swapClonedSigner,
  type SignCloneFieldLike,
} from '../../lib/sign-clone-remap.ts';
import type { SignDeliveryMode } from '../../lib/sign-fields.ts';
import { neutralizeClientContractText } from '../../lib/sign-starter-pdf.ts';
import { ErrorText } from '../ui.tsx';

export interface CloneForCounterpartyCompletedResult {
  readonly envelopeId: string;
  readonly swapped: boolean;
  readonly partialWarning: boolean;
}

export interface CloneForCounterpartyModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  orgSlug?: string | null | undefined;
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: string;
  canDuplicate: boolean;
  documentCount: number;
  signers: readonly SignSignerRecord[];
  fields: readonly SignFieldRecord[];
  onCompleted: (result: CloneForCounterpartyCompletedResult) => void;
}

export interface CloneCounterpartyFormValues {
  readonly title: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly mst: string;
  readonly deliveryMode: SignDeliveryMode;
}

export interface CloneCounterpartyValidationResult {
  readonly titleError: 'title_required' | null;
  readonly nameError: 'name_required' | null;
  readonly emailError: 'email_required' | 'email_invalid' | null;
  readonly phoneError: 'phone_invalid' | null;
  readonly mstError: VietnamMstErrorCode | null;
  readonly mstChecksumWarning: boolean;
  readonly normalizedMst: string;
  readonly valid: boolean;
}

const PHONE_MIN_CHARS = 6;
const PHONE_MAX_CHARS = 32;
const MST_PREFIX_SRC = '(?:mst|mã\\s*số\\s*thuế|ma\\s*so\\s*thue|tax\\s*(?:code|id))';
const MST_DIGITS_SRC = '(?:\\d[\\s.-]?){9}\\d(?:[\\s.-]?(?:\\d[\\s.-]?){1,2}\\d)?';
const INLINE_MST_PAREN_RE = new RegExp(
  `\\s*\\(\\s*${MST_PREFIX_SRC}\\s*[:\\-.]?\\s*${MST_DIGITS_SRC}\\s*\\)`,
  'giu',
);
const INLINE_MST_SEGMENT_RE = new RegExp(
  `\\s*(?:[-/,|]\\s*)?(?<![\\p{L}\\p{N}_])${MST_PREFIX_SRC}\\s*[:\\-.]?\\s*${MST_DIGITS_SRC}(?![\\d])`,
  'giu',
);
const COUNTERPARTY_ROLE_HINT_RE =
  /(?<![\p{L}\p{N}_])(bên\s*b|ben\s*b|khách\s*hàng|khach\s*hang|đối\s*tác|doi\s*tac|nhà\s*cung\s*cấp|nha\s*cung\s*cap|party\s*b|customer|client|vendor|supplier|counterparty)(?![\p{L}\p{N}_])/iu;

function isValidSignerEmail(emailTrimmed: string): boolean {
  return zSignSignerAddInput.shape.email.safeParse(emailTrimmed).success;
}

export function isCloneForCounterpartyEligible(input: {
  status: string;
  canDuplicate: boolean;
}): boolean {
  if (!input.canDuplicate) return false;
  return (
    input.status === 'sent' ||
    input.status === 'in_progress' ||
    input.status === 'completed'
  );
}

/**
 * Picks the most likely counterparty signer slot to replace in 1 click.
 * Prefers a non-CC signer whose role label hints at Party B / customer / vendor;
 * otherwise selects the last non-CC signer (commonly Party B in 2-party contracts).
 */
export function selectDefaultCounterpartySignerId(
  signers: readonly Pick<SignSignerRecord, 'id' | 'signerRole' | 'roleLabel' | 'routingOrder'>[],
): string | null {
  if (signers.length === 0) return null;
  const nonCc = signers.filter((signer) => signer.signerRole !== 'cc');
  const pool = nonCc.length > 0 ? nonCc : signers;
  if (pool.length === 1) return pool[0]?.id ?? null;

  const hinted = pool.filter((signer) => {
    const cleanRole = stripMstFromRoleLabel(signer.roleLabel);
    return COUNTERPARTY_ROLE_HINT_RE.test(cleanRole);
  });
  if (hinted.length === 1) {
    return hinted[0]?.id ?? null;
  }

  return pool[pool.length - 1]?.id ?? null;
}

/**
 * Builds a clean fresh title for the cloned draft without template tags or em dashes.
 */
export function buildFreshCounterpartyDefaultTitle(
  sourceTitle: string,
  newCounterpartyName: string,
  locale: 'vi' | 'en',
): string {
  const cleanSource = neutralizeClientContractText(sourceTitle).trim() || (locale === 'en' ? 'Contract' : 'Hợp đồng');
  const cleanCounterparty = neutralizeClientContractText(newCounterpartyName).trim();
  if (cleanCounterparty) {
    return `${cleanSource} - ${cleanCounterparty}`.slice(0, 280);
  }
  const suffix = locale === 'en' ? '(new counterparty)' : '(đối tác mới)';
  return `${cleanSource} ${suffix}`.slice(0, 280);
}

/**
 * Strips any previous counterparty's MST (including hand-typed variants like
 * `Bên B - MST: 0312345678`) from a role label and appends the new validated MST
 * if provided, guaranteeing old counterparty MST never leaks.
 */
export function buildFreshCounterpartyRoleLabel(
  previousRoleLabel: string | null | undefined,
  newMstRaw: string | null | undefined,
): string | undefined {
  const cleanBase = stripMstFromRoleLabel(previousRoleLabel)
    .replace(INLINE_MST_PAREN_RE, '')
    .replace(INLINE_MST_SEGMENT_RE, '')
    .replace(/^[\s\-/,|]+|[\s\-/,|]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const trimmedMst = (newMstRaw ?? '').trim();
  if (!trimmedMst) {
    return cleanBase || undefined;
  }
  const combined = appendMstToRoleLabel(cleanBase, trimmedMst);
  return combined || undefined;
}

/**
 * Deterministic form validation for cloning to a new counterparty.
 * When `requireCounterparty` is false (signer limit reached), only title is required.
 */
export function validateCloneCounterpartyForm(
  values: CloneCounterpartyFormValues,
  options: { requireCounterparty: boolean; requireEmailOtp?: boolean },
): CloneCounterpartyValidationResult {
  const titleError = values.title.trim().length === 0 ? 'title_required' : null;
  if (!options.requireCounterparty) {
    return {
      titleError,
      nameError: null,
      emailError: null,
      phoneError: null,
      mstError: null,
      mstChecksumWarning: false,
      normalizedMst: '',
      valid: titleError === null,
    };
  }

  const nameError = values.name.trim().length === 0 ? 'name_required' : null;
  const emailTrimmed = values.email.trim();
  const needsEmail = values.deliveryMode === 'email' || Boolean(options.requireEmailOtp);
  let emailError: 'email_required' | 'email_invalid' | null = null;
  if (needsEmail && !emailTrimmed) {
    emailError = 'email_required';
  } else if (emailTrimmed && !isValidSignerEmail(emailTrimmed)) {
    emailError = 'email_invalid';
  }

  const phoneTrimmed = values.phone.trim();
  const phoneError: 'phone_invalid' | null =
    phoneTrimmed.length > 0 &&
    (phoneTrimmed.length < PHONE_MIN_CHARS || phoneTrimmed.length > PHONE_MAX_CHARS)
      ? 'phone_invalid'
      : null;

  const mstTrimmed = values.mst.trim();
  let mstError: VietnamMstErrorCode | null = null;
  let mstChecksumWarning = false;
  let normalizedMst = '';
  if (mstTrimmed) {
    const mstResult = validateVietnamMst(mstTrimmed);
    if (!mstResult.valid) {
      mstError = mstResult.errorCode;
    } else {
      normalizedMst = mstResult.normalized;
      mstChecksumWarning = mstResult.checksumValid === false;
    }
  }

  return {
    titleError,
    nameError,
    emailError,
    phoneError,
    mstError,
    mstChecksumWarning,
    normalizedMst,
    valid:
      titleError === null &&
      nameError === null &&
      emailError === null &&
      phoneError === null &&
      mstError === null,
  };
}

class ScopeAbortedError extends Error {
  constructor() {
    super('CLONE_SCOPE_ABORTED');
    this.name = 'ScopeAbortedError';
  }
}

export type ExecuteCloneForCounterpartyResult =
  | { readonly cancelled: true }
  | {
      readonly cancelled: false;
      readonly envelopeId: string;
      readonly swapped: boolean;
      readonly partialWarning: boolean;
    };

export interface ExecuteCloneForCounterpartyInput {
  readonly sourceEnvelopeId: string;
  readonly resumeDraftEnvelopeId?: string | null | undefined;
  readonly onDraftCreated?: ((envelopeId: string) => void) | undefined;
  readonly onSignerAdded?: (() => void) | undefined;
  readonly newTitle: string;
  readonly sourceSigners: readonly SignSignerRecord[];
  readonly targetSignerId: string | null;
  readonly canSwap: boolean;
  readonly counterparty: {
    readonly name: string;
    readonly email: string;
    readonly phone: string;
    readonly mst: string;
    readonly deliveryMode: SignDeliveryMode;
  };
  readonly pinnedOrgSlug: string | null;
  readonly requestGen: number;
  readonly getActiveOrg: () => string | null;
  readonly getOpenGen: () => number;
  readonly isMounted: () => boolean;
  readonly readSessionId: () => Promise<string | null>;
  readonly duplicateEnvelope: (
    input: { envelopeId: string; title: string },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ envelopeId: string }>;
  readonly getEnvelope: (
    envelopeId: string,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{
    signers: readonly SignSignerRecord[];
    fields: readonly SignCloneFieldLike[];
  }>;
  readonly addSigner: (
    input: {
      envelopeId: string;
      routingOrder?: number;
      signerRole: SignSignerRecord['signerRole'];
      roleLabel?: string;
      name: string;
      email?: string | null;
      phone?: string | null;
      deliveryMode: SignDeliveryMode;
      requireEmailOtp: boolean;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ signerId: string }>;
  readonly setFields: (
    envelopeId: string,
    fields: Parameters<typeof signApi.setFields>[1],
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<unknown>;
  readonly removeSigner: (
    envelopeId: string,
    signerId: string,
    options?: { onlyIfNoFields?: boolean },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<unknown>;
}

/**
 * Executes the multi-step clone-and-swap flow with strict org/session scope fencing
 * before every single network write (#12657 safety pattern).
 * Guarantees:
 * - Zero cross-org writes if the user switches workspace mid-flight.
 * - Zero cross-session writes if the auth session rotates mid-flight.
 * - Old counterparty name, email, phone, and MST are never copied to the new signer.
 */
export async function executeCloneForCounterparty(
  input: ExecuteCloneForCounterpartyInput,
): Promise<ExecuteCloneForCounterpartyResult> {
  const { pinnedOrgSlug, requestGen } = input;
  const isSyncScopeCurrent = (): boolean => {
    if (!input.isMounted()) return false;
    if (input.getOpenGen() !== requestGen) return false;
    return input.getActiveOrg() === pinnedOrgSlug;
  };

  if (!isSyncScopeCurrent()) {
    return { cancelled: true };
  }

  let pinnedSessionId: string | null;
  try {
    pinnedSessionId = await input.readSessionId();
  } catch (err) {
    if (!isSyncScopeCurrent()) return { cancelled: true };
    throw err instanceof SignSessionUnverifiedError ? err : new SignSessionUnverifiedError();
  }
  if (!isSyncScopeCurrent()) {
    return { cancelled: true };
  }

  const verifyScopeBeforeWrite = async (): Promise<boolean> => {
    if (!isSyncScopeCurrent()) return false;
    let liveSessionId: string | null;
    try {
      liveSessionId = await input.readSessionId();
    } catch (err) {
      if (!isSyncScopeCurrent()) return false;
      throw err instanceof SignSessionUnverifiedError ? err : new SignSessionUnverifiedError();
    }
    if (!isSyncScopeCurrent()) return false;
    if (liveSessionId !== pinnedSessionId) {
      throw new SignSessionMismatchError();
    }
    return true;
  };

  let duplicatedEnvelopeId: string | null = input.resumeDraftEnvelopeId?.trim() || null;
  if (!duplicatedEnvelopeId) {
    try {
      const dup = await input.duplicateEnvelope(
        {
          envelopeId: input.sourceEnvelopeId,
          title: input.newTitle.trim(),
        },
        pinnedOrgSlug,
        pinnedSessionId,
      );
      duplicatedEnvelopeId = dup.envelopeId;
      input.onDraftCreated?.(dup.envelopeId);
    } catch (err) {
      if (!isSyncScopeCurrent()) {
        return { cancelled: true };
      }
      throw err;
    }
  }

  if (!(await verifyScopeBeforeWrite())) {
    return { cancelled: true };
  }

  const targetSigner =
    input.canSwap && input.targetSignerId
      ? (input.sourceSigners.find((signer) => signer.id === input.targetSignerId) ?? null)
      : null;

  const trimmedName = input.counterparty.name.trim();
  const trimmedEmail = input.counterparty.email.trim();
  const trimmedPhone = input.counterparty.phone.trim();

  // Case A: source envelope has no signers at all; add the new counterparty directly if provided.
  if (input.sourceSigners.length === 0) {
    if (!trimmedName) {
      return { cancelled: false, envelopeId: duplicatedEnvelopeId, swapped: false, partialWarning: false };
    }
    try {
      const freshRoleLabel = buildFreshCounterpartyRoleLabel(null, input.counterparty.mst);
      await input.addSigner(
        {
          envelopeId: duplicatedEnvelopeId,
          routingOrder: 1,
          signerRole: 'signer',
          ...(freshRoleLabel ? { roleLabel: freshRoleLabel } : {}),
          name: trimmedName,
          ...(trimmedEmail ? { email: trimmedEmail } : {}),
          ...(trimmedPhone ? { phone: trimmedPhone } : {}),
          deliveryMode: input.counterparty.deliveryMode,
          requireEmailOtp: false,
        },
        pinnedOrgSlug,
        pinnedSessionId,
      );
      if (!isSyncScopeCurrent()) {
        return { cancelled: true };
      }
      return { cancelled: false, envelopeId: duplicatedEnvelopeId, swapped: true, partialWarning: false };
    } catch (err) {
      if (!isSyncScopeCurrent()) {
        return { cancelled: true };
      }
      if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
        throw err;
      }
      return { cancelled: false, envelopeId: duplicatedEnvelopeId, swapped: false, partialWarning: true };
    }
  }

  // Case B: cannot swap (signer limit reached) or no target signer selected.
  if (!targetSigner) {
    return { cancelled: false, envelopeId: duplicatedEnvelopeId, swapped: false, partialWarning: false };
  }

  // Case C: swap the selected counterparty signer while preserving document & field layout.
  let signerAdded = false;
  try {
    const cloned = await input.getEnvelope(duplicatedEnvelopeId, pinnedOrgSlug, pinnedSessionId);
    if (!(await verifyScopeBeforeWrite())) {
      return { cancelled: true };
    }

    const oldClonedSignerId = matchClonedSignerId(
      input.sourceSigners,
      cloned.signers,
      targetSigner.id,
    );
    if (!oldClonedSignerId) {
      throw new Error('CLONE_SIGNER_MATCH_FAILED');
    }

    const freshRoleLabel = buildFreshCounterpartyRoleLabel(
      targetSigner.roleLabel,
      input.counterparty.mst,
    );

    const assertScopeOrAbort = async (): Promise<void> => {
      if (!(await verifyScopeBeforeWrite())) {
        throw new ScopeAbortedError();
      }
    };

    await swapClonedSigner({
      api: {
        setFields: async (targetId, nextFields) => {
          await assertScopeOrAbort();
          return input.setFields(targetId, nextFields, pinnedOrgSlug, pinnedSessionId);
        },
        removeSigner: async (targetId, signerId, options) => {
          await assertScopeOrAbort();
          return input.removeSigner(targetId, signerId, options, pinnedOrgSlug, pinnedSessionId);
        },
        getEnvelope: async (targetId) => {
          await assertScopeOrAbort();
          return input.getEnvelope(targetId, pinnedOrgSlug, pinnedSessionId);
        },
      },
      envelopeId: duplicatedEnvelopeId,
      oldClonedSignerId,
      currentFields: cloned.fields,
      addNewSigner: async () => {
        await assertScopeOrAbort();
        const added = await input.addSigner(
          {
            envelopeId: duplicatedEnvelopeId,
            routingOrder: targetSigner.routingOrder,
            signerRole: targetSigner.signerRole,
            ...(freshRoleLabel ? { roleLabel: freshRoleLabel } : {}),
            name: trimmedName,
            ...(trimmedEmail ? { email: trimmedEmail } : {}),
            ...(trimmedPhone ? { phone: trimmedPhone } : {}),
            deliveryMode: input.counterparty.deliveryMode,
            requireEmailOtp: Boolean(trimmedEmail) && targetSigner.requireEmailOtp,
          },
          pinnedOrgSlug,
          pinnedSessionId,
        );
        signerAdded = true;
        input.onSignerAdded?.();
        return added;
      },
    });

    if (!isSyncScopeCurrent()) {
      return { cancelled: true };
    }

    return {
      cancelled: false,
      envelopeId: duplicatedEnvelopeId,
      swapped: true,
      partialWarning: false,
    };
  } catch (err) {
    if (err instanceof ScopeAbortedError || !isSyncScopeCurrent()) {
      return { cancelled: true };
    }
    if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
      // Once addSigner has succeeded, never allow a blind retry that would add a duplicate
      // counterparty signer; surface the created draft with partialWarning instead.
      if (signerAdded) {
        return {
          cancelled: false,
          envelopeId: duplicatedEnvelopeId,
          swapped: false,
          partialWarning: true,
        };
      }
      throw err;
    }
    return {
      cancelled: false,
      envelopeId: duplicatedEnvelopeId,
      swapped: false,
      partialWarning: true,
    };
  }
}

export function CloneForCounterpartyModal({
  open,
  onOpenChange,
  triggerRef,
  orgSlug,
  envelopeId,
  envelopeTitle,
  envelopeStatus,
  canDuplicate,
  documentCount,
  signers,
  fields,
  onCompleted,
}: CloneForCounterpartyModalProps) {
  const t = useTranslations('sign.cloneCounterparty');
  const tRole = useTranslations('sign.signer.roles');
  const common = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const eligible = isCloneForCounterpartyEligible({ status: envelopeStatus, canDuplicate });
  const canSwap = canSwapWithinSignerLimit(signers.length, SIGN_MAX_SIGNERS);
  const defaultTargetSignerId = useMemo(
    () => selectDefaultCounterpartySignerId(signers),
    [signers],
  );

  const [targetSignerId, setTargetSignerId] = useState<string | null>(defaultTargetSignerId);
  const [title, setTitle] = useState(() =>
    buildFreshCounterpartyDefaultTitle(envelopeTitle, '', locale),
  );
  const [titleEdited, setTitleEdited] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [mst, setMst] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('email');
  const [touchedSubmit, setTouchedSubmit] = useState(false);
  const [mstTouched, setMstTouched] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resumingDraftId, setResumingDraftId] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const openGenRef = useRef(0);
  const mountedRef = useRef(true);
  const createdDraftIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openGenRef.current += 1;
      createdDraftIdRef.current = null;
    };
  }, []);

  useEffect(() => {
    openGenRef.current += 1;
    createdDraftIdRef.current = null;
    setResumingDraftId(null);
  }, [orgSlug]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      openGenRef.current += 1;
      createdDraftIdRef.current = null;
      setResumingDraftId(null);
      const nextTargetId = selectDefaultCounterpartySignerId(signers);
      const target = signers.find((signer) => signer.id === nextTargetId) ?? null;
      setTargetSignerId(nextTargetId);
      setTitle(buildFreshCounterpartyDefaultTitle(envelopeTitle, '', locale));
      setTitleEdited(false);
      // Always clear old counterparty details on open so zero stale PII leaks.
      setName('');
      setEmail('');
      setPhone('');
      setMst('');
      setDeliveryMode(target?.deliveryMode ?? 'email');
      setTouchedSubmit(false);
      setMstTouched(false);
      setSubmitError(null);
      setSubmitting(false);
    } else if (!open && wasOpenRef.current) {
      openGenRef.current += 1;
    }
    wasOpenRef.current = open;
  }, [open, envelopeTitle, signers, locale]);

  const targetSigner = useMemo(
    () => signers.find((signer) => signer.id === targetSignerId) ?? null,
    [signers, targetSignerId],
  );

  const requireCounterparty = canSwap || signers.length === 0;
  const validation = useMemo(
    () =>
      validateCloneCounterpartyForm(
        { title, name, email, phone, mst, deliveryMode },
        {
          requireCounterparty,
          requireEmailOtp: targetSigner?.requireEmailOtp ?? false,
        },
      ),
    [title, name, email, phone, mst, deliveryMode, requireCounterparty, targetSigner],
  );

  const fieldCountForTarget = useMemo(() => {
    if (!targetSignerId) return fields.length;
    return fields.filter((field) => field.signerId === targetSignerId).length;
  }, [fields, targetSignerId]);

  const handleClose = () => {
    if (submitting) return;
    if (createdDraftIdRef.current) {
      void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      createdDraftIdRef.current = null;
      setResumingDraftId(null);
    }
    openGenRef.current += 1;
    onOpenChange(false);
    window.setTimeout(() => {
      if (triggerRef?.current?.isConnected) {
        triggerRef.current.focus();
      }
    }, 0);
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    setSubmitError(null);
    if (!titleEdited && resumingDraftId === null) {
      setTitle(buildFreshCounterpartyDefaultTitle(envelopeTitle, nextName, locale));
    }
  };

  const handleTargetSignerChange = (nextId: string) => {
    const resolvedId = nextId || null;
    setTargetSignerId(resolvedId);
    const nextSigner = signers.find((signer) => signer.id === resolvedId) ?? null;
    if (nextSigner) {
      setDeliveryMode(nextSigner.deliveryMode);
    }
    setSubmitError(null);
  };

  const handleMstBlur = () => {
    setMstTouched(true);
    if (mst.trim()) {
      const checked = validateVietnamMst(mst);
      if (checked.valid) {
        setMst(checked.normalized);
      }
    }
  };

  const mstErrorText = (code: VietnamMstErrorCode | null): string | null => {
    if (!code) return null;
    switch (code) {
      case 'invalid_characters':
        return t('mstInvalidChars');
      case 'invalid_branch_suffix':
        return t('mstInvalidBranch');
      case 'individual_not_allowed':
        return t('mstIndividualNotAllowed');
      case 'invalid_length':
      case 'empty':
      default:
        return t('mstInvalidLength');
    }
  };

  const showMstError = (touchedSubmit || mstTouched) && validation.mstError !== null;
  const showTitleError = touchedSubmit && validation.titleError !== null;
  const showNameError = touchedSubmit && validation.nameError !== null;
  const showEmailError = touchedSubmit && validation.emailError !== null;
  const showPhoneError = touchedSubmit && validation.phoneError !== null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || !eligible) return;

    setTouchedSubmit(true);
    setMstTouched(true);
    setSubmitError(null);

    const check = validateCloneCounterpartyForm(
      { title, name, email, phone, mst, deliveryMode },
      {
        requireCounterparty,
        requireEmailOtp: targetSigner?.requireEmailOtp ?? false,
      },
    );
    if (!check.valid) {
      return;
    }
    if (check.normalizedMst && check.normalizedMst !== mst) {
      setMst(check.normalizedMst);
    }

    const pinnedOrgSlug = orgSlug ?? getCurrentOrg();
    const requestGen = openGenRef.current;
    setSubmitting(true);

    try {
      const result = await executeCloneForCounterparty({
        sourceEnvelopeId: envelopeId,
        resumeDraftEnvelopeId: createdDraftIdRef.current,
        onDraftCreated: (draftId) => {
          if (mountedRef.current && openGenRef.current === requestGen && getCurrentOrg() === pinnedOrgSlug) {
            createdDraftIdRef.current = draftId;
            setResumingDraftId(draftId);
          }
        },
        onSignerAdded: () => {
          createdDraftIdRef.current = null;
          setResumingDraftId(null);
        },
        newTitle: title,
        sourceSigners: signers,
        targetSignerId,
        canSwap,
        counterparty: {
          name,
          email,
          phone,
          mst: check.normalizedMst,
          deliveryMode,
        },
        pinnedOrgSlug,
        requestGen,
        getActiveOrg: getCurrentOrg,
        getOpenGen: () => openGenRef.current,
        isMounted: () => mountedRef.current,
        readSessionId: async () => {
          const verified = await readVerifiedSession();
          return verified.sessionId;
        },
        duplicateEnvelope: signApi.duplicateEnvelope,
        getEnvelope: signApi.getEnvelope,
        addSigner: signApi.addSigner,
        setFields: signApi.setFields,
        removeSigner: signApi.removeSigner,
      });

      if (result.cancelled) {
        return;
      }

      if (!mountedRef.current || openGenRef.current !== requestGen || getCurrentOrg() !== pinnedOrgSlug) {
        return;
      }

      createdDraftIdRef.current = null;
      setResumingDraftId(null);
      onCompleted({
        envelopeId: result.envelopeId,
        swapped: result.swapped,
        partialWarning: result.partialWarning,
      });
    } catch (err) {
      if (!mountedRef.current || openGenRef.current !== requestGen || getCurrentOrg() !== pinnedOrgSlug) {
        return;
      }
      if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
        setSubmitError(formatSignSessionError(err, locale));
      } else {
        setSubmitError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && openGenRef.current === requestGen) {
        setSubmitting(false);
      }
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
    >
      <DialogContent
        className="max-h-[85vh] min-w-0 overflow-y-auto sm:max-w-lg"
        closeLabel={common('close')}
        data-testid="sign-clone-for-counterparty-modal"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('dialogTitle')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('dialogDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sign-clone-cp-doc-count">
              {t('docsPreservedBadge', { count: String(Math.max(1, documentCount)) })}
            </Badge>
            <Badge variant="outline" data-testid="sign-clone-cp-field-count">
              {t('fieldsPreservedBadge', { count: String(fields.length) })}
            </Badge>
          </div>

          {canSwap || signers.length === 0 ? (
            <Alert data-testid="sign-clone-cp-cleared-notice">
              <AlertDescription className="[overflow-wrap:anywhere]">
                {t('clearedOldCounterpartyNotice')}
              </AlertDescription>
            </Alert>
          ) : null}

          {!canSwap && signers.length > 0 ? (
            <Alert data-testid="sign-clone-cp-limit-notice">
              <AlertDescription className="[overflow-wrap:anywhere]">
                {t('signerLimitNotice', { max: String(SIGN_MAX_SIGNERS) })}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>{t('titleLabel')}</Label>
            <Input
              id={`${idPrefix}-title`}
              name="clone_title"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleEdited(true);
                setSubmitError(null);
              }}
              placeholder={t('titlePlaceholder')}
              maxLength={280}
              required
              disabled={submitting || resumingDraftId !== null}
              className="min-h-11"
              aria-invalid={showTitleError || undefined}
              aria-describedby={showTitleError ? `${idPrefix}-title-err` : undefined}
              data-testid="sign-clone-cp-title-input"
            />
            {showTitleError ? (
              <div id={`${idPrefix}-title-err`}>
                <ErrorText>{t('titleRequired')}</ErrorText>
              </div>
            ) : null}
          </div>

          {canSwap && signers.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-slot`}>{t('replaceSlotLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-slot`}
                name="target_signer_id"
                value={targetSignerId ?? ''}
                disabled={submitting}
                className="min-h-11"
                onChange={(e) => handleTargetSignerChange(e.target.value)}
                data-testid="sign-clone-cp-slot-select"
              >
                {signers.map((signer, index) => {
                  const cleanRole = stripMstFromRoleLabel(signer.roleLabel) || tRole(signer.signerRole);
                  const step = signer.routingOrder > 0 ? signer.routingOrder : index + 1;
                  const sameStepCount = signers.filter((item) => item.routingOrder === signer.routingOrder).length;
                  const roleDisplay = sameStepCount > 1 ? `${cleanRole} (#${index + 1})` : cleanRole;
                  return (
                    <NativeSelectOption key={signer.id} value={signer.id}>
                      {t('slotOptionLabel', {
                        index: String(step),
                        role: roleDisplay,
                      })}
                    </NativeSelectOption>
                  );
                })}
              </NativeSelect>
              <p className="text-xs text-muted-foreground">
                {t('slotFieldsHint', { count: String(fieldCountForTarget) })}
              </p>
            </div>
          ) : null}

          {requireCounterparty ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <p className="text-sm font-medium text-foreground">{t('newCounterpartyHeading')}</p>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-name`}>{t('nameLabel')}</Label>
                  <Input
                    id={`${idPrefix}-name`}
                    name="counterparty_name"
                    autoComplete="name"
                    value={name}
                    onChange={(e) => handleNameChange(e.target.value)}
                    placeholder={t('namePlaceholder')}
                    maxLength={200}
                    required
                    disabled={submitting}
                    className="min-h-11"
                    aria-invalid={showNameError || undefined}
                    aria-describedby={showNameError ? `${idPrefix}-name-err` : undefined}
                    data-testid="sign-clone-cp-name-input"
                  />
                  {showNameError ? (
                    <div id={`${idPrefix}-name-err`}>
                      <ErrorText>{t('nameRequired')}</ErrorText>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-email`}>{t('emailLabel')}</Label>
                  <Input
                    id={`${idPrefix}-email`}
                    name="counterparty_email"
                    type="email"
                    autoComplete="email"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setSubmitError(null);
                    }}
                    placeholder={t('emailPlaceholder')}
                    maxLength={254}
                    required={deliveryMode === 'email' || Boolean(targetSigner?.requireEmailOtp)}
                    disabled={submitting}
                    className="min-h-11"
                    aria-invalid={showEmailError || undefined}
                    aria-describedby={showEmailError ? `${idPrefix}-email-err` : undefined}
                    data-testid="sign-clone-cp-email-input"
                  />
                  {showEmailError ? (
                    <div id={`${idPrefix}-email-err`}>
                      <ErrorText>
                        {validation.emailError === 'email_required'
                          ? t('emailRequired')
                          : t('emailInvalid')}
                      </ErrorText>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-mst`}>{t('mstLabel')}</Label>
                  <Input
                    id={`${idPrefix}-mst`}
                    name="counterparty_mst"
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={mst}
                    onChange={(e) => {
                      setMst(e.target.value);
                      setSubmitError(null);
                    }}
                    onBlur={handleMstBlur}
                    placeholder={t('mstPlaceholder')}
                    maxLength={20}
                    disabled={submitting}
                    className="min-h-11"
                    aria-invalid={showMstError || undefined}
                    aria-describedby={`${idPrefix}-mst-hint`}
                    data-testid="sign-clone-cp-mst-input"
                  />
                  {showMstError ? (
                    <div id={`${idPrefix}-mst-hint`}>
                      <ErrorText>{mstErrorText(validation.mstError)}</ErrorText>
                    </div>
                  ) : validation.mstChecksumWarning ? (
                    <p
                      id={`${idPrefix}-mst-hint`}
                      className="text-xs text-muted-foreground"
                      data-testid="sign-clone-cp-mst-checksum-warn"
                    >
                      {t('mstChecksumWarning')}
                    </p>
                  ) : (
                    <p id={`${idPrefix}-mst-hint`} className="text-xs text-muted-foreground">
                      {t('mstHint')}
                    </p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-delivery`}>{t('deliveryLabel')}</Label>
                  <NativeSelect
                    id={`${idPrefix}-delivery`}
                    name="counterparty_delivery"
                    value={deliveryMode}
                    disabled={submitting}
                    className="min-h-11"
                    onChange={(e) => setDeliveryMode(e.target.value as SignDeliveryMode)}
                    data-testid="sign-clone-cp-delivery-select"
                  >
                    <NativeSelectOption value="email">{t('deliveryEmail')}</NativeSelectOption>
                    <NativeSelectOption value="link">{t('deliveryLink')}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-phone`}>{t('phoneLabel')}</Label>
                  <Input
                    id={`${idPrefix}-phone`}
                    name="counterparty_phone"
                    type="tel"
                    autoComplete="tel"
                    value={phone}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      setSubmitError(null);
                    }}
                    placeholder={t('phonePlaceholder')}
                    maxLength={32}
                    disabled={submitting}
                    className="min-h-11"
                    aria-invalid={showPhoneError || undefined}
                    aria-describedby={showPhoneError ? `${idPrefix}-phone-err` : undefined}
                    data-testid="sign-clone-cp-phone-input"
                  />
                  {showPhoneError ? (
                    <div id={`${idPrefix}-phone-err`}>
                      <ErrorText>{t('phoneInvalid')}</ErrorText>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {resumingDraftId ? (
            <Alert data-testid="sign-clone-cp-resuming-notice">
              <AlertDescription className="[overflow-wrap:anywhere]">
                {t('resumingDraftNotice')}
              </AlertDescription>
            </Alert>
          ) : null}

          {submitError ? (
            <div className="[overflow-wrap:anywhere]">
              <ErrorText>{submitError}</ErrorText>
            </div>
          ) : null}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              className="min-h-11"
              onClick={handleClose}
              data-testid="sign-clone-cp-cancel-btn"
            >
              {common('cancel')}
            </Button>
            <Button
              type="submit"
              loading={submitting}
              disabled={submitting || !eligible}
              className="min-h-11"
              data-testid="sign-clone-cp-submit-btn"
            >
              {submitting ? t('submittingButton') : t('submitButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
