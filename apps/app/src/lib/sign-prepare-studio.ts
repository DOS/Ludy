// SPDX-License-Identifier: AGPL-3.0-only
// Pure geometry, alignment snapping, Undo/Redo history, drag-and-drop, and DocuSign-style palette grouping
// helpers for the full-screen 3-pane eSign Prepare Studio (Slice 87, #8763).
import { stripMstFromRoleLabel } from '../features/sign/vietnam-mst.ts';
import {
  SIGN_FIELD_TYPES,
  clampFieldBox,
  normalizeFieldPrefillValue,
  roundNorm,
  type DraftFieldPlacement,
  type NormalizedBox,
  type SignFieldType,
} from './sign-fields.ts';

export const STUDIO_HISTORY_MAX_SNAPSHOTS = 50;
export const STUDIO_SNAP_THRESHOLD = 0.012;
export const STUDIO_DRAG_MIME = 'application/x-ludy-sign-field';
export const STUDIO_COACHMARK_STORAGE_PREFIX = 'ludy:sign:prepare-studio:coachmark:v1:';

export type StudioPaletteGroupId = 'signature' | 'details' | 'inputs' | 'actions';

export interface StudioPaletteGroup {
  readonly id: StudioPaletteGroupId;
  readonly fieldTypes: readonly SignFieldType[];
}

// DocuSign-style 2-column grouped tiles with short 1-2 word headings; top 4 core fields
// (signature, initials, date, text) sit immediately at the top without scrolling.
export const STUDIO_PALETTE_GROUPS: readonly StudioPaletteGroup[] = [
  { id: 'signature', fieldTypes: ['signature', 'initials', 'date'] },
  { id: 'details', fieldTypes: ['text', 'number'] },
  { id: 'inputs', fieldTypes: ['checkbox', 'dropdown', 'radio'] },
  { id: 'actions', fieldTypes: ['stamp', 'image', 'attachment', 'formula', 'pricing_table'] },
] as const;

export type StudioContactPresetId = 'full_name' | 'email' | 'company' | 'title' | 'phone';

export interface StudioContactPreset {
  readonly id: StudioContactPresetId;
  readonly fieldType: 'text';
  readonly fieldKey: string;
}

// 1-click Contact Info auto-fill presets (Slice 96, #9614): place a text field with semantic label,
// deterministic fieldKey, and signer/CRM prefillValue.
export const STUDIO_CONTACT_PRESETS: readonly StudioContactPreset[] = [
  { id: 'full_name', fieldType: 'text', fieldKey: 'contact_full_name' },
  { id: 'email', fieldType: 'text', fieldKey: 'contact_email' },
  { id: 'company', fieldType: 'text', fieldKey: 'contact_company' },
  { id: 'title', fieldType: 'text', fieldKey: 'contact_title' },
  { id: 'phone', fieldType: 'text', fieldKey: 'contact_phone' },
] as const;

export interface StudioCrmContactContext {
  readonly kind?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly jobTitle?: string | null | undefined;
  readonly company?: { readonly name?: string | null | undefined } | null | undefined;
}

export interface StudioSignerPrefillSource {
  readonly name?: string | null | undefined;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
}

export function filterStudioContactPresets(
  presets: readonly StudioContactPreset[],
  rawQuery: string,
  resolveLabel: (presetId: StudioContactPresetId) => string,
): StudioContactPreset[] {
  const normalized = normalizeSearchText(rawQuery);
  if (!normalized) {
    return [...presets];
  }
  return presets.filter((preset) => {
    const label = normalizeSearchText(resolveLabel(preset.id));
    const key = normalizeSearchText(preset.id.replace(/_/g, ' '));
    return label.includes(normalized) || key.includes(normalized);
  });
}

function normalizePhoneDigits(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\D+/g, '');
}

export function matchCrmContactForSigner(
  signer: StudioSignerPrefillSource | null | undefined,
  crmContacts: readonly StudioCrmContactContext[] = [],
): StudioCrmContactContext | null {
  if (!signer || crmContacts.length === 0) return null;
  const signerEmail = signer.email?.trim().toLowerCase() ?? '';
  if (signerEmail) {
    const byEmail = crmContacts.find((c) => (c.email?.trim().toLowerCase() ?? '') === signerEmail);
    if (byEmail) return byEmail;
  }
  const signerPhone = normalizePhoneDigits(signer.phone);
  if (signerPhone.length >= 7) {
    const byPhone = crmContacts.find((c) => {
      const candidate = normalizePhoneDigits(c.phone);
      return candidate.length >= 7 && candidate === signerPhone;
    });
    if (byPhone) return byPhone;
  }
  const signerName = normalizeSearchText(signer.name ?? '');
  if (signerName) {
    const byName = crmContacts.find((c) => normalizeSearchText(c.name ?? '') === signerName);
    if (byName) return byName;
  }
  return null;
}

export function resolveContactPresetPrefillValue(
  presetId: StudioContactPresetId,
  signer: StudioSignerPrefillSource | null | undefined,
  crmContacts: readonly StudioCrmContactContext[] = [],
): string | null {
  if (!signer) return null;
  const crmMatch = matchCrmContactForSigner(signer, crmContacts);
  switch (presetId) {
    case 'full_name':
      return normalizeFieldPrefillValue(signer.name);
    case 'email':
      return normalizeFieldPrefillValue(signer.email ?? crmMatch?.email);
    case 'company':
      return normalizeFieldPrefillValue(
        crmMatch?.company?.name ?? (crmMatch?.kind === 'company' ? crmMatch.name : null),
      );
    case 'title':
      return normalizeFieldPrefillValue(crmMatch?.jobTitle ?? stripMstFromRoleLabel(signer.roleLabel));
    case 'phone':
      return normalizeFieldPrefillValue(signer.phone ?? crmMatch?.phone);
  }
}

export function resolveUniqueContactFieldKey(baseKey: string, existingKeys: ReadonlySet<string>): string {
  if (!existingKeys.has(baseKey)) return baseKey;
  let counter = 2;
  let candidate = `${baseKey}_${counter}`;
  while (existingKeys.has(candidate)) {
    counter += 1;
    candidate = `${baseKey}_${counter}`;
  }
  return candidate;
}

export function filterStudioPaletteGroups(
  groups: readonly StudioPaletteGroup[],
  rawQuery: string,
  resolveLabel: (fieldType: SignFieldType) => string,
): StudioPaletteGroup[] {
  const normalized = normalizeSearchText(rawQuery);
  if (!normalized) {
    return groups.map((group) => ({ id: group.id, fieldTypes: [...group.fieldTypes] }));
  }
  const filtered: StudioPaletteGroup[] = [];
  for (const group of groups) {
    const matches = group.fieldTypes.filter((fieldType) => {
      const label = normalizeSearchText(resolveLabel(fieldType));
      const key = normalizeSearchText(fieldType.replace(/_/g, ' '));
      return label.includes(normalized) || key.includes(normalized);
    });
    if (matches.length > 0) {
      filtered.push({ id: group.id, fieldTypes: matches });
    }
  }
  return filtered;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'd')
    .toLowerCase()
    .trim();
}

export interface SnapGuide {
  readonly axis: 'x' | 'y';
  readonly position: number;
}

export interface SnapResult {
  readonly box: NormalizedBox;
  readonly guides: readonly SnapGuide[];
}

export function snapFieldBoxToPeers(
  candidate: NormalizedBox,
  peers: readonly NormalizedBox[],
  mode: 'move' | 'resize' = 'move',
  threshold: number = STUDIO_SNAP_THRESHOLD,
): SnapResult {
  const clamped = clampFieldBox(candidate);
  if (peers.length === 0 || !Number.isFinite(threshold) || threshold <= 0) {
    return { box: clamped, guides: [] };
  }

  let bestDx = 0;
  let bestDistX = threshold + 1e-9;
  let guideX: number | null = null;

  let bestDy = 0;
  let bestDistY = threshold + 1e-9;
  let guideY: number | null = null;

  const candXEdges =
    mode === 'resize'
      ? [clamped.xNorm + clamped.wNorm]
      : [clamped.xNorm, clamped.xNorm + clamped.wNorm / 2, clamped.xNorm + clamped.wNorm];
  const candYEdges =
    mode === 'resize'
      ? [clamped.yNorm + clamped.hNorm]
      : [clamped.yNorm, clamped.yNorm + clamped.hNorm / 2, clamped.yNorm + clamped.hNorm];

  for (const rawPeer of peers) {
    const peer = clampFieldBox(rawPeer);
    const peerXEdges = [peer.xNorm, peer.xNorm + peer.wNorm / 2, peer.xNorm + peer.wNorm];
    for (const cEdge of candXEdges) {
      for (const pEdge of peerXEdges) {
        const delta = pEdge - cEdge;
        const dist = Math.abs(delta);
        if (dist <= threshold && dist < bestDistX - 1e-9) {
          bestDistX = dist;
          bestDx = delta;
          guideX = roundNorm(pEdge);
        }
      }
    }

    const peerYEdges = [peer.yNorm, peer.yNorm + peer.hNorm / 2, peer.yNorm + peer.hNorm];
    for (const cEdge of candYEdges) {
      for (const pEdge of peerYEdges) {
        const delta = pEdge - cEdge;
        const dist = Math.abs(delta);
        if (dist <= threshold && dist < bestDistY - 1e-9) {
          bestDistY = dist;
          bestDy = delta;
          guideY = roundNorm(pEdge);
        }
      }
    }
  }

  const adjusted: NormalizedBox =
    mode === 'resize'
      ? clampFieldBox({
          xNorm: clamped.xNorm,
          yNorm: clamped.yNorm,
          wNorm: guideX !== null ? clamped.wNorm + bestDx : clamped.wNorm,
          hNorm: guideY !== null ? clamped.hNorm + bestDy : clamped.hNorm,
        })
      : clampFieldBox({
          xNorm: guideX !== null ? clamped.xNorm + bestDx : clamped.xNorm,
          yNorm: guideY !== null ? clamped.yNorm + bestDy : clamped.yNorm,
          wNorm: clamped.wNorm,
          hNorm: clamped.hNorm,
        });

  const guides: SnapGuide[] = [];
  if (guideX !== null) guides.push({ axis: 'x', position: guideX });
  if (guideY !== null) guides.push({ axis: 'y', position: guideY });
  return { box: adjusted, guides };
}

export interface FieldHistoryState {
  readonly past: readonly (readonly DraftFieldPlacement[])[];
  readonly present: readonly DraftFieldPlacement[];
  readonly future: readonly (readonly DraftFieldPlacement[])[];
}

export function cloneFieldPlacement(field: DraftFieldPlacement): DraftFieldPlacement {
  const clonedOptions = Array.isArray(field.options)
    ? [...field.options]
    : field.options && typeof field.options === 'object'
      ? {
          ...field.options,
          packages: field.options.packages.map((pkg) => ({ ...pkg })),
          addons: (field.options.addons ?? []).map((addon) => ({ ...addon })),
        }
      : field.options ?? null;

  return {
    ...field,
    options: clonedOptions,
    condition: field.condition ? { ...field.condition } : field.condition ?? null,
    formula: field.formula ? { ...field.formula } : field.formula ?? null,
    validation: field.validation ? { ...field.validation } : field.validation ?? null,
  };
}

export function cloneFieldSnapshot(fields: readonly DraftFieldPlacement[]): DraftFieldPlacement[] {
  return fields.map(cloneFieldPlacement);
}

export function areFieldSnapshotsEqual(
  a: readonly DraftFieldPlacement[],
  b: readonly DraftFieldPlacement[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.localId !== right.localId ||
      left.documentId !== right.documentId ||
      (left.docIndex ?? 1) !== (right.docIndex ?? 1) ||
      left.signerId !== right.signerId ||
      left.fieldType !== right.fieldType ||
      left.pageNumber !== right.pageNumber ||
      left.xNorm !== right.xNorm ||
      left.yNorm !== right.yNorm ||
      left.wNorm !== right.wNorm ||
      left.hNorm !== right.hNorm ||
      left.label !== right.label ||
      left.required !== right.required ||
      left.proposedByAi !== right.proposedByAi ||
      left.fieldKey !== right.fieldKey ||
      left.fontSizePt !== right.fontSizePt ||
      (left.prefillValue ?? null) !== (right.prefillValue ?? null)
    ) {
      return false;
    }
    if (JSON.stringify(left.options ?? null) !== JSON.stringify(right.options ?? null)) return false;
    if (JSON.stringify(left.condition ?? null) !== JSON.stringify(right.condition ?? null)) return false;
    if (JSON.stringify(left.formula ?? null) !== JSON.stringify(right.formula ?? null)) return false;
    if (JSON.stringify(left.validation ?? null) !== JSON.stringify(right.validation ?? null)) return false;
  }
  return true;
}

export function createFieldHistory(initial: readonly DraftFieldPlacement[] = []): FieldHistoryState {
  return {
    past: [],
    present: cloneFieldSnapshot(initial),
    future: [],
  };
}

export function pushFieldHistory(
  state: FieldHistoryState,
  nextFields: readonly DraftFieldPlacement[],
  maxSnapshots: number = STUDIO_HISTORY_MAX_SNAPSHOTS,
): FieldHistoryState {
  if (areFieldSnapshotsEqual(state.present, nextFields)) {
    return state;
  }
  const cap = Math.max(1, Math.floor(maxSnapshots));
  const nextPast = [...state.past, cloneFieldSnapshot(state.present)];
  const trimmedPast = nextPast.length > cap ? nextPast.slice(nextPast.length - cap) : nextPast;
  return {
    past: trimmedPast,
    present: cloneFieldSnapshot(nextFields),
    future: [],
  };
}

export function commitDraggedFieldHistory(
  state: FieldHistoryState,
  previousSnapshot: readonly DraftFieldPlacement[],
  finalSnapshot: readonly DraftFieldPlacement[],
  maxSnapshots: number = STUDIO_HISTORY_MAX_SNAPSHOTS,
): FieldHistoryState {
  if (areFieldSnapshotsEqual(previousSnapshot, finalSnapshot)) {
    return state;
  }
  const cap = Math.max(1, Math.floor(maxSnapshots));
  const nextPast = [...state.past, cloneFieldSnapshot(previousSnapshot)];
  const trimmedPast = nextPast.length > cap ? nextPast.slice(nextPast.length - cap) : nextPast;
  return {
    past: trimmedPast,
    present: cloneFieldSnapshot(finalSnapshot),
    future: [],
  };
}

export function undoFieldHistory(
  state: FieldHistoryState,
  maxSnapshots: number = STUDIO_HISTORY_MAX_SNAPSHOTS,
): FieldHistoryState {
  if (state.past.length === 0) return state;
  const cap = Math.max(1, Math.floor(maxSnapshots));
  const previous = state.past[state.past.length - 1]!;
  const nextPast = state.past.slice(0, state.past.length - 1);
  const nextFuture = [cloneFieldSnapshot(state.present), ...state.future].slice(0, cap);
  return {
    past: nextPast,
    present: cloneFieldSnapshot(previous),
    future: nextFuture,
  };
}

export function redoFieldHistory(
  state: FieldHistoryState,
  maxSnapshots: number = STUDIO_HISTORY_MAX_SNAPSHOTS,
): FieldHistoryState {
  if (state.future.length === 0) return state;
  const cap = Math.max(1, Math.floor(maxSnapshots));
  const next = state.future[0]!;
  const nextFuture = state.future.slice(1);
  const nextPast = [...state.past, cloneFieldSnapshot(state.present)];
  const trimmedPast = nextPast.length > cap ? nextPast.slice(nextPast.length - cap) : nextPast;
  return {
    past: trimmedPast,
    present: cloneFieldSnapshot(next),
    future: nextFuture,
  };
}

export function canUndoFieldHistory(state: FieldHistoryState): boolean {
  return state.past.length > 0;
}

export function canRedoFieldHistory(state: FieldHistoryState): boolean {
  return state.future.length > 0;
}

const SIGN_FIELD_TYPE_SET: ReadonlySet<string> = new Set(SIGN_FIELD_TYPES);
const STUDIO_DRAG_PAYLOAD_PREFIX = 'ludy-sign-field:';
const STUDIO_CONTACT_PRESET_ID_SET: ReadonlySet<string> = new Set(STUDIO_CONTACT_PRESETS.map((p) => p.id));
const STUDIO_CONTACT_DRAG_PAYLOAD_PREFIX = 'ludy-sign-contact:';

export function encodeStudioDragPayload(fieldType: SignFieldType): string {
  return `${STUDIO_DRAG_PAYLOAD_PREFIX}${fieldType}`;
}

export function decodeStudioDragPayload(raw: string | null | undefined): SignFieldType | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(STUDIO_DRAG_PAYLOAD_PREFIX)) return null;
  const candidate = trimmed.slice(STUDIO_DRAG_PAYLOAD_PREFIX.length);
  return SIGN_FIELD_TYPE_SET.has(candidate) ? (candidate as SignFieldType) : null;
}

export function encodeStudioContactPresetDragPayload(presetId: StudioContactPresetId): string {
  return `${STUDIO_CONTACT_DRAG_PAYLOAD_PREFIX}${presetId}`;
}

export function decodeStudioContactPresetDragPayload(
  raw: string | null | undefined,
): StudioContactPresetId | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(STUDIO_CONTACT_DRAG_PAYLOAD_PREFIX)) return null;
  const candidate = trimmed.slice(STUDIO_CONTACT_DRAG_PAYLOAD_PREFIX.length);
  return STUDIO_CONTACT_PRESET_ID_SET.has(candidate) ? (candidate as StudioContactPresetId) : null;
}

export function computeDropNormalizedCoords(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): { xNorm: number; yNorm: number } | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return null;
  }
  const rawX = (clientX - rect.left) / rect.width;
  const rawY = (clientY - rect.top) / rect.height;
  return {
    xNorm: roundNorm(Math.min(1, Math.max(0, rawX))),
    yNorm: roundNorm(Math.min(1, Math.max(0, rawY))),
  };
}

export function isEditableEventTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    contentEditable?: unknown;
    getAttribute?: ((name: string) => string | null) | undefined;
    closest?: ((selector: string) => unknown) | undefined;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (el.contentEditable === 'true' || el.contentEditable === '') return true;
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable');
    if (ce === 'true' || ce === '') return true;
  }
  if (typeof el.closest === 'function') {
    try {
      if (el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
    } catch {
      // Ignore synthetic DOM nodes without full selector matching.
    }
  }
  return false;
}

export function matchStudioHistoryShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  target?: unknown;
}): 'undo' | 'redo' | null {
  if (event.altKey) return null;
  if (isEditableEventTarget(event.target)) return null;
  const hasModifier = event.ctrlKey || event.metaKey;
  if (!hasModifier) return null;
  const key = event.key.toLowerCase();
  if (key === 'z') {
    return event.shiftKey ? 'redo' : 'undo';
  }
  if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) {
    return 'redo';
  }
  return null;
}

export function countFieldsBySigner(fields: readonly Pick<DraftFieldPlacement, 'signerId'>[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const field of fields) {
    counts.set(field.signerId, (counts.get(field.signerId) ?? 0) + 1);
  }
  return counts;
}

export function countFieldsByPage(fields: readonly Pick<DraftFieldPlacement, 'pageNumber'>[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const field of fields) {
    counts.set(field.pageNumber, (counts.get(field.pageNumber) ?? 0) + 1);
  }
  return counts;
}

export function hasStudioQueryParam(search: string | null | undefined): boolean {
  if (!search) return false;
  try {
    const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
    return params.get('studio') === '1';
  } catch {
    return false;
  }
}

export function canEditDraftEnvelope(input: {
  isDraft: boolean;
  canChangeDraft: boolean;
  isApprovalLocked: boolean;
  role: string | null | undefined;
}): boolean {
  return input.isDraft && input.canChangeDraft && !input.isApprovalLocked && input.role !== 'viewer';
}

export function studioCoachmarkStorageKey(orgKey: string): string {
  const safe = orgKey.trim() || 'default';
  return `${STUDIO_COACHMARK_STORAGE_PREFIX}${safe}`;
}

export function readStudioCoachmarkDismissed(orgKey: string, storage?: Pick<Storage, 'getItem'> | null): boolean {
  const target = storage ?? (typeof window !== 'undefined' ? safeLocalStorage() : null);
  if (!target) return false;
  try {
    return target.getItem(studioCoachmarkStorageKey(orgKey)) === '1';
  } catch {
    return false;
  }
}

export function writeStudioCoachmarkDismissed(orgKey: string, storage?: Pick<Storage, 'setItem'> | null): boolean {
  const target = storage ?? (typeof window !== 'undefined' ? safeLocalStorage() : null);
  if (!target) return false;
  try {
    target.setItem(studioCoachmarkStorageKey(orgKey), '1');
    return true;
  } catch {
    return false;
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}
