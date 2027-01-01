// SPDX-License-Identifier: AGPL-3.0-only
// Full-screen 3-pane Prepare Studio and DocuSign/eSign.com 2-column field palette (Slice 87, #8763).
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { hasDesktopInsetTitleBar } from '../../lib/desktop-bridge.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import type {
  SignEnvelopeDocumentSummary,
  SignProposedField,
  SignSignerRecord,
} from '../../lib/sign-api.ts';
import {
  INITIAL_PAGE_SCOPES,
  SIGN_ATTACHMENT_CHECKLIST_PACKS,
  SIGN_FIELD_PREFILL_MAX_CHARS,
  clampFieldBox,
  signerChipStyle,
  type DraftFieldPlacement,
  type InitialAllPosition,
  type InitialPageScope,
  type NormalizedBox,
  type SignAttachmentChecklistPackKey,
  type SignFieldType,
} from '../../lib/sign-fields.ts';
import {
  matchStudioFieldShortcut,
  type StudioAlignAxis,
  type StudioNudgeDirection,
} from '../../features/sign/studio-field-geometry.ts';
import {
  canCopyFieldToNextPage,
  copyStudioFieldToNextPage,
  duplicateStudioFieldOnSamePage,
} from '../../features/sign/studio-field-duplicate.ts';
import {
  applyStudioAlignmentAction,
  computeStudioFieldBoxUpdates,
  nudgeFieldByPixels,
  nudgeFieldGroupByPixels,
} from '../../features/sign/studio-field-alignment.ts';
import {
  STUDIO_CONTACT_PRESETS,
  STUDIO_DRAG_MIME,
  STUDIO_PALETTE_GROUPS,
  countFieldsBySigner,
  encodeStudioContactPresetDragPayload,
  encodeStudioDragPayload,
  filterStudioContactPresets,
  filterStudioPaletteGroups,
  isEditableEventTarget,
  matchStudioHistoryShortcut,
  type StudioContactPresetId,
} from '../../lib/sign-prepare-studio.ts';
import {
  isSignatureBoxFieldType,
  normalizeStudioSignerRole,
} from '../../features/sign/studio-role-balance.ts';
import { FieldOverlayLayer } from './field-placer.tsx';
import { PdfCanvasViewer } from './pdf-canvas-viewer.tsx';
import { PdfPageThumbnailsRail, type PdfPagePrepOp } from './pdf-page-thumbnails-rail.tsx';
import { StudioAlignmentToolbar } from './studio-alignment-toolbar.tsx';

function FieldTypeIcon({ fieldType, className }: { fieldType: SignFieldType; className?: string }) {
  const cls = cn('size-4 shrink-0', className);
  switch (fieldType) {
    case 'signature':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
          <path d="M15 5l4 4" />
        </svg>
      );
    case 'initials':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M4 18 8 6l4 12" />
          <path d="M5.5 14h5" />
          <path d="M14 6h6l-6 12h6" />
        </svg>
      );
    case 'date':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      );
    case 'text':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M4 7V4h16v3M9 20h6M12 4v16" />
        </svg>
      );
    case 'number':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />
        </svg>
      );
    case 'checkbox':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="3" width="18" height="18" rx="3" />
          <path d="m8 12 3 3 5-6" />
        </svg>
      );
    case 'dropdown':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m9 11 3 3 3-3" />
        </svg>
      );
    case 'radio':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <circle cx="12" cy="12" r="8" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      );
    case 'stamp':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M5 20h14" />
          <path d="M6 17h12v-2a3 3 0 0 0-3-3h-1V9a2 2 0 1 0-4 0v3H9a3 3 0 0 0-3 3v2Z" />
        </svg>
      );
    case 'attachment':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      );
    case 'formula':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M18 4H7l6 8-6 8h11" />
        </svg>
      );
    case 'pricing_table':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 10h18M9 4v16" />
        </svg>
      );
    case 'image':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="10" r="1.5" />
          <path d="m21 15-5-5-6 6-2-2-5 5" />
        </svg>
      );
  }
}

function ContactPresetIcon({ presetId, className }: { presetId: StudioContactPresetId; className?: string }) {
  const cls = cn('size-4 shrink-0', className);
  switch (presetId) {
    case 'full_name':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 20a8 8 0 0 1 16 0" />
        </svg>
      );
    case 'email':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m3 7 9 6 9-6" />
        </svg>
      );
    case 'company':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16" />
          <path d="M16 11h4v10M2 21h20M8 7h2M8 11h2M8 15h2M12 7h2M12 11h2M12 15h2" />
        </svg>
      );
    case 'title':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <rect x="3" y="7" width="18" height="13" rx="2" />
          <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </svg>
      );
    case 'phone':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
      );
  }
}

function StudioSendDisabledHintFocusGuard({
  btnRef,
  onUnmountWhileFocused,
}: {
  readonly btnRef: RefObject<HTMLButtonElement | null>;
  readonly onUnmountWhileFocused: () => void;
}) {
  // Capture focus ownership synchronously before React detaches the sibling button node.
  useLayoutEffect(() => {
    const node = btnRef.current;
    return () => {
      if (typeof document !== 'undefined' && node && document.activeElement === node) {
        onUnmountWhileFocused();
      }
    };
  }, [btnRef, onUnmountWhileFocused]);
  return null;
}

function StudioSendDisabledHintButton({
  btnRef,
  onUnmountWhileFocused,
  ariaLabel,
  ariaExpanded,
  ariaControls,
  onClick,
}: {
  readonly btnRef: RefObject<HTMLButtonElement | null>;
  readonly onUnmountWhileFocused: () => void;
  readonly ariaLabel: string;
  readonly ariaExpanded: boolean;
  readonly ariaControls: string;
  readonly onClick: () => void;
}) {
  // Mount the layout-effect guard only after hydration so SSR emits no useLayoutEffect warning
  // and DOM tests that install document after module import still get real useLayoutEffect timing.
  const [guardMounted, setGuardMounted] = useState(false);
  useEffect(() => {
    setGuardMounted(true);
  }, []);

  return (
    <>
      {guardMounted ? (
        <StudioSendDisabledHintFocusGuard
          btnRef={btnRef}
          onUnmountWhileFocused={onUnmountWhileFocused}
        />
      ) : null}
      <Button
        ref={btnRef}
        type="button"
        size="sm"
        variant="ghost"
        className="min-h-11 min-w-11 shrink-0 rounded-full p-0 text-warning hover:bg-warning/10 lg:min-h-9 lg:min-w-9"
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
        aria-controls={ariaControls}
        onClick={onClick}
        data-testid="studio-send-disabled-hint-btn"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4M12 16h.01" />
        </svg>
      </Button>
    </>
  );
}

export interface SignFieldPalettePanelProps {
  signers: readonly SignSignerRecord[];
  activeSignerId: string | null;
  onSelectSigner: (signerId: string) => void;
  recipientsHeading?: string;
  editSignersLabel?: string;
  onEditSigners?: () => void;
  extraRecipientPanel?: ReactNode;
  onAddSelfSigner?: () => void;
  addingSelfSigner?: boolean;
  canAddSelfSigner?: boolean;
  onQuickAddSignature?: (signerId: string) => void;
  senderPrefillToggle?: ReactNode;
  fields: readonly DraftFieldPlacement[];
  editable: boolean;
  onAddField: (fieldType: SignFieldType, labelOverride?: string) => void;
  onAddContactPreset?: (presetId: StudioContactPresetId) => void;
  onAddAttachmentPack: (packKey: SignAttachmentChecklistPackKey) => void;
  effectivePageCount: number;
  initialAllPosition: InitialAllPosition;
  onChangeInitialAllPosition: (position: InitialAllPosition) => void;
  initialAllScope: InitialPageScope;
  onChangeInitialAllScope: (scope: InitialPageScope) => void;
  onInitialAllPrecedingPages: () => void;
  signingSignersCount: number;
  onInitialAllSigners: () => void;
  initialCoverage: { coveredPages: number; targetPages: number };
  docInitialsCount: number;
  onClearPlacedInitials: () => void;
  onVySuggestFields?: () => void;
  vySuggestingFields?: boolean;
  vyConfidentialBlocked?: boolean;
  extraFooter?: ReactNode;
  compactInline?: boolean;
  className?: string;
}

export function SignFieldPalettePanel({
  signers,
  activeSignerId,
  onSelectSigner,
  recipientsHeading,
  editSignersLabel,
  onEditSigners,
  extraRecipientPanel,
  onAddSelfSigner,
  addingSelfSigner = false,
  canAddSelfSigner = false,
  onQuickAddSignature,
  senderPrefillToggle,
  fields,
  editable,
  onAddField,
  onAddContactPreset,
  onAddAttachmentPack,
  effectivePageCount,
  initialAllPosition,
  onChangeInitialAllPosition,
  initialAllScope,
  onChangeInitialAllScope,
  onInitialAllPrecedingPages,
  signingSignersCount,
  onInitialAllSigners,
  initialCoverage,
  docInitialsCount,
  onClearPlacedInitials,
  onVySuggestFields,
  vySuggestingFields = false,
  vyConfidentialBlocked = false,
  extraFooter,
  compactInline = false,
  className,
}: SignFieldPalettePanelProps) {
  const t = useTranslations('sign');
  const tStudio = useTranslations('sign.prepareStudio');
  const searchId = useId();
  const [searchQuery, setSearchQuery] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(compactInline);

  const assignableSigners = useMemo(
    () => signers.filter((s) => s.signerRole !== 'cc'),
    [signers],
  );
  const signerCounts = useMemo(() => countFieldsBySigner(fields), [fields]);
  const signerSignatureCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const field of fields) {
      if (isSignatureBoxFieldType(field.fieldType)) {
        map.set(field.signerId, (map.get(field.signerId) ?? 0) + 1);
      }
    }
    return map;
  }, [fields]);
  const activeSignerIndex = Math.max(
    0,
    signers.findIndex((s) => s.id === activeSignerId),
  );
  const activeSigner = assignableSigners.find((s) => s.id === activeSignerId) ?? null;
  const activePalette = signerChipStyle(activeSignerIndex);
  const packKeys = Object.keys(SIGN_ATTACHMENT_CHECKLIST_PACKS) as SignAttachmentChecklistPackKey[];

  const resolveFieldLabel = useCallback(
    (fieldType: SignFieldType) => tStudio(`fieldLabels.${fieldType}`),
    [tStudio],
  );

  const visibleGroups = useMemo(
    () =>
      filterStudioPaletteGroups(STUDIO_PALETTE_GROUPS, searchQuery, (fieldType) =>
        `${resolveFieldLabel(fieldType)} ${t(`fields.types.${fieldType}`)}`,
      ),
    [resolveFieldLabel, searchQuery, t],
  );

  const visibleContactPresets = useMemo(
    () =>
      onAddContactPreset
        ? filterStudioContactPresets(STUDIO_CONTACT_PRESETS, searchQuery, (presetId) =>
            tStudio(`contactPresets.${presetId}`),
          )
        : [],
    [onAddContactPreset, searchQuery, tStudio],
  );

  const isSearching = searchQuery.trim().length > 0;
  const signatureGroup = visibleGroups.find((g) => g.id === 'signature') ?? null;
  const inputsGroup = visibleGroups.find((g) => g.id === 'inputs') ?? null;
  const advancedGroup = visibleGroups.find((g) => g.id === 'advanced') ?? null;
  const fullNamePreset = visibleContactPresets.find((p) => p.id === 'full_name') ?? null;
  const advancedContactPresets = visibleContactPresets.filter((p) => p.id !== 'full_name');
  const inputsDisplayOrder = useMemo<readonly SignFieldType[]>(
    () => ['number', 'text', 'checkbox', 'dropdown', 'radio'],
    [],
  );
  const orderedInputTypes = useMemo(() => {
    if (!inputsGroup) return [];
    const allowed = new Set(inputsGroup.fieldTypes);
    return inputsDisplayOrder.filter((ft) => allowed.has(ft));
  }, [inputsDisplayOrder, inputsGroup]);
  const advancedTileCount =
    (advancedGroup?.fieldTypes.length ?? 0) +
    advancedContactPresets.length +
    (isSearching ? 0 : 1 + packKeys.length);
  const isAdvancedExpanded = compactInline || isSearching || advancedOpen;

  const handleTileDragStart = (event: React.DragEvent<HTMLButtonElement>, fieldType: SignFieldType) => {
    if (!editable || !activeSignerId) {
      event.preventDefault();
      return;
    }
    const payload = encodeStudioDragPayload(fieldType);
    if (event.dataTransfer) {
      event.dataTransfer.setData(STUDIO_DRAG_MIME, payload);
      event.dataTransfer.setData('text/plain', payload);
      event.dataTransfer.effectAllowed = 'copy';
    }
  };

  const handleContactPresetDragStart = (
    event: React.DragEvent<HTMLButtonElement>,
    presetId: StudioContactPresetId,
  ) => {
    if (!editable || !activeSignerId || !onAddContactPreset) {
      event.preventDefault();
      return;
    }
    const payload = encodeStudioContactPresetDragPayload(presetId);
    if (event.dataTransfer) {
      event.dataTransfer.setData(STUDIO_DRAG_MIME, payload);
      event.dataTransfer.setData('text/plain', payload);
      event.dataTransfer.effectAllowed = 'copy';
    }
  };

  return (
    <div className={cn('space-y-3', className)} data-testid="field-palette">
      {/* Recipient switcher (DocuSign tinted pill + eSign.com color dot & Edit) */}
      <div className="space-y-1.5" data-testid="studio-recipient-switcher">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">{recipientsHeading ?? tStudio('recipientsHeading')}</span>
          {onEditSigners ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 px-2 text-xs"
              onClick={onEditSigners}
              data-testid="studio-edit-signers-btn"
            >
              {editSignersLabel ?? tStudio('editSignersButton')}
            </Button>
          ) : null}
        </div>

        {extraRecipientPanel}

        {assignableSigners.length > 0 ? (
          <div className="space-y-1.5">
            {assignableSigners.map((signer) => {
              const idx = Math.max(0, signers.findIndex((s) => s.id === signer.id));
              const chip = signerChipStyle(idx);
              const isSelected = signer.id === activeSignerId;
              const fieldCount = signerCounts.get(signer.id) ?? 0;
              const sigCount = signerSignatureCounts.get(signer.id) ?? 0;
              const role = normalizeStudioSignerRole(signer.signerRole);
              const missingSignature = role === 'signer' && sigCount === 0;
              const showQuickAddSignature = missingSignature && editable && Boolean(onQuickAddSignature);
              return (
                <div
                  key={signer.id}
                  className={cn(
                    'flex min-w-0 items-center gap-1 rounded-lg border p-1 motion-safe:transition-colors',
                    isSelected
                      ? cn(chip.border, chip.fill)
                      : missingSignature
                        ? 'border-warning/60 bg-warning/5'
                        : 'border-border bg-background hover:bg-muted/50',
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    data-testid={`studio-recipient-pill-${signer.id}`}
                    data-missing-signature={missingSignature ? 'true' : 'false'}
                    onClick={() => onSelectSigner(signer.id)}
                    className={cn(
                      'flex min-h-11 min-w-0 flex-1 items-center justify-between gap-1.5 rounded-md px-2 py-1 text-left text-xs focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none lg:min-h-9',
                      isSelected ? cn(chip.text, 'font-semibold') : 'text-foreground',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          'size-2.5 shrink-0 rounded-full',
                          missingSignature ? 'bg-warning ring-2 ring-warning/30' : chip.dot,
                        )}
                        aria-hidden="true"
                      />
                      <span className="truncate">{signer.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      {missingSignature ? (
                        <span
                          className={
                            showQuickAddSignature
                              ? 'sr-only'
                              : 'whitespace-nowrap text-xs font-medium text-warning'
                          }
                          data-testid={`studio-recipient-missing-sig-${signer.id}`}
                        >
                          {tStudio('missingSignatureShort')}
                        </span>
                      ) : null}
                      <Badge
                        variant={missingSignature ? 'warning' : 'secondary'}
                        className="shrink-0 px-1.5 py-0 text-xs tabular-nums"
                      >
                        {tStudio('fieldCountShort', { count: String(fieldCount) })}
                      </Badge>
                    </span>
                  </button>
                  {showQuickAddSignature && onQuickAddSignature ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      className="min-h-11 shrink-0 whitespace-nowrap px-2 text-xs lg:min-h-9"
                      aria-label={tStudio('quickAddSignatureAria', { name: signer.name })}
                      data-testid={`studio-recipient-add-sig-${signer.id}`}
                      onClick={() => onQuickAddSignature(signer.id)}
                    >
                      {tStudio('quickAddSignatureButton')}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-warning">{t('fields.addSignerFirst')}</p>
        )}

        {canAddSelfSigner && onAddSelfSigner ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 w-full justify-start text-xs lg:min-h-9"
            aria-disabled={addingSelfSigner || undefined}
            onClick={() => {
              if (addingSelfSigner) return;
              onAddSelfSigner();
            }}
            data-testid="studio-add-self-signer-btn"
          >
            + {addingSelfSigner ? tStudio('addingSelfSigner') : tStudio('addSelfSignerButton')}
          </Button>
        ) : null}

        {senderPrefillToggle}
      </div>

      {/* Compact field filter input */}
      <div>
        <Input
          id={searchId}
          type="search"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={tStudio('searchPlaceholder')}
          aria-label={tStudio('searchAriaLabel')}
          className="min-h-11 text-xs lg:min-h-9"
          data-testid="studio-palette-search"
        />
      </div>

      {/* 3 crisp non-overlapping groups: Signature, Inputs, and Advanced (collapsed by default in Studio) */}
      <div className="space-y-3" data-testid="studio-palette-groups">
        {visibleGroups.length === 0 && visibleContactPresets.length === 0 ? (
          <p className="text-xs text-muted-foreground">{tStudio('noMatchingFields')}</p>
        ) : (
          <>
            {signatureGroup ? (
              <section
                aria-label={tStudio('groups.signature')}
                className="space-y-1.5"
                data-testid="studio-palette-group-signature"
              >
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {tStudio('groups.signature')}
                </h3>
                <div className={cn('grid gap-1.5', compactInline ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4' : 'grid-cols-2')}>
                  {signatureGroup.fieldTypes.map((fieldType) => {
                    const tileDisabled = !editable || !activeSignerId;
                    return (
                      <button
                        key={fieldType}
                        type="button"
                        draggable={!tileDisabled}
                        disabled={tileDisabled}
                        onDragStart={(event) => handleTileDragStart(event, fieldType)}
                        onClick={() => onAddField(fieldType)}
                        data-testid={`palette-add-${fieldType}`}
                        className={cn(
                          'flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-xs font-medium text-foreground motion-safe:transition-colors hover:border-primary/60 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10',
                          !tileDisabled && 'cursor-grab active:cursor-grabbing',
                        )}
                      >
                        <FieldTypeIcon fieldType={fieldType} className={activeSigner ? activePalette.text : 'text-muted-foreground'} />
                        <span className="min-w-0 leading-tight [overflow-wrap:anywhere]">{resolveFieldLabel(fieldType)}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {orderedInputTypes.length > 0 || fullNamePreset ? (
              <section
                aria-label={tStudio('groups.inputs')}
                className="space-y-1.5"
                data-testid="studio-palette-group-inputs"
              >
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {tStudio('groups.inputs')}
                </h3>
                <div className={cn('grid gap-1.5', compactInline ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4' : 'grid-cols-2')}>
                  {fullNamePreset && onAddContactPreset ? (
                    <button
                      type="button"
                      draggable={editable && Boolean(activeSignerId)}
                      disabled={!editable || !activeSignerId}
                      onDragStart={(event) => handleContactPresetDragStart(event, fullNamePreset.id)}
                      onClick={() => onAddContactPreset(fullNamePreset.id)}
                      data-testid="palette-contact-full_name"
                      className={cn(
                        'flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-xs font-medium text-foreground motion-safe:transition-colors hover:border-primary/60 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10',
                        editable && activeSignerId && 'cursor-grab active:cursor-grabbing',
                      )}
                    >
                      <ContactPresetIcon presetId={fullNamePreset.id} className={activeSigner ? activePalette.text : 'text-muted-foreground'} />
                      <span className="min-w-0 leading-tight [overflow-wrap:anywhere]">{tStudio('contactPresets.full_name')}</span>
                    </button>
                  ) : null}
                  {orderedInputTypes.map((fieldType) => {
                    const tileDisabled = !editable || !activeSignerId;
                    return (
                      <button
                        key={fieldType}
                        type="button"
                        draggable={!tileDisabled}
                        disabled={tileDisabled}
                        onDragStart={(event) => handleTileDragStart(event, fieldType)}
                        onClick={() => onAddField(fieldType)}
                        data-testid={`palette-add-${fieldType}`}
                        className={cn(
                          'flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-xs font-medium text-foreground motion-safe:transition-colors hover:border-primary/60 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10',
                          !tileDisabled && 'cursor-grab active:cursor-grabbing',
                        )}
                      >
                        <FieldTypeIcon fieldType={fieldType} className={activeSigner ? activePalette.text : 'text-muted-foreground'} />
                        <span className="min-w-0 leading-tight [overflow-wrap:anywhere]">{resolveFieldLabel(fieldType)}</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {advancedGroup || advancedContactPresets.length > 0 || !isSearching ? (
              <Collapsible
                open={isAdvancedExpanded}
                onOpenChange={(next) => {
                  if (!compactInline && !isSearching) {
                    setAdvancedOpen(next);
                  }
                }}
                className="border-t border-border pt-2.5"
                data-testid="studio-palette-group-advanced"
              >
                <CollapsibleTrigger
                  type="button"
                  data-testid="studio-palette-advanced-trigger"
                  className="flex min-h-11 w-full cursor-pointer items-center gap-1.5 rounded-md px-1 text-left text-xs font-semibold text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none lg:min-h-9"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className={cn(
                      'size-3.5 shrink-0 motion-safe:transition-transform',
                      isAdvancedExpanded ? 'rotate-0' : '-rotate-90',
                    )}
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                  <span>{tStudio('advancedToggleLabel', { count: String(advancedTileCount) })}</span>
                </CollapsibleTrigger>
                <CollapsibleContent keepMounted className="mt-2 space-y-2.5 data-closed:mt-0">
                  {advancedGroup ? (
                    <div className={cn('grid gap-1.5', compactInline ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4' : 'grid-cols-2')}>
                      {advancedGroup.fieldTypes.map((fieldType) => {
                        const tileDisabled = !editable || !activeSignerId;
                        return (
                          <button
                            key={fieldType}
                            type="button"
                            draggable={!tileDisabled}
                            disabled={tileDisabled}
                            onDragStart={(event) => handleTileDragStart(event, fieldType)}
                            onClick={() => onAddField(fieldType)}
                            data-testid={`palette-add-${fieldType}`}
                            className={cn(
                              'flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-xs font-medium text-foreground motion-safe:transition-colors hover:border-primary/60 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10',
                              !tileDisabled && 'cursor-grab active:cursor-grabbing',
                            )}
                          >
                            <FieldTypeIcon fieldType={fieldType} className={activeSigner ? activePalette.text : 'text-muted-foreground'} />
                            <span className="min-w-0 leading-tight [overflow-wrap:anywhere]">{resolveFieldLabel(fieldType)}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {onAddContactPreset && advancedContactPresets.length > 0 ? (
                    <div
                      className={cn('grid gap-1.5', compactInline ? 'grid-cols-2 sm:grid-cols-3 md:grid-cols-4' : 'grid-cols-2')}
                      data-testid="studio-palette-group-contact"
                    >
                      {advancedContactPresets.map((preset) => {
                        const tileDisabled = !editable || !activeSignerId;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            draggable={!tileDisabled}
                            disabled={tileDisabled}
                            onDragStart={(event) => handleContactPresetDragStart(event, preset.id)}
                            onClick={() => onAddContactPreset(preset.id)}
                            data-testid={`palette-contact-${preset.id}`}
                            className={cn(
                              'flex min-h-11 min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-left text-xs font-medium text-foreground motion-safe:transition-colors hover:border-primary/60 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-10',
                              !tileDisabled && 'cursor-grab active:cursor-grabbing',
                            )}
                          >
                            <ContactPresetIcon presetId={preset.id} className={activeSigner ? activePalette.text : 'text-muted-foreground'} />
                            <span className="min-w-0 leading-tight [overflow-wrap:anywhere]">{tStudio(`contactPresets.${preset.id}`)}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}

                  {!isSearching ? (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="min-h-11 text-xs lg:min-h-9"
                        disabled={!editable || !activeSignerId}
                        onClick={() => onAddField('attachment', t('fields.attachmentPresets.idPhotoQuickLabel'))}
                        data-testid="palette-quick-add-id-photo"
                      >
                        + {t('fields.quickAddIdPhoto')}
                      </Button>
                      <div className="flex flex-wrap items-center gap-1.5" data-testid="palette-attachment-packs">
                        {packKeys.map((packKey) => (
                          <Button
                            key={packKey}
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 text-xs lg:min-h-9"
                            disabled={!editable || !activeSignerId}
                            onClick={() => onAddAttachmentPack(packKey)}
                            data-testid={`palette-add-checklist-pack-${packKey}`}
                          >
                            + {t(`fields.attachmentPacks.${packKey}`)}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </>
        )}
      </div>

      {/* Multi-page initial-all controls */}
      {effectivePageCount >= 2 ? (
        <div
          className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2.5"
          data-testid="palette-initial-all-row"
        >
          <NativeSelect
            aria-label={t('fields.initialAllPositionLabel')}
            className="min-h-11 w-auto text-xs"
            value={initialAllPosition}
            onChange={(e) => onChangeInitialAllPosition(e.target.value as InitialAllPosition)}
            data-testid="palette-initial-all-position"
          >
            <NativeSelectOption value="bottom-right">{t('fields.initialAllBottomRight')}</NativeSelectOption>
            <NativeSelectOption value="bottom-left">{t('fields.initialAllBottomLeft')}</NativeSelectOption>
          </NativeSelect>
          <NativeSelect
            aria-label={t('fields.initialAllScopeLabel')}
            className="min-h-11 w-auto text-xs"
            value={initialAllScope}
            onChange={(e) => onChangeInitialAllScope(e.target.value as InitialPageScope)}
            data-testid="palette-initial-all-scope"
          >
            {INITIAL_PAGE_SCOPES.map((scope) => (
              <NativeSelectOption
                key={scope}
                value={scope}
                disabled={scope === 'middle' && effectivePageCount < 3}
              >
                {scope === 'preceding'
                  ? t('fields.initialScopePreceding')
                  : scope === 'all'
                    ? t('fields.initialScopeAll')
                    : t('fields.initialScopeMiddle')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-11 text-xs"
            disabled={!editable || !activeSignerId}
            onClick={onInitialAllPrecedingPages}
            data-testid="palette-initial-all-pages"
          >
            {t('fields.initialAllPages')}
          </Button>
          {signingSignersCount >= 2 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs"
              onClick={onInitialAllSigners}
              data-testid="palette-initial-all-signers"
            >
              {t('fields.initialAllSigners')}
            </Button>
          ) : null}
          <Badge
            variant={
              initialCoverage.targetPages > 0 && initialCoverage.coveredPages >= initialCoverage.targetPages
                ? 'success'
                : 'secondary'
            }
            className="text-xs tabular-nums"
            data-testid="palette-initial-coverage-badge"
          >
            {t('fields.initialCoverageBadge', {
              covered: String(initialCoverage.coveredPages),
              total: String(initialCoverage.targetPages),
            })}
          </Badge>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 text-xs"
            disabled={docInitialsCount === 0}
            onClick={onClearPlacedInitials}
            data-testid="palette-initial-clear"
          >
            {t('fields.initialClearButton')}
          </Button>
        </div>
      ) : null}

      {/* Compact Vy field-suggestion trigger (metered, AI-off safe, confidential guard preserved) */}
      {onVySuggestFields && !vyConfidentialBlocked ? (
        <div className="border-t border-border pt-2.5">
          <AiActionButton
            aiModule="sign"
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 w-full text-xs"
            aria-disabled={vySuggestingFields || undefined}
            loading={vySuggestingFields}
            onClick={() => {
              if (vySuggestingFields) return;
              onVySuggestFields();
            }}
            data-testid="studio-vy-suggest-btn"
          >
            {vySuggestingFields ? tStudio('vySuggestingButton') : tStudio('vySuggestButton')}
          </AiActionButton>
        </div>
      ) : null}

      {extraFooter}
    </div>
  );
}

export interface SignPrepareStudioProps {
  open: boolean;
  onClose: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  nestedDialogOpen?: boolean;
  orgKey: string;
  envelopeTitle: string;
  pdfBytes: Uint8Array | null;
  pageNumber: number;
  pageCount: number;
  scale: number;
  onPageChange: (nextPage: number) => void;
  onScaleChange: (nextScale: number) => void;
  onPageCountDetected?: (count: number) => void;
  documents: readonly SignEnvelopeDocumentSummary[];
  activeDocKey: string;
  onSelectDocument: (docId: string | null, docIndex: number) => void;
  signers: readonly SignSignerRecord[];
  activeSignerId: string | null;
  onSelectSigner: (signerId: string) => void;
  onAddSelfSigner?: () => void;
  addingSelfSigner?: boolean;
  canAddSelfSigner?: boolean;
  fields: readonly DraftFieldPlacement[];
  fieldsOnDoc: readonly DraftFieldPlacement[];
  proposals: readonly SignProposedField[];
  selectedFieldId: string | null;
  onSelectField: (fieldId: string | null) => void;
  onAddField: (
    fieldType: SignFieldType,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
    labelOverride?: string,
  ) => void;
  onAddContactPreset?: (
    presetId: StudioContactPresetId,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
  ) => void;
  onUpdateFieldPrefill?: (fieldId: string, prefillValue: string | null) => void;
  onUpdateFieldBox: (fieldId: string, box: NormalizedBox) => void;
  onCommitFieldBox?: (fieldId: string, originBox: NormalizedBox, finalBox: NormalizedBox) => void;
  onDuplicateField?: (fieldId: string, nextBox: NormalizedBox) => void;
  onCopyFieldToNextPage?: (fieldId: string, targetPage: number, nextBox: NormalizedBox) => void;
  onBatchUpdateFieldBoxes?: (
    updates: readonly { readonly fieldId: string; readonly box: NormalizedBox }[],
  ) => void;
  onBatchDeleteFields?: (fieldIds: readonly string[]) => void;
  onDeleteField: (fieldId: string) => void;
  onApplyProposal: (proposal: SignProposedField, adjustedBox?: NormalizedBox) => void;
  onDismissProposal: (proposalId: string) => void;
  onAddAttachmentPack: (packKey: SignAttachmentChecklistPackKey) => void;
  initialAllPosition: InitialAllPosition;
  onChangeInitialAllPosition: (position: InitialAllPosition) => void;
  initialAllScope: InitialPageScope;
  onChangeInitialAllScope: (scope: InitialPageScope) => void;
  onInitialAllPrecedingPages: () => void;
  signingSignersCount: number;
  onInitialAllSigners: () => void;
  initialCoverage: { coveredPages: number; targetPages: number };
  docInitialsCount: number;
  onClearPlacedInitials: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  snappingEnabled: boolean;
  onToggleSnapping: () => void;
  onOpenPreview?: () => void;
  canPreview?: boolean;
  fieldsDirty: boolean;
  savingFields: boolean;
  onSaveDraft: () => void;
  canSend: boolean;
  sendDisabledReason?: string | null | undefined;
  onOpenSend: () => void;
  canScheduleSend?: boolean;
  onOpenSendLater?: () => void;
  onVySuggestFields?: () => void;
  vySuggestingFields?: boolean;
  vyConfidentialBlocked?: boolean;
  inspectorContent: ReactNode;
  breadcrumbText?: string;
  recipientsHeading?: string;
  editSignersLabel?: string;
  onEditSigners?: () => void;
  extraRecipientPanel?: ReactNode;
  canvasBanner?: ReactNode;
  saveButtonLabel?: string;
  saveButtonTestId?: string;
  primaryActionLabel?: string;
  primaryActionTestId?: string;
  primaryActionLoading?: boolean;
  hidePrimaryAction?: boolean;
  externalAnnouncement?: string;
  canPrepPages?: boolean;
  preppingPages?: boolean;
  onApplyPagePrep?: (pages: PdfPagePrepOp[], confirmDropAffectedFields: boolean) => Promise<void> | void;
}

function findPlacedFieldElement(container: HTMLElement, fieldId: string): HTMLElement | null {
  const expected = `placed-field-${fieldId}`;
  if (/^[\w-]+$/.test(fieldId)) {
    return container.querySelector(`[data-testid="${expected}"]`) as HTMLElement | null;
  }
  const candidates = container.querySelectorAll('[data-testid]');
  for (const node of Array.from(candidates)) {
    if (node.getAttribute('data-testid') === expected) {
      return node as HTMLElement;
    }
  }
  return null;
}

function isFocusableStudioElement(el: HTMLElement): boolean {
  if (el.hasAttribute?.('disabled') || el.hasAttribute?.('hidden') || el.hasAttribute?.('inert')) {
    return false;
  }
  const ariaHidden = el.getAttribute?.('aria-hidden');
  if (ariaHidden === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && el instanceof Element) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  const tabIndexAttr = el.getAttribute?.('tabindex');
  if (tabIndexAttr !== null && tabIndexAttr !== undefined) {
    const parsed = Number.parseInt(tabIndexAttr, 10);
    return Number.isFinite(parsed) && parsed >= 0;
  }
  const tag = (el.tagName ?? '').toLowerCase();
  if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') {
    return true;
  }
  if (tag === 'a' && el.hasAttribute?.('href')) {
    return true;
  }
  return false;
}

function getStudioFocusableElements(container: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];
  const canReadStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
  const visit = (node: HTMLElement) => {
    const children = Array.from((node.childNodes ?? []) as ArrayLike<Node>);
    for (const child of children) {
      if (child.nodeType !== 1) continue;
      const el = child as HTMLElement;
      if (el.hasAttribute?.('hidden') || el.hasAttribute?.('inert')) continue;
      if (canReadStyle && typeof Element !== 'undefined' && el instanceof Element) {
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
      }
      if (isFocusableStudioElement(el)) {
        result.push(el);
      }
      visit(el);
    }
  };
  visit(container);
  return result;
}

export function SignPrepareStudio({
  open,
  onClose,
  triggerRef,
  nestedDialogOpen = false,
  orgKey: _orgKey,
  envelopeTitle,
  pdfBytes,
  pageNumber,
  pageCount,
  scale,
  onPageChange,
  onScaleChange,
  onPageCountDetected,
  documents,
  activeDocKey,
  onSelectDocument,
  signers,
  activeSignerId,
  onSelectSigner,
  onAddSelfSigner,
  addingSelfSigner = false,
  canAddSelfSigner = false,
  fields,
  fieldsOnDoc,
  proposals,
  selectedFieldId,
  onSelectField,
  onAddField,
  onAddContactPreset,
  onUpdateFieldPrefill,
  onUpdateFieldBox,
  onCommitFieldBox,
  onDuplicateField,
  onCopyFieldToNextPage,
  onBatchUpdateFieldBoxes,
  onBatchDeleteFields,
  onDeleteField,
  onApplyProposal,
  onDismissProposal,
  onAddAttachmentPack,
  initialAllPosition,
  onChangeInitialAllPosition,
  initialAllScope,
  onChangeInitialAllScope,
  onInitialAllPrecedingPages,
  signingSignersCount,
  onInitialAllSigners,
  initialCoverage,
  docInitialsCount,
  onClearPlacedInitials,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  snappingEnabled,
  onToggleSnapping,
  onOpenPreview,
  canPreview = false,
  fieldsDirty,
  savingFields,
  onSaveDraft,
  canSend,
  sendDisabledReason = null,
  onOpenSend,
  canScheduleSend = false,
  onOpenSendLater,
  onVySuggestFields,
  vySuggestingFields = false,
  vyConfidentialBlocked = false,
  inspectorContent,
  breadcrumbText,
  recipientsHeading,
  editSignersLabel,
  onEditSigners,
  extraRecipientPanel,
  canvasBanner,
  saveButtonLabel,
  saveButtonTestId = 'sign-save-fields-btn',
  primaryActionLabel,
  primaryActionTestId = 'sign-send-open-btn',
  primaryActionLoading = false,
  hidePrimaryAction = false,
  externalAnnouncement,
  canPrepPages = false,
  preppingPages = false,
  onApplyPagePrep,
}: SignPrepareStudioProps) {
  const t = useTranslations('sign');
  const tStudio = useTranslations('sign.prepareStudio');
  const headingId = useId();
  const sendReasonId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const sendHintWrapperRef = useRef<HTMLDivElement | null>(null);
  const sendHintBtnRef = useRef<HTMLButtonElement | null>(null);
  const primaryActionBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingPrimaryActionFocusRef = useRef(false);
  const rightRailToggleRef = useRef<HTMLButtonElement | null>(null);
  const rightRailExpandRef = useRef<HTMLButtonElement | null>(null);
  const pendingRightRailFocusRef = useRef<'collapse' | 'expand' | null>(null);
  const wasOpenRef = useRef(false);
  const [rightTab, setRightTab] = useState<'pages' | 'properties'>('pages');
  const [rightRailCollapsed, setRightRailCollapsed] = useState(false);
  const [mobilePane, setMobilePane] = useState<'fields' | 'canvas' | 'right'>('canvas');
  const [senderPrefillMode, setSenderPrefillMode] = useState(false);
  const [shortcutsPopoverOpen, setShortcutsPopoverOpen] = useState(false);
  const [sendHintOpen, setSendHintOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [extraSelectedFieldIds, setExtraSelectedFieldIds] = useState<string[]>([]);
  const skipClearExtraForIdRef = useRef<string | null>(null);
  const pendingFocusFieldChangeRef = useRef(false);
  const pendingJumpFieldIdRef = useRef<string | null>(null);
  const pendingQuickAddSignatureSignerIdRef = useRef<string | null>(null);
  const pendingFocusRecipientPillIdRef = useRef<string | null>(null);
  const [pendingFocusRecipientNonce, setPendingFocusRecipientNonce] = useState(0);
  const [pendingJumpNonce, setPendingJumpNonce] = useState(0);

  const selectedField = useMemo(
    () => (selectedFieldId ? fieldsOnDoc.find((field) => field.localId === selectedFieldId) ?? null : null),
    [fieldsOnDoc, selectedFieldId],
  );
  const samePageFields = useMemo(
    () => (selectedField ? fieldsOnDoc.filter((field) => field.pageNumber === selectedField.pageNumber) : []),
    [fieldsOnDoc, selectedField],
  );
  const activeSelectedIdSet = useMemo(() => {
    if (!selectedField) return new Set<string>();
    const samePageIds = new Set(samePageFields.map((field) => field.localId));
    const ids = new Set<string>([selectedField.localId]);
    for (const id of extraSelectedFieldIds) {
      if (samePageIds.has(id)) ids.add(id);
    }
    return ids;
  }, [extraSelectedFieldIds, samePageFields, selectedField]);
  const activeSelectedFields = useMemo(
    () => samePageFields.filter((field) => activeSelectedIdSet.has(field.localId)),
    [activeSelectedIdSet, samePageFields],
  );
  const canAlign = activeSelectedFields.length >= 2;
  const canDuplicate = Boolean(selectedField && activeSelectedFields.length === 1);
  const canCopyToNextPage = Boolean(canDuplicate && canCopyFieldToNextPage(selectedField, pageCount));
  const showSelectionBar = Boolean(selectedField && selectedField.pageNumber === pageNumber);

  const textFieldsOnDoc = useMemo(
    () => fieldsOnDoc.filter((field) => field.fieldType === 'text'),
    [fieldsOnDoc],
  );
  const prefilledFieldsCount = useMemo(
    () => fields.filter((field) => field.fieldType === 'text' && Boolean(field.prefillValue?.trim())).length,
    [fields],
  );
  const signerNameById = useMemo(
    () => new Map(signers.map((signer) => [signer.id, signer.name])),
    [signers],
  );
  const missingSignatureSignerCount = useMemo(() => {
    const sigSignerIds = new Set<string>();
    for (const field of fields) {
      if (isSignatureBoxFieldType(field.fieldType)) {
        sigSignerIds.add(field.signerId);
      }
    }
    return signers.filter(
      (signer) => normalizeStudioSignerRole(signer.signerRole) === 'signer' && !sigSignerIds.has(signer.id),
    ).length;
  }, [fields, signers]);
  const resolvedPrimaryActionLabel = primaryActionLabel?.trim() || tStudio('sendButton');
  const resolvedSendDisabledReason = useMemo(() => {
    if (canSend || hidePrimaryAction || primaryActionLoading) return null;
    const explicit = sendDisabledReason?.trim();
    if (explicit) return explicit;
    if (missingSignatureSignerCount > 0) return tStudio('sendDisabledDefault');
    return null;
  }, [canSend, hidePrimaryAction, missingSignatureSignerCount, primaryActionLoading, sendDisabledReason, tStudio]);
  const handleSendHintUnmountWhileFocused = useCallback(() => {
    pendingPrimaryActionFocusRef.current = true;
  }, []);

  // Move focus to the primary action (or restored hint button) when the focused disabled-reason hint unmounts.
  // While primaryActionLoading is true, keep the pending flag until loading completes,
  // and only restore focus if the user has not moved focus elsewhere.
  useEffect(() => {
    if (!pendingPrimaryActionFocusRef.current) return;
    if (!open || nestedDialogOpen || hidePrimaryAction) {
      pendingPrimaryActionFocusRef.current = false;
      return;
    }
    if (primaryActionLoading) return;
    pendingPrimaryActionFocusRef.current = false;
    if (
      typeof document !== 'undefined' &&
      document.activeElement &&
      document.activeElement !== document.body
    ) {
      return;
    }
    const focusTarget =
      resolvedSendDisabledReason && sendHintBtnRef.current
        ? sendHintBtnRef.current
        : primaryActionBtnRef.current;
    focusTarget?.focus();
  }, [canSend, hidePrimaryAction, nestedDialogOpen, open, primaryActionLoading, resolvedSendDisabledReason]);

  // Restore focus between desktop right-rail collapse and expand buttons so focus never drops to body.
  useEffect(() => {
    const intent = pendingRightRailFocusRef.current;
    if (!intent) return;
    pendingRightRailFocusRef.current = null;
    if (intent === 'collapse' && rightRailCollapsed) {
      rightRailExpandRef.current?.focus();
    } else if (intent === 'expand' && !rightRailCollapsed) {
      rightRailToggleRef.current?.focus();
    }
  }, [rightRailCollapsed]);

  // Reset send hint popover when Send becomes enabled or Studio closes / nested dialog opens.
  useEffect(() => {
    if (!open || !resolvedSendDisabledReason || nestedDialogOpen) {
      setSendHintOpen(false);
    }
  }, [open, resolvedSendDisabledReason, nestedDialogOpen]);

  // Dismiss send-disabled hint popover on outside pointer down or Escape.
  useEffect(() => {
    if (
      !sendHintOpen ||
      nestedDialogOpen ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    ) {
      return;
    }
    const handleOutside = (event: Event) => {
      const target = event.target as Node | null;
      if (sendHintWrapperRef.current && target && !sendHintWrapperRef.current.contains(target)) {
        setSendHintOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setSendHintOpen(false);
      sendHintBtnRef.current?.focus();
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc, true);
    };
  }, [nestedDialogOpen, sendHintOpen]);

  // Sync external adapter announcements (e.g. Vy apply-all, quick role save) into the single live region.
  useEffect(() => {
    if (open && externalAnnouncement) {
      setAnnouncement(externalAnnouncement);
    }
  }, [open, externalAnnouncement]);

  // Reset shortcuts popover whenever Studio closes, a nested dialog opens, or the selection bar hides.
  useEffect(() => {
    if (!open || !showSelectionBar || nestedDialogOpen) {
      setShortcutsPopoverOpen(false);
    }
  }, [open, showSelectionBar, nestedDialogOpen]);

  // Auto-switch right rail to Properties when a field is selected, and back to Pages if deselected.
  // Also reset multi-selection whenever the primary selection changes externally (e.g. adding a new field)
  // and move DOM focus to the newly selected field overlay after duplicate or toggle-off promotion.
  useEffect(() => {
    if (selectedFieldId) {
      setRightTab('properties');
      setRightRailCollapsed(false);
      if (skipClearExtraForIdRef.current === selectedFieldId) {
        skipClearExtraForIdRef.current = null;
      } else {
        setExtraSelectedFieldIds([]);
      }
      if (pendingFocusFieldChangeRef.current && dialogRef.current) {
        pendingFocusFieldChangeRef.current = false;
        const nextFieldEl = dialogRef.current.querySelector(
          `[data-testid="placed-field-${selectedFieldId}"]`,
        ) as HTMLElement | null;
        nextFieldEl?.focus();
      }
    } else {
      setRightTab('pages');
      skipClearExtraForIdRef.current = null;
      pendingFocusFieldChangeRef.current = false;
      setExtraSelectedFieldIds([]);
    }
  }, [selectedFieldId]);

  const applyFieldBoxUpdates = useCallback(
    (
      updates: readonly {
        readonly fieldId: string;
        readonly originBox: NormalizedBox;
        readonly box: NormalizedBox;
      }[],
    ): boolean => {
      const changed = updates.filter(
        (item) =>
          item.originBox.xNorm !== item.box.xNorm ||
          item.originBox.yNorm !== item.box.yNorm ||
          item.originBox.wNorm !== item.box.wNorm ||
          item.originBox.hNorm !== item.box.hNorm,
      );
      if (changed.length === 0) return false;
      if (onBatchUpdateFieldBoxes) {
        onBatchUpdateFieldBoxes(changed.map((item) => ({ fieldId: item.fieldId, box: item.box })));
      } else {
        for (const item of changed) {
          onUpdateFieldBox(item.fieldId, item.box);
          onCommitFieldBox?.(item.fieldId, item.originBox, item.box);
        }
      }
      return true;
    },
    [onBatchUpdateFieldBoxes, onCommitFieldBox, onUpdateFieldBox],
  );

  const handleDuplicateSelected = useCallback(() => {
    if (!selectedField || activeSelectedFields.length !== 1) return;
    const existingIds = new Set(fields.map((field) => field.localId));
    const duplicated = duplicateStudioFieldOnSamePage(selectedField, existingIds);
    const nextBox = clampFieldBox(duplicated);
    pendingFocusFieldChangeRef.current = true;
    if (onDuplicateField) {
      onDuplicateField(selectedField.localId, nextBox);
    } else {
      onAddField(
        duplicated.fieldType,
        {
          pageNumber: duplicated.pageNumber,
          xCenterNorm: nextBox.xNorm + nextBox.wNorm / 2,
          yCenterNorm: nextBox.yNorm + nextBox.hNorm / 2,
        },
        duplicated.label ?? undefined,
      );
    }
    setExtraSelectedFieldIds([]);
    setAnnouncement(tStudio('selectionBar.announceDuplicated'));
  }, [activeSelectedFields.length, fields, onAddField, onDuplicateField, selectedField, tStudio]);

  const handleCopySelectedToNextPage = useCallback(() => {
    if (!selectedField || activeSelectedFields.length !== 1) return;
    const existingIds = new Set(fields.map((field) => field.localId));
    const copied = copyStudioFieldToNextPage(selectedField, pageCount, existingIds);
    if (!copied) return;
    const nextBox = clampFieldBox(copied);
    pendingFocusFieldChangeRef.current = true;
    if (onCopyFieldToNextPage) {
      onCopyFieldToNextPage(selectedField.localId, copied.pageNumber, nextBox);
    } else {
      onAddField(
        copied.fieldType,
        {
          pageNumber: copied.pageNumber,
          xCenterNorm: nextBox.xNorm + nextBox.wNorm / 2,
          yCenterNorm: nextBox.yNorm + nextBox.hNorm / 2,
        },
        copied.label ?? undefined,
      );
    }
    onPageChange(copied.pageNumber);
    setExtraSelectedFieldIds([]);
    setAnnouncement(
      tStudio('selectionBar.announceCopiedToNextPage', {
        page: String(copied.pageNumber),
      }),
    );
  }, [
    activeSelectedFields.length,
    fields,
    onAddField,
    onCopyFieldToNextPage,
    onPageChange,
    pageCount,
    selectedField,
    tStudio,
  ]);

  const handleDeleteSelected = useCallback(() => {
    if (activeSelectedFields.length === 0) return;
    const ids = activeSelectedFields.map((field) => field.localId);
    if (ids.length > 1 && onBatchDeleteFields) {
      onBatchDeleteFields(ids);
    } else {
      for (const id of ids) {
        onDeleteField(id);
      }
    }
    setExtraSelectedFieldIds([]);
    setAnnouncement(tStudio('selectionBar.announceDeleted', { count: String(ids.length) }));
  }, [activeSelectedFields, onBatchDeleteFields, onDeleteField, tStudio]);

  const handleNudgeSelected = useCallback(
    (direction: StudioNudgeDirection, coarse: boolean) => {
      if (activeSelectedFields.length === 0) return;
      let canvasSize: { readonly width: number; readonly height: number } | undefined;
      if (dialogRef.current) {
        const surface = (dialogRef.current.querySelector(
          `[data-testid="pdf-page-surface-${pageNumber}"]`,
        ) ?? dialogRef.current.querySelector('[data-testid="pdf-page-surface"]')) as HTMLElement | null;
        const rect = surface?.getBoundingClientRect?.();
        if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0) {
          canvasSize = { width: rect.width, height: rect.height };
        }
      }
      const nudgeOptions = {
        shiftKey: coarse,
        ...(canvasSize ? { canvasSize } : {}),
      };
      const nudged =
        activeSelectedFields.length > 1
          ? nudgeFieldGroupByPixels(activeSelectedFields, direction, nudgeOptions)
          : activeSelectedFields.map((field) => ({
              ...field,
              ...nudgeFieldByPixels(clampFieldBox(field), direction, nudgeOptions),
            }));
      const updates = computeStudioFieldBoxUpdates(activeSelectedFields, nudged);
      applyFieldBoxUpdates(updates);
    },
    [activeSelectedFields, applyFieldBoxUpdates, pageNumber],
  );

  const handleAlignSelected = useCallback(
    (axis: StudioAlignAxis) => {
      if (!selectedField || activeSelectedFields.length < 2) return;
      const action = axis === 'left' ? 'align-left' : 'align-top';
      const aligned = applyStudioAlignmentAction(
        samePageFields,
        activeSelectedIdSet,
        action,
        selectedField.localId,
      );
      const updates = computeStudioFieldBoxUpdates(samePageFields, aligned, activeSelectedIdSet);
      applyFieldBoxUpdates(updates);
      setAnnouncement(
        tStudio(axis === 'left' ? 'selectionBar.announceAlignedLeft' : 'selectionBar.announceAlignedTop', {
          count: String(activeSelectedFields.length),
        }),
      );
    },
    [activeSelectedFields.length, activeSelectedIdSet, applyFieldBoxUpdates, samePageFields, selectedField, tStudio],
  );

  const handleMatchWidthSelected = useCallback(() => {
    if (!selectedField || activeSelectedFields.length < 2) return;
    const matched = applyStudioAlignmentAction(
      samePageFields,
      activeSelectedIdSet,
      'match-width',
      selectedField.localId,
    );
    const updates = computeStudioFieldBoxUpdates(samePageFields, matched, activeSelectedIdSet);
    applyFieldBoxUpdates(updates);
    setAnnouncement(
      tStudio('selectionBar.announceMatchedWidth', {
        count: String(activeSelectedFields.length),
      }),
    );
  }, [activeSelectedFields.length, activeSelectedIdSet, applyFieldBoxUpdates, samePageFields, selectedField, tStudio]);

  const handleSelectAllOnPage = useCallback(() => {
    if (!selectedField || samePageFields.length < 2) return;
    const extraIds = samePageFields
      .map((field) => field.localId)
      .filter((id) => id !== selectedField.localId);
    setExtraSelectedFieldIds(extraIds);
    setAnnouncement(
      tStudio('selectionBar.announceSelectedPage', {
        count: String(samePageFields.length),
        page: String(selectedField.pageNumber),
      }),
    );
  }, [samePageFields, selectedField, tStudio]);

  const handleSelectSingleField = useCallback(
    (fieldId: string | null) => {
      pendingJumpFieldIdRef.current = null;
      setExtraSelectedFieldIds([]);
      onSelectField(fieldId);
    },
    [onSelectField],
  );

  const handleToggleFieldSelection = useCallback(
    (fieldId: string) => {
      pendingJumpFieldIdRef.current = null;
      if (!selectedField) {
        setExtraSelectedFieldIds([]);
        onSelectField(fieldId);
        return;
      }
      if (fieldId === selectedField.localId) {
        const remaining = activeSelectedFields
          .map((field) => field.localId)
          .filter((id) => id !== selectedField.localId);
        if (remaining.length > 0) {
          const [nextPrimary, ...rest] = remaining;
          skipClearExtraForIdRef.current = nextPrimary ?? null;
          pendingFocusFieldChangeRef.current = true;
          setExtraSelectedFieldIds(rest);
          onSelectField(nextPrimary ?? null);
        }
        return;
      }
      const target = fieldsOnDoc.find((field) => field.localId === fieldId);
      if (!target || target.pageNumber !== selectedField.pageNumber) {
        setExtraSelectedFieldIds([]);
        onSelectField(fieldId);
        return;
      }
      const isRemovingExtra = extraSelectedFieldIds.includes(fieldId);
      setExtraSelectedFieldIds((prev) =>
        prev.includes(fieldId) ? prev.filter((id) => id !== fieldId) : [...prev, fieldId],
      );
      if (isRemovingExtra) {
        const primaryEl = dialogRef.current?.querySelector(
          `[data-testid="placed-field-${selectedField.localId}"]`,
        ) as HTMLElement | null;
        primaryEl?.focus();
      }
    },
    [activeSelectedFields, extraSelectedFieldIds, fieldsOnDoc, onSelectField, selectedField],
  );

  // Scroll and focus the target placed field after role-balance jump switches page/document/selection.
  useEffect(() => {
    if (!open) {
      pendingJumpFieldIdRef.current = null;
      return;
    }
    if (!pendingJumpFieldIdRef.current || !dialogRef.current) return;
    const targetFieldId = pendingJumpFieldIdRef.current;
    const targetEl = findPlacedFieldElement(dialogRef.current, targetFieldId);
    if (!targetEl) return;
    pendingJumpFieldIdRef.current = null;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    targetEl.scrollIntoView?.({
      block: 'center',
      inline: 'nearest',
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
    });
    targetEl.focus?.();
  }, [open, pageNumber, activeDocKey, fieldsOnDoc, selectedFieldId, pendingJumpNonce]);

  const handleCanvasRenderStatusChange = useCallback(
    (status: { rendered: boolean; error: string | null }) => {
      if (status.rendered && pendingJumpFieldIdRef.current) {
        setPendingJumpNonce((prev) => prev + 1);
      }
    },
    [],
  );

  const handleManualPageChange = useCallback(
    (nextPage: number) => {
      pendingJumpFieldIdRef.current = null;
      onPageChange(nextPage);
    },
    [onPageChange],
  );

  const handleManualSelectDocument = useCallback(
    (docId: string | null, docIndex: number) => {
      pendingJumpFieldIdRef.current = null;
      onSelectDocument(docId, docIndex);
    },
    [onSelectDocument],
  );

  // Restore focus to the recipient pill after clicking '+ Sign' unmounts that button.
  useEffect(() => {
    const targetId = pendingFocusRecipientPillIdRef.current;
    if (!targetId || !dialogRef.current) return;
    pendingFocusRecipientPillIdRef.current = null;
    const candidates = dialogRef.current.querySelectorAll('[data-testid]');
    for (const node of Array.from(candidates)) {
      if (node.getAttribute('data-testid') === `studio-recipient-pill-${targetId}`) {
        (node as HTMLElement).focus?.();
        break;
      }
    }
  }, [pendingFocusRecipientNonce, fields]);

  // Flush deferred 1-click '+ Sign' from a left-rail Recipient card once activeSignerId switches.
  useEffect(() => {
    if (!open) {
      pendingQuickAddSignatureSignerIdRef.current = null;
      return;
    }
    const targetSignerId = pendingQuickAddSignatureSignerIdRef.current;
    if (!targetSignerId || activeSignerId !== targetSignerId) return;
    pendingQuickAddSignatureSignerIdRef.current = null;
    onAddField('signature');
    const targetIndex = signers.findIndex((s) => s.id === targetSignerId);
    const rawName = (signerNameById.get(targetSignerId) ?? '').trim();
    const targetName = rawName.length > 0 ? rawName : `#${Math.max(0, targetIndex) + 1}`;
    setAnnouncement(
      tStudio('fieldChecklist.announceAddedSignature', { name: targetName }),
    );
    pendingFocusRecipientPillIdRef.current = targetSignerId;
    setPendingFocusRecipientNonce((prev) => prev + 1);
  }, [open, activeSignerId, onAddField, signerNameById, signers, tStudio]);

  const handleQuickAddSignatureForSigner = useCallback(
    (targetSignerId: string) => {
      pendingJumpFieldIdRef.current = null;
      const targetIndex = signers.findIndex((s) => s.id === targetSignerId);
      const rawName = (signerNameById.get(targetSignerId) ?? '').trim();
      const targetName = rawName.length > 0 ? rawName : `#${Math.max(0, targetIndex) + 1}`;
      if (targetSignerId === activeSignerId) {
        pendingQuickAddSignatureSignerIdRef.current = null;
        onAddField('signature');
        setAnnouncement(
          tStudio('fieldChecklist.announceAddedSignature', { name: targetName }),
        );
        pendingFocusRecipientPillIdRef.current = targetSignerId;
        setPendingFocusRecipientNonce((prev) => prev + 1);
        return;
      }
      pendingQuickAddSignatureSignerIdRef.current = targetSignerId;
      onSelectSigner(targetSignerId);
    },
    [activeSignerId, onAddField, onSelectSigner, signerNameById, signers, tStudio],
  );

  // Focus management: focus studio heading on open; restore triggerRef on close.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      setAnnouncement('');
      headingRef.current?.focus();
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      triggerRef?.current?.focus();
    }
  }, [open, triggerRef]);

  // Background inert handling: prevent focus/interaction behind Studio while open,
  // releasing immediately whenever a nested modal dialog (e.g. Send/Preview) opens.
  useEffect(() => {
    if (!open || nestedDialogOpen || !dialogRef.current) return;
    const modified: HTMLElement[] = [];
    let current: HTMLElement | null = dialogRef.current;
    while (current && current.parentElement) {
      const parent: HTMLElement = current.parentElement;
      const siblings = Array.from((parent.childNodes ?? []) as ArrayLike<Node>);
      for (const node of siblings) {
        if (node.nodeType !== 1 || node === current) continue;
        const sibling = node as HTMLElement;
        const tag = (sibling.tagName ?? '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'link') continue;
        if (sibling.hasAttribute?.('inert')) continue;
        sibling.setAttribute('inert', '');
        modified.push(sibling);
      }
      if ((parent.tagName ?? '').toLowerCase() === 'body') break;
      current = parent;
    }
    return () => {
      for (const el of modified) {
        el.removeAttribute('inert');
      }
    };
  }, [open, nestedDialogOpen]);

  // Global keyboard shortcuts inside Studio: Focus trap (Tab), Undo/Redo, and Escape to close.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || nestedDialogOpen) return;
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = getStudioFocusableElements(dialogRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          headingRef.current?.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        const insideDialog = active !== null && dialogRef.current.contains(active as Node);
        if (event.shiftKey) {
          if (!insideDialog || active === first || active === headingRef.current) {
            event.preventDefault();
            last.focus();
          }
        } else if (!insideDialog || active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key === 'Escape') {
        if (isEditableEventTarget(event.target)) return;
        if (shortcutsPopoverOpen) {
          event.preventDefault();
          setShortcutsPopoverOpen(false);
          return;
        }
        event.preventDefault();
        onClose();
        return;
      }
      const action = matchStudioHistoryShortcut(event);
      if (action === 'undo') {
        event.preventDefault();
        if (canUndo) {
          onUndo();
          setAnnouncement(tStudio('announceUndo'));
        }
        return;
      } else if (action === 'redo') {
        event.preventDefault();
        if (canRedo) {
          onRedo();
          setAnnouncement(tStudio('announceRedo'));
        }
        return;
      }
      if (selectedField && selectedField.pageNumber === pageNumber) {
        const fieldAction = matchStudioFieldShortcut(event);
        if (fieldAction) {
          event.preventDefault();
          if (fieldAction.type === 'duplicate') {
            handleDuplicateSelected();
          } else if (fieldAction.type === 'delete') {
            handleDeleteSelected();
          } else if (fieldAction.type === 'nudge') {
            handleNudgeSelected(fieldAction.direction, fieldAction.coarse);
          }
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    open,
    nestedDialogOpen,
    shortcutsPopoverOpen,
    onClose,
    canUndo,
    canRedo,
    onUndo,
    onRedo,
    tStudio,
    pageNumber,
    selectedField,
    handleDuplicateSelected,
    handleDeleteSelected,
    handleNudgeSelected,
  ]);

  if (!open) return null;

  const handleStudioUndo = () => {
    if (!canUndo) return;
    onUndo();
    setAnnouncement(tStudio('announceUndo'));
  };

  const handleStudioRedo = () => {
    if (!canRedo) return;
    onRedo();
    setAnnouncement(tStudio('announceRedo'));
  };

  const handleStudioToggleSnapping = () => {
    const next = !snappingEnabled;
    onToggleSnapping();
    setAnnouncement(next ? tStudio('announceSnappingOn') : tStudio('announceSnappingOff'));
  };

  const handleStudioPaletteDrop = (
    fieldType: SignFieldType,
    targetPage: number,
    xNorm: number,
    yNorm: number,
  ) => {
    if (!activeSignerId) return;
    pendingJumpFieldIdRef.current = null;
    onAddField(fieldType, { pageNumber: targetPage, xCenterNorm: xNorm, yCenterNorm: yNorm });
    setAnnouncement(
      tStudio('announceFieldDropped', {
        field: tStudio(`fieldLabels.${fieldType}`),
        page: String(targetPage),
      }),
    );
  };

  const handleStudioContactPresetDrop = (
    presetId: StudioContactPresetId,
    targetPage: number,
    xNorm: number,
    yNorm: number,
  ) => {
    if (!activeSignerId || !onAddContactPreset) return;
    pendingJumpFieldIdRef.current = null;
    onAddContactPreset(presetId, { pageNumber: targetPage, xCenterNorm: xNorm, yCenterNorm: yNorm });
    setAnnouncement(
      tStudio('senderPrefill.announceContactDropped', {
        preset: tStudio(`contactPresets.${presetId}`),
        page: String(targetPage),
      }),
    );
  };

  const handleToggleSenderPrefillMode = () => {
    const next = !senderPrefillMode;
    setSenderPrefillMode(next);
    setAnnouncement(next ? tStudio('senderPrefill.announceModeOn') : tStudio('senderPrefill.announceModeOff'));
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={headingId}
      data-testid="sign-prepare-studio"
      className="fixed inset-0 z-40 flex flex-col bg-background text-foreground"
    >
      {/* Empty-on-mount polite live region announcing Undo, Redo, Snapping, and field drops */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="studio-live-region">
        {announcement}
      </div>

      {/* Single compact topbar on desktop: Back + Title on left; Undo/Redo icons, Preview, Save, Send on right */}
      <header
        className={cn(
          'flex shrink-0 flex-col border-b border-border bg-card lg:flex-row lg:items-center lg:justify-between lg:gap-2 lg:px-3 lg:py-1.5',
          hasDesktopInsetTitleBar() && 'pl-[76px] lg:pl-[76px]',
        )}
        data-testid="studio-top-bar"
      >
        <div className="flex min-w-0 items-center justify-between gap-2 px-3 py-1.5 lg:contents">
          <div className="flex min-w-0 flex-1 items-center gap-2 lg:flex-initial">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 shrink-0 px-2 text-xs lg:min-h-9"
              onClick={onClose}
              data-testid="studio-close-btn"
            >
              &lt; {tStudio('backButton')}
            </Button>
            <div className="min-w-0">
              <h2
                id={headingId}
                ref={headingRef}
                tabIndex={-1}
                className="truncate text-sm font-semibold text-foreground focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none"
                data-testid="studio-heading"
              >
                {envelopeTitle}
              </h2>
              <p className="truncate text-xs text-muted-foreground" data-testid="studio-breadcrumb">
                {breadcrumbText ?? tStudio('stepBreadcrumb')}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 lg:order-3">
            {/* Save draft */}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 lg:min-h-9"
              focusableWhenDisabled
              aria-disabled={!fieldsDirty || savingFields || undefined}
              loading={savingFields}
              onClick={() => {
                if (!fieldsDirty || savingFields) return;
                onSaveDraft();
              }}
              data-testid={saveButtonTestId}
            >
              {saveButtonLabel ?? tStudio('saveDraftButton')}
            </Button>

            {!hidePrimaryAction ? (
              <div ref={sendHintWrapperRef} className="relative flex shrink-0 items-center gap-1">
                <Button
                  ref={primaryActionBtnRef}
                  type="button"
                  size="sm"
                  className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 lg:min-h-9"
                  focusableWhenDisabled
                  aria-disabled={!canSend || primaryActionLoading || undefined}
                  aria-describedby={resolvedSendDisabledReason ? sendReasonId : undefined}
                  loading={primaryActionLoading}
                  onClick={() => {
                    if (!canSend || primaryActionLoading) return;
                    onOpenSend();
                  }}
                  data-testid={primaryActionTestId}
                >
                  {resolvedPrimaryActionLabel}
                </Button>
                {resolvedSendDisabledReason ? (
                  <>
                    <StudioSendDisabledHintButton
                      btnRef={sendHintBtnRef}
                      onUnmountWhileFocused={handleSendHintUnmountWhileFocused}
                      ariaLabel={tStudio('sendDisabledHintAria', { action: resolvedPrimaryActionLabel })}
                      ariaExpanded={sendHintOpen}
                      ariaControls={sendReasonId}
                      onClick={() => setSendHintOpen((prev) => !prev)}
                    />
                    <div
                      id={sendReasonId}
                      data-testid="studio-send-disabled-reason"
                      className={cn(
                        'absolute top-full right-0 z-50 mt-1.5 w-64 max-w-[calc(100vw-2rem)] rounded-lg border border-warning/50 bg-card p-2.5 text-xs text-foreground shadow-sm [overflow-wrap:anywhere]',
                        sendHintOpen ? 'block' : 'hidden',
                      )}
                    >
                      {resolvedSendDisabledReason}
                    </div>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        <div
          className="flex flex-nowrap items-center gap-1.5 overflow-x-auto border-t border-border/70 px-3 py-1 lg:order-2 lg:ml-auto lg:overflow-visible lg:border-t-0 lg:p-0"
          data-testid="studio-secondary-toolbar"
        >
          {/* Compact Undo / Redo icon buttons */}
          <div role="group" aria-label={tStudio('historyGroupLabel')} className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 shrink-0 p-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-40 lg:min-h-9 lg:min-w-9"
              aria-label={tStudio('undoButton')}
              aria-disabled={!canUndo || undefined}
              onClick={handleStudioUndo}
              data-testid="studio-undo-btn"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                <path d="M9 14 4 9l5-5" />
                <path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
              </svg>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 shrink-0 p-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-40 lg:min-h-9 lg:min-w-9"
              aria-label={tStudio('redoButton')}
              aria-disabled={!canRedo || undefined}
              onClick={handleStudioRedo}
              data-testid="studio-redo-btn"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                <path d="m15 14 5-5-5-5" />
                <path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13" />
              </svg>
            </Button>
          </div>

          {/* Preview (Slice 83 Dry-Run) */}
          {canPreview && onOpenPreview ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 whitespace-nowrap text-xs lg:min-h-9"
              onClick={onOpenPreview}
              data-testid="studio-preview-btn"
            >
              {tStudio('previewButton')}
            </Button>
          ) : null}

          {/* Schedule send */}
          {canScheduleSend && onOpenSendLater ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 whitespace-nowrap text-xs lg:min-h-9"
              onClick={onOpenSendLater}
              data-testid="studio-schedule-send-btn"
            >
              {t('sendLater.openButton')}
            </Button>
          ) : null}
        </div>
      </header>

      {/* Mobile pane switcher (< lg) */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border bg-muted/30 px-3 py-1.5 lg:hidden">
        <Button
          type="button"
          size="sm"
          variant={mobilePane === 'fields' ? 'secondary' : 'ghost'}
          className="min-h-11 flex-1 text-xs"
          aria-pressed={mobilePane === 'fields'}
          onClick={() => setMobilePane('fields')}
        >
          {tStudio('mobileTabFields')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mobilePane === 'canvas' ? 'secondary' : 'ghost'}
          className="min-h-11 flex-1 text-xs"
          aria-pressed={mobilePane === 'canvas'}
          onClick={() => setMobilePane('canvas')}
        >
          {tStudio('mobileTabCanvas')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={mobilePane === 'right' ? 'secondary' : 'ghost'}
          className="min-h-11 flex-1 text-xs"
          aria-pressed={mobilePane === 'right'}
          onClick={() => setMobilePane('right')}
        >
          {tStudio('mobileTabPages')}
        </Button>
      </div>

      {/* 3-Pane Studio Body (right rail collapses cleanly on desktop to maximize PDF width) */}
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-1 motion-safe:transition-[grid-template-columns]',
          rightRailCollapsed
            ? 'lg:grid-cols-[288px_minmax(0,1fr)]'
            : 'lg:grid-cols-[288px_minmax(0,1fr)_272px]',
        )}
      >
        {/* Left Rail: Recipient switcher (with readiness + 1-click + Sign) + single Sender Pre-Fill + 3-group palette */}
        <aside
          aria-label={tStudio('leftRailLabel')}
          className={cn(
            'min-h-0 overflow-y-auto border-r border-border bg-card p-3',
            mobilePane === 'fields' ? 'block' : 'hidden lg:block',
          )}
          data-testid="studio-left-rail"
        >
          <SignFieldPalettePanel
            signers={signers}
            activeSignerId={activeSignerId}
            onSelectSigner={(signerId) => {
              pendingQuickAddSignatureSignerIdRef.current = null;
              onSelectSigner(signerId);
            }}
            {...(recipientsHeading ? { recipientsHeading } : {})}
            {...(editSignersLabel ? { editSignersLabel } : {})}
            onEditSigners={onEditSigners ?? onClose}
            {...(extraRecipientPanel ? { extraRecipientPanel } : {})}
            {...(onAddSelfSigner ? { onAddSelfSigner } : {})}
            addingSelfSigner={addingSelfSigner}
            canAddSelfSigner={canAddSelfSigner}
            onQuickAddSignature={handleQuickAddSignatureForSigner}
            senderPrefillToggle={
              onUpdateFieldPrefill ? (
                <Button
                  type="button"
                  variant={senderPrefillMode ? 'secondary' : 'outline'}
                  size="sm"
                  className="min-h-11 w-full justify-between gap-1.5 text-xs lg:min-h-9"
                  aria-pressed={senderPrefillMode}
                  onClick={handleToggleSenderPrefillMode}
                  data-testid="studio-prefill-mode-toggle"
                >
                  <span className="truncate">{tStudio('senderPrefill.modeToggle')}</span>
                  {prefilledFieldsCount > 0 ? (
                    <Badge variant="default" className="shrink-0 px-1.5 py-0 text-xs tabular-nums">
                      {prefilledFieldsCount}
                    </Badge>
                  ) : null}
                </Button>
              ) : undefined
            }
            fields={fields}
            editable
            onAddField={(fieldType, labelOverride) => {
              pendingJumpFieldIdRef.current = null;
              onAddField(fieldType, undefined, labelOverride);
              setAnnouncement(
                tStudio('announceFieldAdded', { field: tStudio(`fieldLabels.${fieldType}`) }),
              );
            }}
            {...(onAddContactPreset
              ? {
                  onAddContactPreset: (presetId: StudioContactPresetId) => {
                    pendingJumpFieldIdRef.current = null;
                    onAddContactPreset(presetId);
                    setAnnouncement(
                      tStudio('senderPrefill.announceContactAdded', {
                        preset: tStudio(`contactPresets.${presetId}`),
                      }),
                    );
                  },
                }
              : {})}
            onAddAttachmentPack={onAddAttachmentPack}
            effectivePageCount={pageCount}
            initialAllPosition={initialAllPosition}
            onChangeInitialAllPosition={onChangeInitialAllPosition}
            initialAllScope={initialAllScope}
            onChangeInitialAllScope={onChangeInitialAllScope}
            onInitialAllPrecedingPages={onInitialAllPrecedingPages}
            signingSignersCount={signingSignersCount}
            onInitialAllSigners={onInitialAllSigners}
            initialCoverage={initialCoverage}
            docInitialsCount={docInitialsCount}
            onClearPlacedInitials={onClearPlacedInitials}
            {...(onVySuggestFields ? { onVySuggestFields } : {})}
            vySuggestingFields={vySuggestingFields}
            vyConfidentialBlocked={vyConfidentialBlocked}
          />
        </aside>

        {/* Center Canvas: PDF starts immediately beneath the compact topbar with one floating bottom pill */}
        <section
          aria-label={tStudio('canvasRailLabel')}
          className={cn(
            'relative min-h-0 flex-col overflow-y-auto bg-muted/30 p-3 sm:p-4',
            mobilePane === 'canvas' ? 'flex' : 'hidden lg:flex',
          )}
          data-testid="studio-center-canvas"
        >
          {rightRailCollapsed ? (
            <Button
              ref={rightRailExpandRef}
              type="button"
              size="sm"
              variant="outline"
              className="sticky top-2 z-30 ml-auto mb-2 hidden min-h-9 shrink-0 items-center gap-1 rounded-full bg-card/95 px-2.5 text-xs shadow-sm backdrop-blur-xs lg:inline-flex"
              aria-expanded={false}
              aria-label={tStudio('rightRailExpandLabel')}
              onClick={() => {
                pendingRightRailFocusRef.current = 'expand';
                setRightRailCollapsed(false);
              }}
              data-testid="studio-right-rail-expand"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-3.5">
                <path d="m15 18-6-6 6-6" />
              </svg>
              <span>{tStudio('rightTabPages')}</span>
            </Button>
          ) : null}
          {canvasBanner}
          {senderPrefillMode && onUpdateFieldPrefill ? (
            <section
              aria-label={tStudio('senderPrefill.panelTitle')}
              className="mb-3 space-y-2 rounded-lg border border-border bg-card p-3 shadow-xs"
              data-testid="studio-sender-prefill-panel"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-xs font-semibold text-foreground">{tStudio('senderPrefill.panelTitle')}</h3>
                  <p className="text-xs text-muted-foreground">{tStudio('senderPrefill.panelHint')}</p>
                </div>
                {prefilledFieldsCount > 0 ? (
                  <Badge variant="secondary" className="shrink-0 text-xs tabular-nums">
                    {tStudio('senderPrefill.modeBadge', { count: String(prefilledFieldsCount) })}
                  </Badge>
                ) : null}
              </div>
              {textFieldsOnDoc.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{tStudio('senderPrefill.emptyHint')}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 text-xs"
                    disabled={!activeSignerId}
                    onClick={() => {
                      pendingJumpFieldIdRef.current = null;
                      onAddField('text');
                    }}
                    data-testid="studio-prefill-add-text-btn"
                  >
                    {tStudio('senderPrefill.addQuickTextButton')}
                  </Button>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {textFieldsOnDoc.map((field) => {
                    const fieldLabel = field.label?.trim() || t('fields.types.text');
                    const ownerName = signerNameById.get(field.signerId) ?? '';
                    const val = field.prefillValue ?? '';
                    return (
                      <div
                        key={field.localId}
                        className="flex flex-col gap-1 rounded-md border border-border bg-background p-2"
                        data-testid={`studio-prefill-row-${field.localId}`}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <button
                            type="button"
                            className="min-h-11 truncate text-left font-medium text-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            onClick={() => {
                              onPageChange(field.pageNumber);
                              handleSelectSingleField(field.localId);
                            }}
                          >
                            {fieldLabel}
                          </button>
                          <span className="shrink-0 text-muted-foreground">
                            {tStudio('pageNumberLabel', { page: String(field.pageNumber) })}
                            {ownerName ? ` - ${ownerName}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Input
                            value={val}
                            maxLength={SIGN_FIELD_PREFILL_MAX_CHARS}
                            aria-label={`${fieldLabel} (${tStudio('senderPrefill.inspectorLabel')})`}
                            placeholder={tStudio('senderPrefill.inspectorPlaceholder')}
                            className="min-h-11 text-xs"
                            data-testid={`studio-prefill-input-${field.localId}`}
                            onChange={(event) => {
                              const next = event.target.value;
                              onUpdateFieldPrefill(field.localId, next.length > 0 ? next : null);
                            }}
                          />
                          {val.length > 0 ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11 shrink-0 px-2 text-xs"
                              data-testid={`studio-prefill-clear-${field.localId}`}
                              onClick={() => onUpdateFieldPrefill(field.localId, null)}
                            >
                              {tStudio('senderPrefill.clearButton')}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          ) : null}
          {showSelectionBar ? (
            <StudioAlignmentToolbar
              selectedCount={activeSelectedFields.length}
              samePageCount={samePageFields.length}
              canAlign={canAlign}
              canDuplicate={canDuplicate}
              canCopyToNextPage={canCopyToNextPage}
              onSelectAllOnPage={handleSelectAllOnPage}
              onAlignLeft={() => handleAlignSelected('left')}
              onAlignTop={() => handleAlignSelected('top')}
              onMatchWidth={handleMatchWidthSelected}
              onDuplicate={handleDuplicateSelected}
              onCopyToNextPage={handleCopySelectedToNextPage}
              onDelete={handleDeleteSelected}
              shortcutsOpen={shortcutsPopoverOpen}
              onShortcutsOpenChange={setShortcutsPopoverOpen}
              nestedDialogOpen={nestedDialogOpen}
            />
          ) : null}
          <PdfCanvasViewer
            pdfBytes={pdfBytes}
            pageNumber={pageNumber}
            pageCount={pageCount}
            scale={scale}
            onPageChange={handleManualPageChange}
            onScaleChange={onScaleChange}
            {...(onPageCountDetected ? { onPageCountDetected } : {})}
            onRenderStatusChange={handleCanvasRenderStatusChange}
            onPaletteDrop={handleStudioPaletteDrop}
            {...(onAddContactPreset ? { onContactPresetDrop: handleStudioContactPresetDrop } : {})}
            controlsPlacement="floating-bottom"
            snappingEnabled={snappingEnabled}
            onToggleSnapping={handleStudioToggleSnapping}
            floatingLabels={{
              toolbarLabel: tStudio('floatingToolbarLabel'),
              snappingToggle: tStudio('snappingToggle'),
              compactReaderShortLabel: tStudio('compactReaderShortLabel'),
              compactReaderExitShortLabel: tStudio('compactReaderExitShortLabel'),
              zoomGroupLabel: tStudio('zoomGroupLabel'),
            }}
            renderOverlay={(page) => (
              <FieldOverlayLayer
                pageNumber={page}
                fields={fieldsOnDoc}
                proposals={proposals}
                signers={signers}
                selectedFieldId={selectedFieldId}
                selectedFieldIds={activeSelectedIdSet}
                editable
                snappingEnabled={snappingEnabled}
                onSelectField={handleSelectSingleField}
                onToggleFieldSelection={handleToggleFieldSelection}
                onUpdateFieldBox={onUpdateFieldBox}
                {...(onCommitFieldBox ? { onCommitFieldBox } : {})}
                onDeleteField={onDeleteField}
                onApplyProposal={onApplyProposal}
                onDismissProposal={onDismissProposal}
              />
            )}
          />
        </section>

        {/* Right Rail: Page Thumbnails + Field Properties toggle with desktop collapse */}
        <aside
          aria-label={tStudio('rightRailLabel')}
          className={cn(
            'min-h-0 flex-col border-l border-border bg-card',
            mobilePane === 'right'
              ? rightRailCollapsed
                ? 'flex lg:hidden'
                : 'flex'
              : rightRailCollapsed
                ? 'hidden'
                : 'hidden lg:flex',
          )}
          data-testid="studio-right-rail"
        >
          <div className="flex shrink-0 items-center gap-1 border-b border-border p-2" role="group" aria-label={tStudio('rightRailTabsLabel')}>
            <Button
              type="button"
              size="sm"
              variant={rightTab === 'pages' ? 'secondary' : 'ghost'}
              className="min-h-11 flex-1 text-xs lg:min-h-9"
              aria-pressed={rightTab === 'pages'}
              onClick={() => setRightTab('pages')}
              data-testid="studio-right-tab-pages"
            >
              {tStudio('rightTabPages')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={rightTab === 'properties' ? 'secondary' : 'ghost'}
              className="min-h-11 flex-1 text-xs lg:min-h-9"
              aria-pressed={rightTab === 'properties'}
              onClick={() => setRightTab('properties')}
              data-testid="studio-right-tab-properties"
            >
              {tStudio('rightTabProperties')}
            </Button>
            <Button
              ref={rightRailToggleRef}
              type="button"
              size="sm"
              variant="ghost"
              className="hidden min-h-9 min-w-9 shrink-0 p-0 text-muted-foreground hover:text-foreground lg:inline-flex"
              aria-expanded={!rightRailCollapsed}
              aria-label={tStudio('rightRailCollapseLabel')}
              onClick={() => {
                pendingRightRailFocusRef.current = 'collapse';
                setRightRailCollapsed(true);
              }}
              data-testid="studio-right-rail-toggle"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {rightTab === 'pages' ? (
              <PdfPageThumbnailsRail
                pdfBytes={pdfBytes}
                pageCount={pageCount}
                activePage={pageNumber}
                fieldsOnDoc={fieldsOnDoc}
                documents={documents}
                activeDocKey={activeDocKey}
                onSelectDocument={handleManualSelectDocument}
                onSelectPage={handleManualPageChange}
                canPrepPages={canPrepPages}
                preppingPages={preppingPages}
                {...(onApplyPagePrep ? { onApplyPagePrep } : {})}
              />
            ) : selectedFieldId ? (
              inspectorContent
            ) : (
              <p className="text-xs text-muted-foreground" data-testid="studio-no-field-selected">
                {tStudio('selectFieldHint')}
              </p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
