// SPDX-License-Identifier: AGPL-3.0-only
// Compact pre-send readiness checklist and Vietnam phone/MST quick validator for draft eSign envelopes.
// Renders only on draft envelopes, runs 100% deterministically with AI off, and never alters server send gates.
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import type { SignSharedSummary } from '@ludy/kernel-contract';
import type { SignEnvelopeStatus, SignInspectStatus, SignRoutingMode } from '../../lib/sign-fields.ts';
import {
  evaluatePreSendReadiness,
  validateVietnamMobilePhone,
  validateVietnamTaxCodeInput,
  type PreSendCheckItem,
  type PreSendDocumentInput,
  type PreSendFieldInput,
  type PreSendJumpTarget,
  type PreSendSignerInput,
} from '../../lib/sign-presend-validator.ts';

interface PreSendReadinessCardProps {
  envelopeStatus: SignEnvelopeStatus;
  inspectStatus: SignInspectStatus | string;
  documents?: readonly PreSendDocumentInput[] | undefined;
  routingMode: SignRoutingMode | string;
  title: string;
  subject?: string | null | undefined;
  message?: string | null | undefined;
  expiresAt?: string | null | undefined;
  sharedSummary?: SignSharedSummary | null | undefined;
  fieldsDirty?: boolean | undefined;
  metaDirty?: boolean | undefined;
  signers: readonly PreSendSignerInput[];
  fields: readonly PreSendFieldInput[];
  nowMs?: number | undefined;
  defaultQuickCheckOpen?: boolean | undefined;
  onJumpToTarget?: ((target: PreSendJumpTarget) => void) | undefined;
}

function renderCheckMessage(
  t: ReturnType<typeof useTranslations<'sign.preSendValidator'>>,
  item: PreSendCheckItem,
): string {
  switch (item.code) {
    case 'MISSING_SIGNATURE_FIELD':
      return t('checks.MISSING_SIGNATURE_FIELD', { name: String(item.params?.name ?? item.detail) });
    case 'MISSING_CHOICE_OPTIONS':
      return t('checks.MISSING_CHOICE_OPTIONS', { label: String(item.params?.label ?? item.detail) });
    case 'UNRESOLVED_PLACEHOLDER_META':
      return t('checks.UNRESOLVED_PLACEHOLDER_META', { detail: String(item.params?.detail ?? item.detail) });
    case 'UNRESOLVED_PLACEHOLDER_CONTENT':
      return t('checks.UNRESOLVED_PLACEHOLDER_CONTENT', { detail: String(item.params?.detail ?? item.detail) });
    case 'MISSING_SIGNER_EMAIL':
      return t('checks.MISSING_SIGNER_EMAIL', { name: String(item.params?.name ?? item.detail) });
    case 'INVALID_SIGNER_EMAIL':
      return t('checks.INVALID_SIGNER_EMAIL', {
        name: String(item.params?.name ?? ''),
        email: String(item.params?.email ?? item.detail),
      });
    case 'INVALID_VN_PHONE':
      return t('checks.INVALID_VN_PHONE', {
        name: String(item.params?.name ?? ''),
        phone: String(item.params?.phone ?? item.detail),
      });
    case 'DUPLICATE_SIGNER_EMAIL':
      return t('checks.DUPLICATE_SIGNER_EMAIL', { detail: String(item.params?.detail ?? item.detail) });
    case 'DUPLICATE_SIGNER_PHONE':
      return t('checks.DUPLICATE_SIGNER_PHONE', { detail: String(item.params?.detail ?? item.detail) });
    case 'INVALID_VN_TAX_CODE':
      return t('checks.INVALID_VN_TAX_CODE', { detail: String(item.params?.detail ?? item.detail) });
    case 'DUPLICATE_ROUTING_ORDER':
      return t('checks.DUPLICATE_ROUTING_ORDER', { detail: String(item.params?.detail ?? item.detail) });
    case 'ROUTING_ORDER_GAP':
      return t('checks.ROUTING_ORDER_GAP', { detail: String(item.params?.detail ?? item.detail) });
    case 'INSPECT_FAILED':
      return t('checks.INSPECT_FAILED');
    case 'INSPECT_PENDING':
      return t('checks.INSPECT_PENDING');
    case 'NO_SIGNERS':
      return t('checks.NO_SIGNERS');
    case 'UNSAVED_FIELD_CHANGES':
      return t('checks.UNSAVED_FIELD_CHANGES');
    case 'UNSAVED_META_CHANGES':
      return t('checks.UNSAVED_META_CHANGES');
    case 'ADVISORY_MISSING_DATE_FIELD':
      return t('checks.ADVISORY_MISSING_DATE_FIELD');
    case 'ENVELOPE_EXPIRED':
      return t('checks.ENVELOPE_EXPIRED');
    case 'EXPIRING_SOON':
      return t('checks.EXPIRING_SOON');
    case 'NO_EXPIRY_SET':
      return t('checks.NO_EXPIRY_SET');
  }
}

function renderMstKindLabel(
  t: ReturnType<typeof useTranslations<'sign.preSendValidator'>>,
  kind: 'enterprise' | 'branch' | 'individual',
): string {
  switch (kind) {
    case 'enterprise':
      return t('mstKinds.enterprise');
    case 'branch':
      return t('mstKinds.branch');
    case 'individual':
      return t('mstKinds.individual');
  }
}

export function PreSendReadinessCard({
  envelopeStatus,
  inspectStatus,
  documents,
  routingMode,
  title,
  subject,
  message,
  expiresAt,
  sharedSummary,
  fieldsDirty = false,
  metaDirty = false,
  signers,
  fields,
  nowMs,
  defaultQuickCheckOpen = false,
  onJumpToTarget,
}: PreSendReadinessCardProps) {
  const t = useTranslations('sign.preSendValidator');
  const idPrefix = useId();
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const [quickCheckOpen, setQuickCheckOpen] = useState<boolean>(defaultQuickCheckOpen);
  const [phoneInput, setPhoneInput] = useState('');
  const [mstInput, setMstInput] = useState('');

  const report = useMemo(
    () =>
      evaluatePreSendReadiness({
        inspectStatus,
        documents,
        routingMode,
        title,
        subject,
        message,
        expiresAt,
        sharedSummary,
        fieldsDirty,
        metaDirty,
        signers,
        fields,
        nowMs,
      }),
    [
      inspectStatus,
      documents,
      routingMode,
      title,
      subject,
      message,
      expiresAt,
      sharedSummary,
      fieldsDirty,
      metaDirty,
      signers,
      fields,
      nowMs,
    ],
  );

  const phoneResult = useMemo(() => validateVietnamMobilePhone(phoneInput), [phoneInput]);
  const mstResult = useMemo(() => validateVietnamTaxCodeInput(mstInput), [mstInput]);

  if (envelopeStatus !== 'draft') {
    return null;
  }

  const expanded = manualExpanded ?? report.blockerCount > 0;
  const showChecklist = report.items.length > 0 && expanded;
  const hasPhoneInput = phoneInput.trim().length > 0;
  const hasMstInput = mstInput.trim().length > 0;
  const phoneInputId = `${idPrefix}-phone`;
  const phoneFeedbackId = `${idPrefix}-phone-feedback`;
  const mstInputId = `${idPrefix}-mst`;
  const mstFeedbackId = `${idPrefix}-mst-feedback`;
  const checklistId = `${idPrefix}-checklist`;
  const quickCheckPanelId = `${idPrefix}-quick-check`;

  const summaryLine =
    report.blockerCount === 0 && report.warningCount === 0
      ? t('allClearSummary')
      : report.blockerCount === 0
        ? t('readyWithWarningsSummary', { count: String(report.warningCount) })
        : null;

  return (
    <Card data-testid="sign-presend-readiness-card">
      <CardHeader className="py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <NavIcon name="signVerify" className="size-4 text-muted-foreground" />
            <CardTitle className="text-sm font-semibold">{t('title')}</CardTitle>
            {report.blockerCount > 0 ? (
              <Badge variant="destructive" data-testid="sign-presend-status-badge">
                {t('statusBlockers', { count: String(report.blockerCount) })}
              </Badge>
            ) : report.warningCount > 0 ? (
              <Badge variant="warning" data-testid="sign-presend-status-badge">
                {t('statusWarnings', { count: String(report.warningCount) })}
              </Badge>
            ) : (
              <Badge variant="success" data-testid="sign-presend-status-badge">
                {t('statusReady')}
              </Badge>
            )}
            {report.blockerCount > 0 && report.warningCount > 0 ? (
              <Badge variant="warning" data-testid="sign-presend-warning-badge">
                {t('statusWarnings', { count: String(report.warningCount) })}
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs max-md:min-h-11"
              aria-expanded={quickCheckOpen}
              aria-controls={quickCheckOpen ? quickCheckPanelId : undefined}
              onClick={() => setQuickCheckOpen((prev) => !prev)}
              data-testid="sign-presend-quick-check-toggle"
            >
              {t('quickCheckToggle')}
            </Button>
            {report.items.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2 text-xs max-md:min-h-11"
                aria-expanded={showChecklist}
                aria-controls={showChecklist ? checklistId : undefined}
                onClick={() => setManualExpanded(!showChecklist)}
                data-testid="sign-presend-toggle-btn"
              >
                <span>{showChecklist ? t('collapseList') : t('expandList', { count: String(report.items.length) })}</span>
                <NavIcon name={showChecklist ? 'expand' : 'chevronRight'} className="size-3.5" />
              </Button>
            ) : null}
          </div>
        </div>

        {!showChecklist && summaryLine ? (
          <p className="pt-1 text-xs text-muted-foreground" data-testid="sign-presend-summary-line">
            {summaryLine}
          </p>
        ) : null}
      </CardHeader>

      {showChecklist || quickCheckOpen ? (
        <CardContent className="space-y-3 pt-0 pb-3">
          {showChecklist ? (
            <ul id={checklistId} className="space-y-1.5" data-testid="sign-presend-checklist">
              {report.items.map((item) => {
                const jumpTarget = item.jumpTarget;
                const itemTextId = `${idPrefix}-item-${item.id}`;
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/25 px-2.5 py-2 text-xs"
                    data-testid={`sign-presend-item-${item.code}`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <Badge
                        variant={item.severity === 'blocker' ? 'destructive' : 'warning'}
                        className="mt-0.5 shrink-0"
                      >
                        {item.severity === 'blocker' ? t('severity.blocker') : t('severity.warning')}
                      </Badge>
                      <span id={itemTextId} className="min-w-0 text-foreground">
                        {renderCheckMessage(t, item)}
                      </span>
                    </div>
                    {jumpTarget && onJumpToTarget ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 px-2.5 text-xs max-md:min-h-11 max-md:min-w-11"
                        aria-describedby={itemTextId}
                        onClick={() => onJumpToTarget(jumpTarget)}
                        data-testid={`sign-presend-jump-${item.code}`}
                      >
                        {t('jumpButton')}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {quickCheckOpen ? (
            <div
              id={quickCheckPanelId}
              className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3"
              data-testid="sign-presend-quick-check-panel"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">{t('quickCheckTitle')}</p>
                {hasPhoneInput || hasMstInput ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs max-md:min-h-11 max-md:min-w-11"
                    onClick={() => {
                      setPhoneInput('');
                      setMstInput('');
                    }}
                    data-testid="sign-presend-quick-check-clear"
                  >
                    {t('quickCheckClear')}
                  </Button>
                ) : null}
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={phoneInputId} className="text-xs">
                    {t('quickCheckPhoneLabel')}
                  </Label>
                  <Input
                    id={phoneInputId}
                    type="tel"
                    inputMode="tel"
                    className="max-md:min-h-11"
                    value={phoneInput}
                    placeholder={t('quickCheckPhonePlaceholder')}
                    aria-invalid={hasPhoneInput ? !phoneResult.valid : false}
                    aria-describedby={hasPhoneInput ? phoneFeedbackId : undefined}
                    onChange={(event) => setPhoneInput(event.target.value)}
                    data-testid="sign-presend-quick-phone-input"
                  />
                  <p
                    id={phoneFeedbackId}
                    role="status"
                    aria-live="polite"
                    className={
                      hasPhoneInput
                        ? phoneResult.valid
                          ? 'text-xs text-success'
                          : 'text-xs text-destructive'
                        : 'sr-only'
                    }
                    data-testid="sign-presend-quick-phone-result"
                  >
                    {hasPhoneInput
                      ? phoneResult.valid && phoneResult.normalized
                        ? t('quickCheckPhoneValid', { normalized: phoneResult.normalized })
                        : t('quickCheckPhoneInvalid')
                      : ''}
                  </p>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={mstInputId} className="text-xs">
                    {t('quickCheckMstLabel')}
                  </Label>
                  <Input
                    id={mstInputId}
                    type="text"
                    className="max-md:min-h-11"
                    value={mstInput}
                    placeholder={t('quickCheckMstPlaceholder')}
                    aria-invalid={hasMstInput ? !mstResult.valid : false}
                    aria-describedby={hasMstInput ? mstFeedbackId : undefined}
                    onChange={(event) => setMstInput(event.target.value)}
                    data-testid="sign-presend-quick-mst-input"
                  />
                  <p
                    id={mstFeedbackId}
                    role="status"
                    aria-live="polite"
                    className={
                      hasMstInput
                        ? mstResult.valid
                          ? 'text-xs text-success'
                          : 'text-xs text-destructive'
                        : 'sr-only'
                    }
                    data-testid="sign-presend-quick-mst-result"
                  >
                    {hasMstInput
                      ? mstResult.valid && mstResult.normalized && mstResult.kind
                        ? t('quickCheckMstValid', {
                            kind: renderMstKindLabel(t, mstResult.kind),
                            normalized: mstResult.normalized,
                          })
                        : mstResult.reason === 'invalid_checksum'
                          ? t('quickCheckMstInvalidChecksum')
                          : t('quickCheckMstInvalidFormat')
                      : ''}
                  </p>
                </div>
              </div>
            </div>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}
