// SPDX-License-Identifier: AGPL-3.0-only
// Compact collapsible Per-Signer Field Checklist & Unassigned-Signer Guard for Prepare Studio (#12700).
// 100% deterministic and AI-off: shows Signature, Date, and Text counts per signer, highlights any
// signer with 0 fields or no signature box, and provides 1-click Jump / Select Signer and Add Signature
// actions before Send.
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { signerChipStyle, type SignFieldType, type SignSignerRole } from '../../lib/sign-fields.ts';
import {
  compareStudioFieldsForJump,
  isSignatureBoxFieldType,
  normalizeStudioSignerRole,
  type StudioRoleBalanceFieldInput,
} from '../../features/sign/studio-role-balance.ts';

export interface StudioFieldChecklistSignerInput {
  readonly id: string;
  readonly name: string;
  readonly signerRole: SignSignerRole | string;
  readonly routingOrder?: number | undefined;
}

export interface StudioFieldChecklistFieldInput {
  readonly localId: string;
  readonly signerId: string;
  readonly fieldType: SignFieldType | string;
  readonly pageNumber: number;
  readonly required?: boolean | undefined;
  readonly xNorm?: number | undefined;
  readonly yNorm?: number | undefined;
  readonly documentId?: string | null | undefined;
  readonly docIndex?: number | undefined;
}

export interface ComputeStudioFieldChecklistInput {
  readonly signers: readonly StudioFieldChecklistSignerInput[];
  readonly fields: readonly StudioFieldChecklistFieldInput[];
  /** Optional subset of fields on the currently visible document in a multi-doc packet. */
  readonly activeDocFields?: readonly StudioFieldChecklistFieldInput[] | undefined;
}

export interface StudioFieldChecklistEntry {
  readonly signerId: string;
  readonly name: string;
  readonly signerRole: Exclude<SignSignerRole, 'cc'>;
  readonly routingOrder: number;
  readonly colorIndex: number;
  readonly totalFields: number;
  readonly signatureCount: number;
  readonly dateCount: number;
  readonly textCount: number;
  readonly hasZeroFields: boolean;
  readonly missingSignature: boolean;
  readonly needsAttention: boolean;
  readonly firstFieldId: string | null;
  readonly firstFieldPage: number | null;
  readonly firstFieldDocumentId: string | null;
  readonly firstFieldDocIndex: number | null;
  readonly firstFieldOnActiveDoc: boolean;
}

export interface StudioFieldChecklistSummary {
  readonly entries: readonly StudioFieldChecklistEntry[];
  readonly signerCount: number;
  readonly readySignerCount: number;
  readonly zeroFieldSignerIds: readonly string[];
  readonly zeroFieldSignerCount: number;
  readonly missingSignatureSignerIds: readonly string[];
  readonly missingSignatureCount: number;
  readonly firstUnassignedEntry: StudioFieldChecklistEntry | null;
  readonly allSignersReady: boolean;
}

interface SignerChecklistAccumulator {
  totalFields: number;
  signatureCount: number;
  dateCount: number;
  textCount: number;
  firstField: StudioFieldChecklistFieldInput | null;
}

function normalizeDisplayName(raw: string | null | undefined, index: number): string {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : `#${index + 1}`;
}

function normalizePageNumber(pageNumber: number): number {
  if (!Number.isFinite(pageNumber) || pageNumber < 1) return 1;
  return Math.floor(pageNumber);
}

function normalizeDocIndex(docIndex: number | undefined): number {
  if (docIndex === undefined || !Number.isFinite(docIndex) || docIndex < 1) return 1;
  return Math.floor(docIndex);
}

function pickEarlierField(
  current: StudioFieldChecklistFieldInput | null,
  candidate: StudioFieldChecklistFieldInput,
): StudioFieldChecklistFieldInput {
  if (!current) return candidate;
  return compareStudioFieldsForJump(
    candidate as StudioRoleBalanceFieldInput,
    current as StudioRoleBalanceFieldInput,
  ) < 0
    ? candidate
    : current;
}

export function computeStudioFieldChecklist(
  input: ComputeStudioFieldChecklistInput,
): StudioFieldChecklistSummary {
  const statsBySigner = new Map<string, SignerChecklistAccumulator>();
  for (const field of input.fields) {
    let acc = statsBySigner.get(field.signerId);
    if (!acc) {
      acc = {
        totalFields: 0,
        signatureCount: 0,
        dateCount: 0,
        textCount: 0,
        firstField: null,
      };
      statsBySigner.set(field.signerId, acc);
    }
    acc.totalFields += 1;
    if (isSignatureBoxFieldType(field.fieldType)) {
      acc.signatureCount += 1;
    } else if (field.fieldType === 'date') {
      acc.dateCount += 1;
    } else if (field.fieldType === 'text') {
      acc.textCount += 1;
    }
    acc.firstField = pickEarlierField(acc.firstField, field);
  }

  let firstActiveDocFieldBySigner: Map<string, StudioFieldChecklistFieldInput> | null = null;
  if (input.activeDocFields !== undefined) {
    firstActiveDocFieldBySigner = new Map<string, StudioFieldChecklistFieldInput>();
    for (const field of input.activeDocFields) {
      const prev = firstActiveDocFieldBySigner.get(field.signerId) ?? null;
      firstActiveDocFieldBySigner.set(field.signerId, pickEarlierField(prev, field));
    }
  }

  const entries: StudioFieldChecklistEntry[] = [];
  const zeroFieldSignerIds: string[] = [];
  const missingSignatureSignerIds: string[] = [];
  let signerCount = 0;
  let readySignerCount = 0;

  for (let idx = 0; idx < input.signers.length; idx += 1) {
    const signer = input.signers[idx];
    if (!signer) continue;

    const signerRole = normalizeStudioSignerRole(signer.signerRole);
    if (signerRole === 'cc') continue;

    const stats = statsBySigner.get(signer.id);
    const totalFields = stats?.totalFields ?? 0;
    const signatureCount = stats?.signatureCount ?? 0;
    const dateCount = stats?.dateCount ?? 0;
    const textCount = stats?.textCount ?? 0;

    const isSigner = signerRole === 'signer';
    const hasZeroFields = isSigner && totalFields === 0;
    const missingSignature = isSigner && signatureCount === 0;
    const needsAttention = hasZeroFields || missingSignature;

    if (isSigner) {
      signerCount += 1;
      if (hasZeroFields) zeroFieldSignerIds.push(signer.id);
      if (missingSignature) {
        missingSignatureSignerIds.push(signer.id);
      } else {
        readySignerCount += 1;
      }
    }

    const activeDocFirst = firstActiveDocFieldBySigner?.get(signer.id) ?? null;
    const chosenFirst = activeDocFirst ?? stats?.firstField ?? null;
    const firstFieldOnActiveDoc =
      chosenFirst !== null &&
      (input.activeDocFields === undefined || activeDocFirst !== null);

    entries.push({
      signerId: signer.id,
      name: normalizeDisplayName(signer.name, idx),
      signerRole,
      routingOrder: signer.routingOrder ?? idx + 1,
      colorIndex: idx,
      totalFields,
      signatureCount,
      dateCount,
      textCount,
      hasZeroFields,
      missingSignature,
      needsAttention,
      firstFieldId: chosenFirst ? chosenFirst.localId : null,
      firstFieldPage: chosenFirst ? normalizePageNumber(chosenFirst.pageNumber) : null,
      firstFieldDocumentId: chosenFirst ? (chosenFirst.documentId ?? null) : null,
      firstFieldDocIndex:
        chosenFirst && chosenFirst.docIndex !== undefined
          ? normalizeDocIndex(chosenFirst.docIndex)
          : null,
      firstFieldOnActiveDoc,
    });
  }

  const firstUnassignedEntry =
    entries.find((entry) => entry.hasZeroFields) ??
    entries.find((entry) => entry.missingSignature) ??
    null;

  return {
    entries,
    signerCount,
    readySignerCount,
    zeroFieldSignerIds,
    zeroFieldSignerCount: zeroFieldSignerIds.length,
    missingSignatureSignerIds,
    missingSignatureCount: missingSignatureSignerIds.length,
    firstUnassignedEntry,
    allSignersReady: missingSignatureSignerIds.length === 0,
  };
}

export interface StudioFieldChecklistProps {
  readonly signers: readonly StudioFieldChecklistSignerInput[];
  readonly fields: readonly StudioFieldChecklistFieldInput[];
  readonly activeDocFields?: readonly StudioFieldChecklistFieldInput[] | undefined;
  readonly activeSignerId: string | null;
  readonly onSelectSigner: (entry: StudioFieldChecklistEntry) => void;
  readonly onQuickAddSignature?: ((entry: StudioFieldChecklistEntry) => void) | undefined;
  readonly defaultExpanded?: boolean | undefined;
  readonly className?: string | undefined;
}

export function StudioFieldChecklist({
  signers,
  fields,
  activeDocFields,
  activeSignerId,
  onSelectSigner,
  onQuickAddSignature,
  defaultExpanded,
  className,
}: StudioFieldChecklistProps) {
  const t = useTranslations('sign.prepareStudio.fieldChecklist');
  const panelId = useId();

  const summary = useMemo(
    () =>
      computeStudioFieldChecklist({
        signers,
        fields,
        ...(activeDocFields !== undefined ? { activeDocFields } : {}),
      }),
    [signers, fields, activeDocFields],
  );

  const [expanded, setExpanded] = useState<boolean>(
    () => defaultExpanded ?? summary.missingSignatureCount > 0,
  );

  if (summary.entries.length === 0) {
    return null;
  }

  const hasSignerRole = summary.signerCount > 0;
  const firstUnassigned = summary.firstUnassignedEntry;

  return (
    <section
      aria-label={t('sectionLabel')}
      data-testid="studio-field-checklist"
      data-missing-count={String(summary.missingSignatureCount)}
      data-zero-field-count={String(summary.zeroFieldSignerCount)}
      className={cn(
        'mb-3 rounded-lg border bg-card shadow-xs',
        summary.missingSignatureCount > 0 ? 'border-warning/60' : 'border-border',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={panelId}
          data-testid="studio-field-checklist-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-xs font-semibold text-foreground motion-safe:transition-colors [@media(hover:hover)]:hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="truncate">{t('title')}</span>
            {hasSignerRole ? (
              <Badge
                variant={summary.missingSignatureCount > 0 ? 'warning' : 'success'}
                className="shrink-0 whitespace-nowrap text-xs tabular-nums"
                data-testid="studio-field-checklist-status-badge"
              >
                {summary.missingSignatureCount > 0
                  ? t('missingBadge', { count: summary.missingSignatureCount })
                  : t('readyBadge')}
              </Badge>
            ) : null}
            {hasSignerRole ? (
              <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                {t('coveredSummary', {
                  ready: String(summary.readySignerCount),
                  total: String(summary.signerCount),
                })}
              </span>
            ) : null}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            <span>{expanded ? t('collapseLabel') : t('expandLabel')}</span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className={cn('size-4 shrink-0 motion-safe:transition-transform', expanded && 'rotate-180')}
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </span>
        </button>
      </div>

      {expanded ? (
        <div
          id={panelId}
          data-testid="studio-field-checklist-panel"
          className="space-y-2 border-t border-border px-3 py-2.5"
        >
          {summary.missingSignatureCount > 0 && firstUnassigned ? (
            <div
              data-testid="studio-field-checklist-guard"
              className="flex flex-col gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
            >
              <p className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                {t('guardNotice', { count: summary.missingSignatureCount })}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-auto min-h-11 max-w-full shrink-0 whitespace-normal py-2 text-xs [overflow-wrap:anywhere]"
                data-testid="studio-field-checklist-guard-jump"
                onClick={() => onSelectSigner(firstUnassigned)}
              >
                {t('guardJumpButton', { name: firstUnassigned.name })}
              </Button>
            </div>
          ) : null}

          <ul className="space-y-1.5" data-testid="studio-field-checklist-list">
            {summary.entries.map((entry) => {
              const palette = signerChipStyle(entry.colorIndex);
              const isActive = entry.signerId === activeSignerId;
              const jumpOrSelectLabel =
                entry.firstFieldPage !== null
                  ? t('jumpToFieldButton', { page: String(entry.firstFieldPage) })
                  : t('selectSignerButton');

              return (
                <li
                  key={entry.signerId}
                  data-testid={`studio-checklist-row-${entry.signerId}`}
                  data-zero-fields={entry.hasZeroFields ? 'true' : 'false'}
                  data-missing-signature={entry.missingSignature ? 'true' : 'false'}
                  className={cn(
                    'flex flex-col gap-2 rounded-md border px-2.5 py-2 text-xs sm:flex-row sm:items-center sm:justify-between',
                    entry.hasZeroFields
                      ? 'border-warning/60 bg-warning/10'
                      : entry.missingSignature
                        ? 'border-warning/50 bg-warning/5'
                        : 'border-border bg-background',
                    isActive && 'ring-1 ring-inset ring-ring/50',
                  )}
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={cn('size-2.5 shrink-0 rounded-full', palette.dot)}
                      />
                      <span className="min-w-0 truncate font-medium text-foreground">
                        {entry.name}
                      </span>
                      {entry.signerRole === 'approver' ? (
                        <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-xs">
                          {t('approverRoleTag')}
                        </Badge>
                      ) : entry.hasZeroFields ? (
                        <Badge
                          variant="warning"
                          className="shrink-0 px-1.5 py-0 text-xs"
                          data-testid={`studio-checklist-zero-badge-${entry.signerId}`}
                        >
                          {t('zeroFieldsBadge')}
                        </Badge>
                      ) : entry.missingSignature ? (
                        <Badge
                          variant="warning"
                          className="shrink-0 px-1.5 py-0 text-xs"
                          data-testid={`studio-checklist-missing-sig-badge-${entry.signerId}`}
                        >
                          {t('missingSignatureBadge')}
                        </Badge>
                      ) : (
                        <Badge
                          variant="success"
                          className="shrink-0 px-1.5 py-0 text-xs"
                          data-testid={`studio-checklist-ready-badge-${entry.signerId}`}
                        >
                          {t('readyRowBadge')}
                        </Badge>
                      )}
                    </div>

                    <div
                      className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums"
                      data-testid={`studio-checklist-counts-${entry.signerId}`}
                    >
                      <Badge
                        variant={entry.missingSignature ? 'warning' : 'secondary'}
                        className="px-1.5 py-0 text-xs tabular-nums"
                        data-testid={`studio-checklist-sig-count-${entry.signerId}`}
                      >
                        {t('signatureCount', { count: String(entry.signatureCount) })}
                      </Badge>
                      <Badge
                        variant="secondary"
                        className="px-1.5 py-0 text-xs tabular-nums"
                        data-testid={`studio-checklist-date-count-${entry.signerId}`}
                      >
                        {t('dateCount', { count: String(entry.dateCount) })}
                      </Badge>
                      <Badge
                        variant="secondary"
                        className="px-1.5 py-0 text-xs tabular-nums"
                        data-testid={`studio-checklist-text-count-${entry.signerId}`}
                      >
                        {t('textCount', { count: String(entry.textCount) })}
                      </Badge>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {entry.missingSignature && onQuickAddSignature ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="min-h-11 shrink-0 text-xs"
                        aria-label={`${t('addSignatureButton')}: ${entry.name}`}
                        data-testid={`studio-checklist-add-sig-${entry.signerId}`}
                        onClick={() => onQuickAddSignature(entry)}
                      >
                        {t('addSignatureButton')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 shrink-0 text-xs"
                      aria-label={`${jumpOrSelectLabel}: ${entry.name}`}
                      data-testid={`studio-checklist-jump-${entry.signerId}`}
                      onClick={() => onSelectSigner(entry)}
                    >
                      {jumpOrSelectLabel}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
