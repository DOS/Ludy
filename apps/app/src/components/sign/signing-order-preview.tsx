// SPDX-License-Identifier: AGPL-3.0-only
// Visual signing-order flow preview and parallel/sequential summary for draft eSign envelopes (#12730).
// Runs 100% deterministically with AI off and never alters server routing or send gates.
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import {
  signerChipStyle,
  type SignDeliveryMode,
  type SignRoutingMode,
  type SignSignerRole,
} from '../../lib/sign-fields.ts';

export interface SigningOrderPreviewSigner {
  id: string;
  name: string;
  email?: string | null | undefined;
  routingOrder: number;
  signerRole: SignSignerRole;
  roleLabel?: string | null | undefined;
  deliveryMode?: SignDeliveryMode | undefined;
}

export interface SigningOrderStep {
  stepNumber: number;
  routingOrder: number;
  isParallelGroup: boolean;
  signers: readonly SigningOrderPreviewSigner[];
}

export interface SigningOrderFlowModel {
  routingMode: SignRoutingMode;
  steps: readonly SigningOrderStep[];
  ccRecipients: readonly SigningOrderPreviewSigner[];
  activeSignerCount: number;
  totalRecipientCount: number;
  hasDuplicateOrders: boolean;
}

/**
 * Pure deterministic builder that transforms a signer list and routing mode
 * into ordered visual steps plus post-completion CC recipients.
 */
export function buildSigningOrderFlow(
  signers: readonly SigningOrderPreviewSigner[],
  routingMode: SignRoutingMode,
): SigningOrderFlowModel {
  const activeSigners: SigningOrderPreviewSigner[] = [];
  const ccRecipients: SigningOrderPreviewSigner[] = [];

  for (const signer of signers) {
    if (signer.signerRole === 'cc') {
      ccRecipients.push(signer);
    } else {
      activeSigners.push(signer);
    }
  }

  if (activeSigners.length === 0) {
    return {
      routingMode,
      steps: [],
      ccRecipients,
      activeSignerCount: 0,
      totalRecipientCount: signers.length,
      hasDuplicateOrders: false,
    };
  }

  if (routingMode === 'parallel') {
    return {
      routingMode,
      steps: [
        {
          stepNumber: 1,
          routingOrder: 1,
          isParallelGroup: activeSigners.length > 1,
          signers: activeSigners,
        },
      ],
      ccRecipients,
      activeSignerCount: activeSigners.length,
      totalRecipientCount: signers.length,
      hasDuplicateOrders: false,
    };
  }

  // Sequential mode: sort stably by routingOrder ascending, then group identical orders.
  const indexed = activeSigners.map((signer, index) => ({ signer, index }));
  indexed.sort((a, b) => {
    const orderDiff = a.signer.routingOrder - b.signer.routingOrder;
    return orderDiff !== 0 ? orderDiff : a.index - b.index;
  });

  const groups: Array<{ routingOrder: number; signers: SigningOrderPreviewSigner[] }> = [];
  for (const entry of indexed) {
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.routingOrder === entry.signer.routingOrder) {
      lastGroup.signers.push(entry.signer);
    } else {
      groups.push({
        routingOrder: entry.signer.routingOrder,
        signers: [entry.signer],
      });
    }
  }

  const steps: SigningOrderStep[] = groups.map((group, idx) => ({
    stepNumber: idx + 1,
    routingOrder: group.routingOrder,
    isParallelGroup: group.signers.length > 1,
    signers: group.signers,
  }));

  return {
    routingMode,
    steps,
    ccRecipients,
    activeSignerCount: activeSigners.length,
    totalRecipientCount: signers.length,
    hasDuplicateOrders: steps.some((step) => step.signers.length > 1),
  };
}

/**
 * Computes the next routingOrder list when moving an active (non-CC) signer
 * earlier (-1) or later (+1), skipping over any intervening CC recipients so
 * the visual signing order always changes deterministically.
 */
export function computeActiveSignerSwapOrders(
  signers: readonly SigningOrderPreviewSigner[],
  signerId: string,
  direction: -1 | 1,
): Array<{ signerId: string; routingOrder: number }> | null {
  const idx = signers.findIndex((signer) => signer.id === signerId);
  if (idx === -1 || signers[idx]?.signerRole === 'cc') return null;

  let swapIdx = idx + direction;
  while (swapIdx >= 0 && swapIdx < signers.length && signers[swapIdx]?.signerRole === 'cc') {
    swapIdx += direction;
  }
  if (swapIdx < 0 || swapIdx >= signers.length) return null;

  const reordered = [...signers];
  const current = reordered[idx]!;
  reordered[idx] = reordered[swapIdx]!;
  reordered[swapIdx] = current;
  return reordered.map((signer, orderIdx) => ({
    signerId: signer.id,
    routingOrder: orderIdx + 1,
  }));
}

export interface SigningOrderPreviewProps {
  signers: readonly SigningOrderPreviewSigner[];
  routingMode: SignRoutingMode;
  canEdit?: boolean | undefined;
  busy?: boolean | undefined;
  compact?: boolean | undefined;
  testIdPrefix?: string | undefined;
  onChangeRoutingMode?: ((mode: SignRoutingMode) => void) | undefined;
  onMoveSigner?: ((signerId: string, direction: -1 | 1) => void | Promise<void>) | undefined;
}

function StepConnectorArrow() {
  return (
    <div
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center text-muted-foreground"
    >
      <svg
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-4 sm:hidden"
      >
        <path d="M10 4v12" />
        <path d="m6 12 4 4 4-4" />
      </svg>
      <svg
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="hidden size-4 sm:block"
      >
        <path d="M4 10h12" />
        <path d="m12 6 4 4-4 4" />
      </svg>
    </div>
  );
}

function MoveEarlierIcon() {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4"
    >
      <path d="M10 15V5" />
      <path d="m6 9 4-4 4 4" />
    </svg>
  );
}

function MoveLaterIcon() {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4"
    >
      <path d="M10 5v10" />
      <path d="m6 11 4 4 4-4" />
    </svg>
  );
}

export function SigningOrderPreview({
  signers,
  routingMode,
  canEdit = false,
  busy = false,
  compact = false,
  testIdPrefix = 'signing-order-preview',
  onChangeRoutingMode,
  onMoveSigner,
}: SigningOrderPreviewProps) {
  const t = useTranslations('sign.signingOrderPreview');
  const [reordering, setReordering] = useState(false);
  const isBusy = busy || reordering;

  const flow = useMemo(() => buildSigningOrderFlow(signers, routingMode), [signers, routingMode]);
  const signerIndexById = useMemo(
    () => new Map(signers.map((signer, index) => [signer.id, index])),
    [signers],
  );
  const activeSignerIndexById = useMemo(() => {
    const map = new Map<string, number>();
    let activeIdx = 0;
    for (const signer of signers) {
      if (signer.signerRole !== 'cc') {
        map.set(signer.id, activeIdx);
        activeIdx += 1;
      }
    }
    return map;
  }, [signers]);

  const handleMove = async (signerId: string, direction: -1 | 1) => {
    if (!onMoveSigner || isBusy) return;
    setReordering(true);
    try {
      await onMoveSigner(signerId, direction);
    } finally {
      setReordering(false);
    }
  };

  const summaryText =
    flow.activeSignerCount <= 1
      ? flow.activeSignerCount === 1
        ? t('summarySingle')
        : null
      : routingMode === 'sequential'
        ? flow.steps.length === 1
          ? t('summarySequentialSingleStep', {
              signers: String(flow.activeSignerCount),
            })
          : t('summarySequential', {
              steps: String(flow.steps.length),
              signers: String(flow.activeSignerCount),
            })
        : t('summaryParallel', {
            signers: String(flow.activeSignerCount),
          });

  const hintText =
    flow.activeSignerCount === 1
      ? t('hintSingle')
      : routingMode === 'sequential'
        ? t('hintSequential')
        : t('hintParallel');

  const showModeToggle = Boolean(canEdit && onChangeRoutingMode);
  const showReorderControls = Boolean(
    canEdit && onMoveSigner && routingMode === 'sequential' && flow.activeSignerCount >= 2,
  );

  const headerContent = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {compact ? (
          <p className="text-sm font-semibold text-foreground" data-testid={`${testIdPrefix}-title`}>
            {t('title')}
          </p>
        ) : (
          <CardTitle className="text-sm font-semibold" data-testid={`${testIdPrefix}-title`}>
            {t('title')}
          </CardTitle>
        )}
        <Badge
          variant={routingMode === 'sequential' ? 'secondary' : 'outline'}
          data-testid={`${testIdPrefix}-mode-badge`}
        >
          {routingMode === 'sequential' ? t('modeSequential') : t('modeParallel')}
        </Badge>
      </div>

      {showModeToggle ? (
        <div
          role="group"
          aria-label={t('modeToggleGroupLabel')}
          className="flex flex-wrap items-center gap-1"
          data-testid={`${testIdPrefix}-mode-toggle`}
        >
          <Button
            type="button"
            size="sm"
            variant={routingMode === 'sequential' ? 'default' : 'outline'}
            className="min-h-11 px-3 text-xs sm:min-h-9"
            aria-pressed={routingMode === 'sequential'}
            disabled={isBusy}
            onClick={() => {
              if (routingMode !== 'sequential') {
                onChangeRoutingMode?.('sequential');
              }
            }}
            data-testid={`${testIdPrefix}-mode-sequential-btn`}
          >
            {t('modeSequential')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={routingMode === 'parallel' ? 'default' : 'outline'}
            className="min-h-11 px-3 text-xs sm:min-h-9"
            aria-pressed={routingMode === 'parallel'}
            disabled={isBusy}
            onClick={() => {
              if (routingMode !== 'parallel') {
                onChangeRoutingMode?.('parallel');
              }
            }}
            data-testid={`${testIdPrefix}-mode-parallel-btn`}
          >
            {t('modeParallel')}
          </Button>
        </div>
      ) : null}
    </div>
  );

  const bodyContent = (
    <div className="space-y-2.5">
      {flow.activeSignerCount === 0 ? (
        <p
          className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground"
          data-testid={`${testIdPrefix}-empty`}
        >
          {t('emptyHint')}
        </p>
      ) : (
        <>
          <div className="space-y-0.5">
            {summaryText ? (
              <p className="text-xs font-medium text-foreground" data-testid={`${testIdPrefix}-summary`}>
                {summaryText}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-hint`}>
              {hintText}
            </p>
          </div>

          {flow.hasDuplicateOrders ? (
            <p
              className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
              data-testid={`${testIdPrefix}-duplicate-order-note`}
            >
              {t('duplicateOrderWarning')}
            </p>
          ) : null}

          {routingMode === 'sequential' ? (
            <ol
              aria-label={t('listLabelSequential')}
              className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-stretch"
              data-testid={`${testIdPrefix}-steps`}
            >
              {flow.steps.map((step, stepIdx) => (
                <li
                  key={`step-${step.stepNumber}-${step.routingOrder}`}
                  className="flex flex-col gap-2 sm:flex-row sm:items-center"
                  data-testid={`${testIdPrefix}-step-${step.stepNumber}`}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 sm:min-w-44">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <Badge variant="outline" data-testid={`${testIdPrefix}-step-badge-${step.stepNumber}`}>
                        {t('stepLabel', { step: String(step.stepNumber) })}
                      </Badge>
                      {step.isParallelGroup ? (
                        <Badge variant="secondary">{t('sharedStepBadge')}</Badge>
                      ) : null}
                    </div>

                    <div className="space-y-1.5">
                      {step.signers.map((signer) => {
                        const originalIndex = signerIndexById.get(signer.id) ?? 0;
                        const activeIndex = activeSignerIndexById.get(signer.id) ?? 0;
                        const palette = signerChipStyle(originalIndex);
                        const canMoveEarlier = activeIndex > 0;
                        const canMoveLater = activeIndex < flow.activeSignerCount - 1;
                        return (
                          <div
                            key={signer.id}
                            className="flex items-start justify-between gap-2"
                            data-testid={`${testIdPrefix}-signer-${signer.id}`}
                          >
                            <div className="flex min-w-0 flex-1 items-start gap-2">
                              <span
                                className={cn('mt-1.5 size-2 shrink-0 rounded-full', palette.dot)}
                                aria-hidden="true"
                              />
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-xs font-medium text-foreground">
                                  {signer.name}
                                </p>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1">
                                  <Badge variant="secondary" className="text-xs">
                                    {t(`roles.${signer.signerRole}`)}
                                  </Badge>
                                  {signer.deliveryMode ? (
                                    <Badge variant="outline" className="text-xs">
                                      {signer.deliveryMode === 'email' ? t('deliveryEmail') : t('deliveryLink')}
                                    </Badge>
                                  ) : null}
                                  {signer.roleLabel ? (
                                    <span className="truncate text-xs text-muted-foreground">
                                      {signer.roleLabel}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            </div>

                            {showReorderControls ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 min-w-11 px-2"
                                  disabled={isBusy || !canMoveEarlier}
                                  aria-label={t('moveEarlierLabel', { name: signer.name })}
                                  onClick={() => void handleMove(signer.id, -1)}
                                  data-testid={`${testIdPrefix}-move-up-${signer.id}`}
                                >
                                  <MoveEarlierIcon />
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 min-w-11 px-2"
                                  disabled={isBusy || !canMoveLater}
                                  aria-label={t('moveLaterLabel', { name: signer.name })}
                                  onClick={() => void handleMove(signer.id, 1)}
                                  data-testid={`${testIdPrefix}-move-down-${signer.id}`}
                                >
                                  <MoveLaterIcon />
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {stepIdx < flow.steps.length - 1 ? <StepConnectorArrow /> : null}
                </li>
              ))}
            </ol>
          ) : (
            <ul
              aria-label={t('listLabelParallel')}
              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
              data-testid={`${testIdPrefix}-parallel-list`}
            >
              {flow.steps[0]?.signers.map((signer) => {
                const originalIndex = signerIndexById.get(signer.id) ?? 0;
                const palette = signerChipStyle(originalIndex);
                return (
                  <li
                    key={signer.id}
                    className="flex min-w-0 items-start justify-between gap-2 rounded-lg border border-border bg-card p-2.5"
                    data-testid={`${testIdPrefix}-signer-${signer.id}`}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2">
                      <span
                        className={cn('mt-1.5 size-2 shrink-0 rounded-full', palette.dot)}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-foreground">{signer.name}</p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1">
                          <Badge variant="secondary" className="text-xs">
                            {t(`roles.${signer.signerRole}`)}
                          </Badge>
                          {signer.deliveryMode ? (
                            <Badge variant="outline" className="text-xs">
                              {signer.deliveryMode === 'email' ? t('deliveryEmail') : t('deliveryLink')}
                            </Badge>
                          ) : null}
                          {signer.roleLabel ? (
                            <span className="truncate text-xs text-muted-foreground">
                              {signer.roleLabel}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <Badge variant="outline" className="shrink-0 text-xs">
                      {t('parallelBadge')}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          )}

          {flow.ccRecipients.length > 0 ? (
            <p
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid={`${testIdPrefix}-cc-footer`}
            >
              {t('ccFooter', {
                names: flow.ccRecipients.map((recipient) => recipient.name).join(', '),
              })}
            </p>
          ) : null}
        </>
      )}
    </div>
  );

  if (compact) {
    return (
      <section
        aria-label={t('title')}
        className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
        data-testid={testIdPrefix}
      >
        {headerContent}
        {bodyContent}
      </section>
    );
  }

  return (
    <Card data-testid={testIdPrefix}>
      <CardHeader className="py-3">{headerContent}</CardHeader>
      <CardContent className="pt-0 pb-3">{bodyContent}</CardContent>
    </Card>
  );
}
