// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Vietnam MST Auto-Fill & Tax-Status Shield chip (Wave 53D, #12996).
// Deterministic lookup via sign.counterparty.lookup_mst (CRM -> confirmed eSign -> #4988 tax_lookup):
//   - Blocks 12-digit personal CCCD before any network call (PDPL 91/2025/QH15).
//   - Auto-fills empty legal name / invoice address in 1 tap.
//   - Never overwrites non-empty user inputs without explicit 1-click confirmation.
//   - Surfaces a destructive "Cảnh báo: MST ngừng hoạt động" tax-status shield when reported.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SignCounterpartyMstLookupResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { validateVietnamMst } from '../../features/sign/vietnam-mst.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';

export interface MstLookupApplyPayload {
  readonly normalizedTaxCode: string;
  readonly legalName?: string | undefined;
  readonly address?: string | undefined;
}

export interface MstLookupChipProps {
  taxCode: string;
  currentName?: string | undefined;
  currentAddress?: string | undefined;
  /** Omit in read-only verification contexts (e.g. CSV/XLSX bulk preview rows). */
  onApply?: ((fields: MstLookupApplyPayload) => void) | undefined;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
  testIdPrefix?: string | undefined;
  lookupFn?: ((taxCode: string) => Promise<SignCounterpartyMstLookupResult>) | undefined;
}

interface PendingOverwriteState {
  readonly normalizedTaxCode: string;
  readonly legalName: string | null;
  readonly address: string | null;
  readonly nameConflict: boolean;
  readonly addressConflict: boolean;
}

function isBlank(value: string | null | undefined): boolean {
  return !value || value.trim() === '';
}

function normalizeCompare(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function MstLookupChip({
  taxCode,
  currentName,
  currentAddress,
  onApply,
  disabled = false,
  compact = false,
  testIdPrefix = 'mst-lookup',
  lookupFn,
}: MstLookupChipProps) {
  const t = useTranslations('sign.mstLookup');
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<{
    inputKey: string;
    result: SignCounterpartyMstLookupResult;
    autoFilled: boolean;
  } | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = useState<PendingOverwriteState | null>(null);

  const requestSeqRef = useRef(0);
  const aliveRef = useRef(true);
  const trimmedTaxCode = taxCode.trim();
  const currentKeyRef = useRef(trimmedTaxCode);
  currentKeyRef.current = trimmedTaxCode;
  const latestCurrentNameRef = useRef(currentName);
  latestCurrentNameRef.current = currentName;
  const latestCurrentAddressRef = useRef(currentAddress);
  latestCurrentAddressRef.current = currentAddress;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Clear stale error or overwrite prompt when the user edits the tax code.
  useEffect(() => {
    if (snapshot && snapshot.inputKey !== trimmedTaxCode) {
      setSnapshot(null);
      setPendingOverwrite(null);
    }
    if (errorText) {
      setErrorText(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedTaxCode]);

  // Removed unused supportsName/supportsAddress; latestCurrentNameRef/latestCurrentAddressRef are read post-await.

  const handleLookup = async () => {
    if (disabled || loading || !trimmedTaxCode) return;

    const validation = validateVietnamMst(trimmedTaxCode);
    if (!validation.valid) {
      setSnapshot(null);
      setPendingOverwrite(null);
      if (validation.errorCode === 'individual_not_allowed') {
        setErrorText(t('personalIdBlocked'));
      } else {
        setErrorText(t('invalidFormat'));
      }
      return;
    }

    const seq = ++requestSeqRef.current;
    const targetCode = validation.normalized;
    setLoading(true);
    setErrorText(null);
    setPendingOverwrite(null);

    try {
      const result = lookupFn
        ? await lookupFn(targetCode)
        : await signApi.lookupCounterpartyMst(targetCode);
      if (!aliveRef.current || requestSeqRef.current !== seq) return;
      if (
        currentKeyRef.current !== trimmedTaxCode &&
        currentKeyRef.current !== result.normalizedTaxCode
      ) {
        return;
      }

      if (!result.found) {
        setSnapshot({ inputKey: trimmedTaxCode, result, autoFilled: false });
        return;
      }

      const latestName = latestCurrentNameRef.current;
      const latestAddress = latestCurrentAddressRef.current;
      const incomingName = latestName !== undefined && result.legalName ? result.legalName.trim() : null;
      const incomingAddress = latestAddress !== undefined && result.address ? result.address.trim() : null;

      const nameConflict = Boolean(
        incomingName &&
          !isBlank(latestName) &&
          normalizeCompare(latestName) !== normalizeCompare(incomingName),
      );
      const addressConflict = Boolean(
        incomingAddress &&
          !isBlank(latestAddress) &&
          normalizeCompare(latestAddress) !== normalizeCompare(incomingAddress),
      );

      // Auto-fill only empty fields on 1 tap when onApply is provided; never overwrite non-empty user inputs silently.
      const autoName = onApply && incomingName && isBlank(latestName) ? incomingName : undefined;
      const autoAddress = onApply && incomingAddress && isBlank(latestAddress) ? incomingAddress : undefined;
      const shouldNormalizeCode = Boolean(onApply) && result.normalizedTaxCode !== trimmedTaxCode;

      if (onApply && (autoName !== undefined || autoAddress !== undefined || shouldNormalizeCode)) {
        onApply({
          normalizedTaxCode: result.normalizedTaxCode,
          ...(autoName !== undefined ? { legalName: autoName } : {}),
          ...(autoAddress !== undefined ? { address: autoAddress } : {}),
        });
      }

      if (onApply && (nameConflict || addressConflict)) {
        setPendingOverwrite({
          normalizedTaxCode: result.normalizedTaxCode,
          legalName: nameConflict ? incomingName : null,
          address: addressConflict ? incomingAddress : null,
          nameConflict,
          addressConflict,
        });
      }

      setSnapshot({
        inputKey: shouldNormalizeCode ? result.normalizedTaxCode : trimmedTaxCode,
        result,
        autoFilled: autoName !== undefined || autoAddress !== undefined,
      });
    } catch (err) {
      if (!aliveRef.current || requestSeqRef.current !== seq) return;
      setSnapshot(null);
      setPendingOverwrite(null);
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'CITIZEN_ID_NOT_ALLOWED') {
        setErrorText(t('personalIdBlocked'));
      } else if (code === 'INVALID_TAX_CODE') {
        setErrorText(t('invalidFormat'));
      } else {
        setErrorText(errorMessage(err));
      }
    } finally {
      if (aliveRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  };

  const handleConfirmOverwrite = () => {
    if (!pendingOverwrite || !onApply) return;
    onApply({
      normalizedTaxCode: pendingOverwrite.normalizedTaxCode,
      ...(pendingOverwrite.legalName ? { legalName: pendingOverwrite.legalName } : {}),
      ...(pendingOverwrite.address ? { address: pendingOverwrite.address } : {}),
    });
    setPendingOverwrite(null);
    setSnapshot((prev) => (prev ? { ...prev, autoFilled: true } : prev));
  };

  const sourceLabel = (source: SignCounterpartyMstLookupResult['source']): string | null => {
    switch (source) {
      case 'crm_party':
        return t('sourceCrm');
      case 'sign_history':
        return t('sourceSignHistory');
      case 'tax_cache':
        return t('sourceTaxCache');
      case 'tax_registry':
        return t('sourceTaxRegistry');
      case 'none':
        return null;
    }
  };

  const notFoundMessage = (result: SignCounterpartyMstLookupResult): string => {
    switch (result.externalLookupNote) {
      case 'disabled':
        return t('notFoundOffline');
      case 'org_disabled':
        return t('notFoundOrgDisabled');
      case 'rate_limited':
        return t('rateLimited');
      case 'unavailable':
        return t('unavailable');
      case 'household_skipped':
        return t('householdSkipped');
      default:
        return t('notFound');
    }
  };

  const visibleResult = snapshot?.result ?? null;
  const srcText = visibleResult ? sourceLabel(visibleResult.source) : null;

  return (
    <div
      className="min-w-0 space-y-1.5"
      data-testid={`${testIdPrefix}-container`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || loading || !trimmedTaxCode}
          loading={loading}
          className="min-h-11 shrink-0 px-2.5 text-xs sm:min-h-9"
          onClick={() => void handleLookup()}
          data-testid={`${testIdPrefix}-btn`}
        >
          {loading ? t('loading') : t('button')}
        </Button>

        {visibleResult?.found && (visibleResult.inactiveWarning || visibleResult.taxStatus === 'inactive') ? (
          <Badge
            variant="destructive"
            className="max-w-full whitespace-normal text-left text-xs [overflow-wrap:anywhere]"
            data-testid={`${testIdPrefix}-inactive-badge`}
          >
            {t('statusInactiveWarning')}
          </Badge>
        ) : visibleResult?.found && visibleResult.taxStatus === 'active' ? (
          <Badge
            variant="success"
            className="text-xs"
            data-testid={`${testIdPrefix}-active-badge`}
          >
            {t('statusActive')}
          </Badge>
        ) : visibleResult?.found ? (
          <Badge
            variant="outline"
            className="text-xs"
            data-testid={`${testIdPrefix}-unknown-badge`}
          >
            {t('statusUnknown')}
          </Badge>
        ) : null}

        {visibleResult?.found && srcText ? (
          <Badge
            variant="secondary"
            className="text-xs"
            data-testid={`${testIdPrefix}-source-badge`}
          >
            {srcText}
          </Badge>
        ) : null}
      </div>

      <div aria-live="polite" className="min-w-0 space-y-1.5">
        {errorText ? (
          <p
            role="alert"
            className="text-xs text-destructive [overflow-wrap:anywhere]"
            data-testid={`${testIdPrefix}-error`}
          >
            {errorText}
          </p>
        ) : null}

        {visibleResult && !visibleResult.found ? (
          <p
            role="status"
            className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
            data-testid={`${testIdPrefix}-not-found`}
          >
            {notFoundMessage(visibleResult)}
          </p>
        ) : null}

        {visibleResult?.found && (visibleResult.inactiveWarning || visibleResult.taxStatus === 'inactive') ? (
          <Alert
            variant="destructive"
            className="p-2.5"
            data-testid={`${testIdPrefix}-inactive-alert`}
          >
            <AlertDescription className="min-w-0 space-y-0.5 text-xs [overflow-wrap:anywhere]">
              <p className="font-semibold">{t('statusInactiveWarning')}</p>
              {visibleResult.taxStatusText ? (
                <p>{visibleResult.taxStatusText}</p>
              ) : null}
              <p>{t('inactiveAlertHint')}</p>
            </AlertDescription>
          </Alert>
        ) : null}

        {visibleResult?.found && !compact ? (
          <div
            className="min-w-0 space-y-1 rounded-md border border-border bg-muted/30 p-2 text-xs"
            data-testid={`${testIdPrefix}-summary`}
          >
            {visibleResult.legalName ? (
              <p className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-muted-foreground">{t('legalNameLabel')}: </span>
                <span className="font-medium text-foreground">{visibleResult.legalName}</span>
              </p>
            ) : null}
            {visibleResult.address ? (
              <p className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-muted-foreground">{t('addressLabel')}: </span>
                <span className="text-foreground">{visibleResult.address}</span>
              </p>
            ) : null}
            {snapshot?.autoFilled && !pendingOverwrite ? (
              <p
                role="status"
                className="text-primary"
                data-testid={`${testIdPrefix}-filled-notice`}
              >
                {t('filledNotice')}
              </p>
            ) : null}
          </div>
        ) : null}

        {pendingOverwrite ? (
          <div
            role="status"
            className="min-w-0 space-y-2 rounded-md border border-border bg-card p-2.5 text-xs"
            data-testid={`${testIdPrefix}-overwrite-prompt`}
          >
            <p className="font-medium text-foreground [overflow-wrap:anywhere]">
              {t('overwritePrompt')}
            </p>
            {pendingOverwrite.legalName ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                {t('legalNameLabel')}: <span className="font-medium text-foreground">{pendingOverwrite.legalName}</span>
              </p>
            ) : null}
            {pendingOverwrite.address ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                {t('addressLabel')}: <span className="font-medium text-foreground">{pendingOverwrite.address}</span>
              </p>
            ) : null}
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11 text-xs sm:min-h-9"
                onClick={handleConfirmOverwrite}
                data-testid={`${testIdPrefix}-confirm-overwrite-btn`}
              >
                {t('confirmOverwrite')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 text-xs sm:min-h-9"
                onClick={() => setPendingOverwrite(null)}
                data-testid={`${testIdPrefix}-keep-current-btn`}
              >
                {t('keepCurrent')}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
