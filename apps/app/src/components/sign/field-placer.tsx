// SPDX-License-Identifier: AGPL-3.0-only
// Interactive normalized [0..1] PDF field placer with pointer drag/resize, keyboard nudge, and Vy AI proposal overlays (#3325).
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type { SignProposedField, SignSignerRecord } from '../../lib/sign-api.ts';
import {
  clampFieldBox,
  nudgeFieldBox,
  resizeFieldBox,
  signerChipStyle,
  type DraftFieldPlacement,
  type NormalizedBox,
} from '../../lib/sign-fields.ts';
import { snapFieldBoxToPeers, type SnapGuide } from '../../lib/sign-prepare-studio.ts';
import {
  nudgeFieldWithinBounds,
  type StudioNudgeDirection,
} from '../../features/sign/studio-field-geometry.ts';
export { PricingTableConfigEditor } from './pricing-table-config-editor.tsx';
export {
  SignStudioRoleBalanceBar,
  type SignStudioRoleBalanceBarProps,
} from './SignStudioRoleBalanceBar.tsx';

export interface FieldOverlayProps {
  pageNumber: number;
  fields: readonly DraftFieldPlacement[];
  proposals: readonly SignProposedField[];
  signers: readonly SignSignerRecord[];
  selectedFieldId: string | null;
  selectedFieldIds?: ReadonlySet<string>;
  editable: boolean;
  snappingEnabled?: boolean;
  onSelectField: (fieldId: string | null) => void;
  onToggleFieldSelection?: (fieldId: string) => void;
  onUpdateFieldBox: (fieldId: string, box: NormalizedBox) => void;
  onCommitFieldBox?: (fieldId: string, originBox: NormalizedBox, finalBox: NormalizedBox) => void;
  onDeleteField: (fieldId: string) => void;
  onApplyProposal: (proposal: SignProposedField, adjustedBox?: NormalizedBox) => void;
  onDismissProposal: (proposalId: string) => void;
}

interface ActivePointerDrag {
  kind: 'field' | 'resize' | 'proposal';
  id: string;
  startX: number;
  startY: number;
  originBox: NormalizedBox;
  containerWidth: number;
  containerHeight: number;
  proposal?: SignProposedField;
}

export function FieldOverlayLayer({
  pageNumber,
  fields,
  proposals,
  signers,
  selectedFieldId,
  selectedFieldIds,
  editable,
  snappingEnabled = false,
  onSelectField,
  onToggleFieldSelection,
  onUpdateFieldBox,
  onCommitFieldBox,
  onDeleteField,
  onApplyProposal,
  onDismissProposal,
}: FieldOverlayProps) {
  const t = useTranslations('sign');
  const layerRef = useRef<HTMLDivElement | null>(null);
  const lastDragBoxRef = useRef<NormalizedBox | null>(null);
  const [drag, setDrag] = useState<ActivePointerDrag | null>(null);
  const [dragBox, setDragBox] = useState<NormalizedBox | null>(null);
  const [activeGuides, setActiveGuides] = useState<readonly SnapGuide[]>([]);
  const [proposalDraftBox, setProposalDraftBox] = useState<Record<string, NormalizedBox>>({});

  const signerIndexById = new Map<string, number>();
  const signerNameById = new Map<string, string>();
  signers.forEach((signer, idx) => {
    signerIndexById.set(signer.id, idx);
    signerNameById.set(signer.id, signer.name);
  });

  const pageFields = fields.filter((f) => f.pageNumber === pageNumber);
  const pageProposals = proposals.filter((p) => p.pageNumber === pageNumber);

  const releaseCapture = (event: React.PointerEvent<HTMLElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const beginDrag = (
    event: React.PointerEvent<HTMLElement>,
    kind: ActivePointerDrag['kind'],
    id: string,
    originBox: NormalizedBox,
    proposal?: SignProposedField,
  ) => {
    if (!editable || !layerRef.current) return;
    event.stopPropagation();
    const isMultiSelectModifier = Boolean(
      onToggleFieldSelection && (event.shiftKey || event.ctrlKey || event.metaKey),
    );
    if (kind === 'field' && isMultiSelectModifier) {
      return;
    }
    const rect = layerRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (kind === 'field' || kind === 'resize') {
      onSelectField(id);
      lastDragBoxRef.current = originBox;
      setDragBox(originBox);
    }
    setActiveGuides([]);
    setDrag({
      kind,
      id,
      startX: event.clientX,
      startY: event.clientY,
      originBox,
      containerWidth: rect.width,
      containerHeight: rect.height,
      ...(proposal ? { proposal } : {}),
    });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLElement>) => {
    if (!drag) return;
    const dx = (event.clientX - drag.startX) / drag.containerWidth;
    const dy = (event.clientY - drag.startY) / drag.containerHeight;

    if (drag.kind === 'field' || drag.kind === 'resize') {
      const rawNext =
        drag.kind === 'field'
          ? nudgeFieldBox(drag.originBox, dx, dy)
          : resizeFieldBox(drag.originBox, dx, dy);
      if (snappingEnabled) {
        const peers = pageFields.filter((f) => f.localId !== drag.id);
        const snapped = snapFieldBoxToPeers(rawNext, peers, drag.kind === 'resize' ? 'resize' : 'move');
        lastDragBoxRef.current = snapped.box;
        setActiveGuides(snapped.guides);
        setDragBox(snapped.box);
      } else {
        lastDragBoxRef.current = rawNext;
        setActiveGuides([]);
        setDragBox(rawNext);
      }
    } else if (drag.kind === 'proposal') {
      const next = nudgeFieldBox(drag.originBox, dx, dy);
      setProposalDraftBox((prev) => ({ ...prev, [drag.id]: next }));
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLElement>) => {
    releaseCapture(event);
    if (!drag) return;
    if (drag.kind === 'field' || drag.kind === 'resize') {
      const finalBox = lastDragBoxRef.current ?? drag.originBox;
      if (
        finalBox.xNorm !== drag.originBox.xNorm ||
        finalBox.yNorm !== drag.originBox.yNorm ||
        finalBox.wNorm !== drag.originBox.wNorm ||
        finalBox.hNorm !== drag.originBox.hNorm
      ) {
        onUpdateFieldBox(drag.id, finalBox);
        onCommitFieldBox?.(drag.id, drag.originBox, finalBox);
      }
    }
    if (drag.kind === 'proposal' && drag.proposal) {
      const movedBox = proposalDraftBox[drag.id];
      const movedDistance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (movedBox && movedDistance >= 6) {
        onApplyProposal(drag.proposal, movedBox);
      }
      setProposalDraftBox((prev) => {
        const copy = { ...prev };
        delete copy[drag.id];
        return copy;
      });
    }
    lastDragBoxRef.current = null;
    setDragBox(null);
    setActiveGuides([]);
    setDrag(null);
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLElement>) => {
    releaseCapture(event);
    if (!drag) return;
    if (drag.kind === 'proposal') {
      setProposalDraftBox((prev) => {
        if (!(drag.id in prev)) return prev;
        const copy = { ...prev };
        delete copy[drag.id];
        return copy;
      });
    }
    lastDragBoxRef.current = null;
    setDragBox(null);
    setActiveGuides([]);
    setDrag(null);
  };

  const handleFieldKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, field: DraftFieldPlacement) => {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      if (event.shiftKey && onToggleFieldSelection) {
        onToggleFieldSelection(field.localId);
        return;
      }
      onSelectField(field.localId);
      return;
    }
    if (!editable) return;
    if (event.ctrlKey || event.metaKey) return;
    // When multiple fields are selected and this focused field is part of the selection,
    // let Arrow / Delete bubble to Prepare Studio's multi-field handler.
    if (
      selectedFieldIds &&
      selectedFieldIds.size > 1 &&
      selectedFieldIds.has(field.localId) &&
      !event.altKey
    ) {
      return;
    }
    const isArrow = event.key.startsWith('Arrow');
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onDeleteField(field.localId);
      return;
    }
    if (!isArrow) return;
    event.preventDefault();
    const originBox = clampFieldBox(field);
    let nextBox: NormalizedBox;
    if (event.altKey) {
      const resizeStep = event.shiftKey ? 0.05 : 0.01;
      const dx = event.key === 'ArrowRight' ? resizeStep : event.key === 'ArrowLeft' ? -resizeStep : 0;
      const dy = event.key === 'ArrowDown' ? resizeStep : event.key === 'ArrowUp' ? -resizeStep : 0;
      nextBox = resizeFieldBox(originBox, dx, dy);
    } else {
      const direction: StudioNudgeDirection =
        event.key === 'ArrowRight'
          ? 'right'
          : event.key === 'ArrowLeft'
            ? 'left'
            : event.key === 'ArrowDown'
              ? 'down'
              : 'up';
      nextBox = nudgeFieldWithinBounds(originBox, direction, { coarse: event.shiftKey });
    }
    if (
      nextBox.xNorm === originBox.xNorm &&
      nextBox.yNorm === originBox.yNorm &&
      nextBox.wNorm === originBox.wNorm &&
      nextBox.hNorm === originBox.hNorm
    ) {
      return;
    }
    onUpdateFieldBox(field.localId, nextBox);
    onCommitFieldBox?.(field.localId, originBox, nextBox);
  };

  return (
    <div ref={layerRef} className="pointer-events-none relative h-full w-full" data-testid="field-overlay-layer">
      {activeGuides.map((guide, index) =>
        guide.axis === 'x' ? (
          <div
            key={`x-${guide.position}-${index}`}
            aria-hidden="true"
            data-testid="snap-guide-x"
            style={{ left: `${guide.position * 100}%` }}
            className="pointer-events-none absolute inset-y-0 z-30 border-l border-dashed border-primary"
          />
        ) : (
          <div
            key={`y-${guide.position}-${index}`}
            aria-hidden="true"
            data-testid="snap-guide-y"
            style={{ top: `${guide.position * 100}%` }}
            className="pointer-events-none absolute inset-x-0 z-30 border-t border-dashed border-primary"
          />
        ),
      )}
      {pageProposals.map((proposal) => {
        const box = proposalDraftBox[proposal.proposalId] ?? clampFieldBox(proposal);
        const signerName = signerNameById.get(proposal.signerId) ?? '';
        return (
          <div
            key={proposal.proposalId}
            data-testid={`vy-proposal-field-${proposal.proposalId}`}
            onPointerDown={(e) => beginDrag(e, 'proposal', proposal.proposalId, box, proposal)}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            style={{
              left: `${box.xNorm * 100}%`,
              top: `${box.yNorm * 100}%`,
              width: `${box.wNorm * 100}%`,
              height: `${box.hNorm * 100}%`,
            }}
            className={cn(
              'pointer-events-auto absolute flex flex-col justify-between rounded-md border-2 border-dashed border-proposal bg-proposal/10 p-1 text-proposal select-none',
              editable && 'touch-none cursor-grab active:cursor-grabbing',
            )}
          >
            <div className="flex items-center justify-between gap-1 overflow-hidden">
              <Badge variant="proposal" className="truncate px-1 py-0 text-xs">
                {t('vy.proposalBadge')}
              </Badge>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="truncate text-xs font-medium">
                {t(`fields.types.${proposal.fieldType}`)}
                {signerName ? ` - ${signerName}` : ''}
              </span>
              {editable ? (
                <div className="flex shrink-0 items-center gap-1" onPointerDown={(e) => e.stopPropagation()}>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-5 px-1.5 text-xs"
                    onClick={() => onApplyProposal(proposal)}
                  >
                    {t('vy.applyProposal')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-5 px-1.5 text-xs"
                    onClick={() => onDismissProposal(proposal.proposalId)}
                  >
                    {t('vy.dismissProposal')}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}

      {pageFields.map((field) => {
        const idx = signerIndexById.get(field.signerId) ?? 0;
        const signerName = signerNameById.get(field.signerId) ?? '';
        const palette = signerChipStyle(idx);
        const isSelected = field.localId === selectedFieldId || Boolean(selectedFieldIds?.has(field.localId));
        const prefillPreview = field.fieldType === 'text' ? (field.prefillValue?.trim() ?? '') : '';
        const displayBox =
          drag && (drag.kind === 'field' || drag.kind === 'resize') && drag.id === field.localId && dragBox
            ? dragBox
            : field;
        return (
          <div
            key={field.localId}
            role="button"
            tabIndex={0}
            aria-label={`${field.label?.trim() || t(`fields.types.${field.fieldType}`)}${prefillPreview ? `: ${prefillPreview}` : ''}${signerName ? ` - ${signerName}` : ''}`}
            data-testid={`placed-field-${field.localId}`}
            data-signer-id={field.signerId}
            data-field-page={field.pageNumber}
            data-selected={isSelected ? 'true' : undefined}
            onClick={(e) => {
              e.stopPropagation();
              if ((e.shiftKey || e.ctrlKey || e.metaKey) && onToggleFieldSelection) {
                onToggleFieldSelection(field.localId);
                return;
              }
              onSelectField(field.localId);
            }}
            onKeyDown={(e) => handleFieldKeyDown(e, field)}
            onPointerDown={(e) => beginDrag(e, 'field', field.localId, field)}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            style={{
              left: `${displayBox.xNorm * 100}%`,
              top: `${displayBox.yNorm * 100}%`,
              width: `${displayBox.wNorm * 100}%`,
              height: `${displayBox.hNorm * 100}%`,
            }}
            className={cn(
              'pointer-events-auto absolute flex scroll-mt-20 flex-col justify-between rounded-md border-2 p-1 text-xs select-none focus-visible:ring-3 focus-visible:ring-ring/60 focus-visible:outline-none',
              palette.border,
              palette.fill,
              palette.text,
              isSelected && 'ring-2 ring-ring',
              editable ? 'touch-none cursor-grab active:cursor-grabbing' : 'cursor-pointer',
            )}
          >
            <div className="flex items-center justify-between gap-1 overflow-hidden">
              <span className="truncate font-semibold">{field.label?.trim() || t(`fields.types.${field.fieldType}`)}</span>
              {field.proposedByAi ? (
                <Badge variant="proposal" className="shrink-0 px-1 py-0 text-xs">
                  {t('fields.proposedBadge')}
                </Badge>
              ) : null}
            </div>
            {prefillPreview ? (
              <div
                className="truncate rounded-xs bg-background/85 px-1 text-xs font-medium text-foreground"
                data-testid={`placed-field-prefill-${field.localId}`}
              >
                {prefillPreview}
              </div>
            ) : null}
            <div className="flex min-w-0 items-center justify-between gap-1">
              <span className="min-w-0 truncate text-xs opacity-90">{signerName}</span>
              {editable ? (
                <span
                  data-resize-handle="true"
                  onPointerDown={(e) => beginDrag(e, 'resize', field.localId, field)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                  className="relative size-3 shrink-0 touch-none cursor-nwse-resize rounded-xs border border-current bg-background/80 after:absolute after:-inset-3 after:content-[''] [@media(pointer:coarse)]:after:-inset-4"
                  aria-hidden="true"
                />
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
