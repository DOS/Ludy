// SPDX-License-Identifier: AGPL-3.0-only
// Pure reducer for Ludy Mail composer attachment-failure parking, promotion, merging,
// and restoration across mailbox switches, direct draft switches, reloads, and discards
// (Refs #13883, #13891).
import {
  addSessionAttachmentFailure,
  attachmentStashKey,
  clearSessionAttachmentFailure,
  rebindSessionAttachmentFailures,
  type AttachmentFileIdentity,
  type SessionAttachmentFailure,
  type SessionAttachmentFailureState,
} from '../components/mail/mail-composer-format.ts';

const MAX_DISCARDED_SESSIONS = 64;
const MAX_DISCARDED_CHAINS = 64;
const MAX_LINEAGE_SESSIONS = 128;
const MAX_PARKED_ENTRIES = 64;

export interface AttachmentErrorStashEntry extends SessionAttachmentFailureState {
  /** Logical draft chain token shared across A->B->A->B mailbox switch cycles when known. */
  readonly chainToken?: number | null | undefined;
}

export interface AttachmentErrorStashState {
  /** Unresolved attachment failures for the currently active composer session. */
  readonly active: SessionAttachmentFailureState | null;
  /** Parked failures keyed by `draft:<id>` or `mailbox:<id>`. */
  readonly parked: ReadonlyMap<string, AttachmentErrorStashEntry>;
  /** Session ids explicitly discarded by the user (FIFO-capped at 64). */
  readonly discardedSessions: ReadonlySet<number>;
  /** Chain tokens explicitly discarded by the user (FIFO-capped at 64). */
  readonly discardedChains: ReadonlySet<number>;
  /**
   * Maps a composer session id to its logical draft chain token so A->B->A cycles and
   * closing an unsaved draft during its first save stay linked without bleeding across drafts.
   */
  readonly sessionChains: ReadonlyMap<number, number>;
}

export type AttachmentErrorStashAction =
  | {
      type: 'record';
      sessionId: number;
      activeSessionId: number;
      file: AttachmentFileIdentity;
      reason: string;
    }
  | {
      type: 'clearFile';
      sessionId: number;
      activeSessionId: number;
      activeDraftId: string | null | undefined;
      activeChainToken?: number | null | undefined;
      activeHasLiveDraft: boolean;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      chainToken?: number | null | undefined;
      file: AttachmentFileIdentity;
    }
  | { type: 'clearActive' }
  | {
      type: 'discard';
      sessionId: number;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      chainToken?: number | null | undefined;
    }
  | {
      type: 'park';
      outgoingSessionId: number;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      chainToken?: number | null | undefined;
      /**
       * When true, an empty active state deletes any existing stash at the target key so a
       * previously dismissed error cannot resurrect on return.
       */
      clearIfEmpty: boolean;
      /**
       * When true, allows parking an unsaved draft (`draftId == null`) under `mailbox:<mailboxId>`.
       */
      allowMailboxFallback: boolean;
    }
  | {
      type: 'stashUnattached';
      files: readonly AttachmentFileIdentity[];
      startSessionId: number;
      activeSessionId: number;
      activeDraftId: string | null | undefined;
      activeChainToken?: number | null | undefined;
      activeHasLiveDraft: boolean;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      /**
       * When false, skip creating a `mailbox:<id>` fallback if the draft is unsaved and has
       * neither a parked draft nor an in-flight first save.
       */
      allowMailboxStash?: boolean | undefined;
      reason: string;
    }
  | {
      type: 'promote';
      mailboxId: string | null | undefined;
      draftId: string;
      originSessionId?: number | undefined;
      chainToken?: number | null | undefined;
      /**
       * When true, only promotes if the `mailbox:` entry matches the origin session/chain lineage
       * so an unrelated unsaved draft's failures are never stolen.
       */
      requireMatchingSession?: boolean | undefined;
      activeSessionId?: number | undefined;
      activeDraftId?: string | null | undefined;
      activeChainToken?: number | null | undefined;
      activeHasLiveDraft?: boolean | undefined;
    }
  | {
      type: 'restore';
      nextSessionId: number;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      chainToken?: number | null | undefined;
      /**
       * When true, allows claiming `mailbox:<mailboxId>` alongside or in place of `draft:<id>`.
       * Must stay false when directly opening a saved draft via `openMessageInComposer`.
       */
      allowMailboxFallback: boolean;
    }
  | {
      type: 'rebind';
      fromSessionId: number;
      nextSessionId: number;
      draftId: string | null | undefined;
      mailboxId: string | null | undefined;
      chainToken?: number | null | undefined;
    }
  | {
      type: 'dropOrphanedMailbox';
      mailboxId: string | null | undefined;
      originSessionId: number;
      chainToken?: number | null | undefined;
    };

export function createAttachmentErrorStashState(): AttachmentErrorStashState {
  return {
    active: null,
    parked: new Map(),
    discardedSessions: new Set(),
    discardedChains: new Set(),
    sessionChains: new Map(),
  };
}

function addCappedSet<T>(source: ReadonlySet<T>, value: T, maxSize: number): ReadonlySet<T> {
  if (source.has(value)) return source;
  const next = new Set(source);
  next.add(value);
  while (next.size > maxSize) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function setSessionChain(
  source: ReadonlyMap<number, number>,
  sessionId: number,
  chainToken: number | null | undefined,
): ReadonlyMap<number, number> {
  if (chainToken === null || chainToken === undefined) return source;
  if (source.get(sessionId) === chainToken) return source;
  const next = new Map(source);
  next.set(sessionId, chainToken);
  while (next.size > MAX_LINEAGE_SESSIONS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function resolveChainToken(
  state: AttachmentErrorStashState,
  sessionId: number,
  explicitChainToken: number | null | undefined,
): number | null {
  if (explicitChainToken !== null && explicitChainToken !== undefined) return explicitChainToken;
  return state.sessionChains.get(sessionId) ?? null;
}

function isLineageDiscarded(
  state: AttachmentErrorStashState,
  sessionId: number,
  explicitChainToken: number | null | undefined,
): boolean {
  if (state.discardedSessions.has(sessionId)) return true;
  const chainToken = resolveChainToken(state, sessionId, explicitChainToken);
  return chainToken !== null && state.discardedChains.has(chainToken);
}

function entryMatchesLineage(
  state: AttachmentErrorStashState,
  entry: AttachmentErrorStashEntry,
  originSessionId: number | undefined,
  explicitChainToken: number | null | undefined,
): boolean {
  if (originSessionId !== undefined && entry.sessionId === originSessionId) return true;
  const entryChain = resolveChainToken(state, entry.sessionId, entry.chainToken);
  const targetChain =
    originSessionId !== undefined
      ? resolveChainToken(state, originSessionId, explicitChainToken)
      : (explicitChainToken ?? null);
  return entryChain !== null && targetChain !== null && entryChain === targetChain;
}

function mergeFailureStates(
  first: SessionAttachmentFailureState | null | undefined,
  second: SessionAttachmentFailureState | null | undefined,
  targetSessionId: number,
): SessionAttachmentFailureState | null {
  const firstList = first?.failures ?? [];
  const secondList = second?.failures ?? [];
  if (firstList.length === 0 && secondList.length === 0) return null;
  const byKey = new Map<string, SessionAttachmentFailure>();
  for (const item of firstList) {
    byKey.set(item.fileKey, item);
  }
  for (const item of secondList) {
    if (byKey.has(item.fileKey)) {
      byKey.delete(item.fileKey);
    }
    byKey.set(item.fileKey, item);
  }
  const failures = [...byKey.values()];
  return failures.length === 0 ? null : { sessionId: targetSessionId, failures };
}

function mergeStashEntries(
  existing: AttachmentErrorStashEntry | undefined,
  incoming: AttachmentErrorStashEntry,
  chainToken: number | null | undefined,
): AttachmentErrorStashEntry {
  const resolvedChain = chainToken ?? incoming.chainToken ?? existing?.chainToken ?? null;
  const targetSessionId =
    existing && existing.sessionId > incoming.sessionId ? existing.sessionId : incoming.sessionId;
  const merged =
    existing && existing.sessionId > incoming.sessionId
      ? mergeFailureStates(incoming, existing, targetSessionId)
      : mergeFailureStates(existing, incoming, targetSessionId);
  return {
    sessionId: targetSessionId,
    failures: merged?.failures ?? [],
    ...(resolvedChain !== null ? { chainToken: resolvedChain } : {}),
  };
}

function toStashEntry(
  failureState: SessionAttachmentFailureState,
  chainToken: number | null | undefined,
): AttachmentErrorStashEntry {
  return chainToken !== null && chainToken !== undefined
    ? { ...failureState, chainToken }
    : failureState;
}

function setParkedEntry(
  map: Map<string, AttachmentErrorStashEntry>,
  key: string,
  entry: AttachmentErrorStashEntry,
): void {
  if (map.has(key)) map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_PARKED_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function canClaimMailboxEntry(
  state: AttachmentErrorStashState,
  mbEntry: AttachmentErrorStashEntry,
  hasDraftId: boolean,
  targetChainToken: number | null,
): boolean {
  const mbChain = resolveChainToken(state, mbEntry.sessionId, mbEntry.chainToken);
  if (hasDraftId) {
    // Only pull a mailbox fallback into an already-saved draft when both share the same chain token.
    return targetChainToken !== null && mbChain !== null && targetChainToken === mbChain;
  }
  // For an unsaved draft with a chain token, require the mailbox entry to carry that exact chain
  // so a chainless orphan from a closed draft can never bleed into it.
  if (targetChainToken !== null) {
    return mbChain !== null && mbChain === targetChainToken;
  }
  // If the incoming unsaved draft has no chain token, refuse claiming a chained entry.
  return mbChain === null;
}

/**
 * Pure state-transition reducer for composer attachment failures across session switches,
 * mailbox switches, first-save promotion, reload, upload recovery, and explicit discard.
 */
export function reduceAttachmentErrorStash(
  state: AttachmentErrorStashState,
  action: AttachmentErrorStashAction,
): AttachmentErrorStashState {
  switch (action.type) {
    case 'record': {
      if (action.sessionId !== action.activeSessionId) return state;
      const nextActive = addSessionAttachmentFailure(
        state.active,
        action.sessionId,
        action.file,
        action.reason,
      );
      return { ...state, active: nextActive };
    }

    case 'clearFile': {
      if (action.sessionId === action.activeSessionId) {
        if (state.active?.sessionId !== action.sessionId) return state;
        const nextActive = clearSessionAttachmentFailure(state.active, action.sessionId, action.file);
        return { ...state, active: nextActive };
      }

      let nextParked: Map<string, AttachmentErrorStashEntry> | null = null;
      const ensureParked = () => {
        if (!nextParked) nextParked = new Map(state.parked);
        return nextParked;
      };
      const draftKey = attachmentStashKey(action.draftId, null);
      if (draftKey) {
        const entry = state.parked.get(draftKey);
        if (entry) {
          const cleared = clearSessionAttachmentFailure(entry, entry.sessionId, action.file);
          const map = ensureParked();
          if (cleared) {
            setParkedEntry(map, draftKey, toStashEntry(cleared, entry.chainToken));
          } else {
            map.delete(draftKey);
          }
        }
      }
      const originChain = resolveChainToken(state, action.sessionId, action.chainToken);
      const mbKey = attachmentStashKey(null, action.mailboxId);
      if (mbKey) {
        const entry = state.parked.get(mbKey);
        if (entry && entryMatchesLineage(state, entry, action.sessionId, originChain)) {
          const cleared = clearSessionAttachmentFailure(entry, entry.sessionId, action.file);
          const map = ensureParked();
          if (cleared) {
            setParkedEntry(map, mbKey, toStashEntry(cleared, entry.chainToken));
          } else {
            map.delete(mbKey);
          }
        }
      }

      const activeChain = resolveChainToken(state, action.activeSessionId, action.activeChainToken);
      const matchesActiveByDraftId = Boolean(action.draftId) && action.activeDraftId === action.draftId;
      const matchesActiveByChain =
        !action.activeDraftId &&
        originChain !== null &&
        activeChain !== null &&
        originChain === activeChain;
      let nextActive = state.active;
      if (
        state.active &&
        state.active.sessionId === action.activeSessionId &&
        action.activeHasLiveDraft &&
        (matchesActiveByDraftId || matchesActiveByChain)
      ) {
        nextActive = clearSessionAttachmentFailure(state.active, action.activeSessionId, action.file);
      }

      if (!nextParked && nextActive === state.active) return state;
      return {
        ...state,
        active: nextActive,
        parked: nextParked ?? state.parked,
      };
    }

    case 'clearActive': {
      if (state.active === null) return state;
      return { ...state, active: null };
    }

    case 'discard': {
      const resolvedChain = resolveChainToken(state, action.sessionId, action.chainToken);
      const nextDiscardedSessions = addCappedSet(
        state.discardedSessions,
        action.sessionId,
        MAX_DISCARDED_SESSIONS,
      );
      const nextDiscardedChains =
        resolvedChain !== null
          ? addCappedSet(state.discardedChains, resolvedChain, MAX_DISCARDED_CHAINS)
          : state.discardedChains;
      const nextSessionChains = setSessionChain(
        state.sessionChains,
        action.sessionId,
        resolvedChain,
      );
      let nextParked: Map<string, AttachmentErrorStashEntry> | null = null;
      const ensureParked = () => {
        if (!nextParked) nextParked = new Map(state.parked);
        return nextParked;
      };
      const draftKey = attachmentStashKey(action.draftId, null);
      if (draftKey && state.parked.has(draftKey)) {
        ensureParked().delete(draftKey);
      }
      const mbKey = attachmentStashKey(null, action.mailboxId);
      if (mbKey) {
        const mbEntry = state.parked.get(mbKey);
        if (
          mbEntry &&
          entryMatchesLineage(
            { ...state, sessionChains: nextSessionChains },
            mbEntry,
            action.sessionId,
            resolvedChain,
          )
        ) {
          ensureParked().delete(mbKey);
        }
      }
      return {
        active: null,
        parked: nextParked ?? state.parked,
        discardedSessions: nextDiscardedSessions,
        discardedChains: nextDiscardedChains,
        sessionChains: nextSessionChains,
      };
    }

    case 'park': {
      const resolvedChain = resolveChainToken(state, action.outgoingSessionId, action.chainToken);
      const nextSessionChains = setSessionChain(
        state.sessionChains,
        action.outgoingSessionId,
        resolvedChain,
      );
      const draftKey = attachmentStashKey(action.draftId, null);
      const mbKey = attachmentStashKey(null, action.mailboxId);
      const targetKey = draftKey ?? (action.allowMailboxFallback ? mbKey : null);
      const hasOutgoingFailures = Boolean(
        state.active &&
          state.active.sessionId === action.outgoingSessionId &&
          state.active.failures.length > 0,
      );

      let nextParked: Map<string, AttachmentErrorStashEntry> | null = null;
      const ensureParked = () => {
        if (!nextParked) nextParked = new Map(state.parked);
        return nextParked;
      };
      const updatedState: AttachmentErrorStashState = {
        ...state,
        sessionChains: nextSessionChains,
      };

      if (hasOutgoingFailures && targetKey && state.active) {
        const map = ensureParked();
        let incoming = toStashEntry(state.active, resolvedChain);
        // When draftId is now known, fold in any mailbox-scoped entry from the same lineage.
        if (draftKey && mbKey) {
          const mbEntry = state.parked.get(mbKey);
          if (mbEntry && entryMatchesLineage(updatedState, mbEntry, action.outgoingSessionId, resolvedChain)) {
            incoming = mergeStashEntries(mbEntry, incoming, resolvedChain);
            map.delete(mbKey);
          }
        }
        const existing = map.get(targetKey);
        if (
          targetKey === mbKey &&
          existing &&
          !entryMatchesLineage(updatedState, existing, action.outgoingSessionId, resolvedChain)
        ) {
          setParkedEntry(map, targetKey, incoming);
        } else {
          setParkedEntry(map, targetKey, mergeStashEntries(existing, incoming, resolvedChain));
        }
      } else if (!hasOutgoingFailures && action.clearIfEmpty && targetKey) {
        const existing = state.parked.get(targetKey);
        if (
          existing &&
          (targetKey === draftKey ||
            entryMatchesLineage(updatedState, existing, action.outgoingSessionId, resolvedChain))
        ) {
          ensureParked().delete(targetKey);
        }
      }

      if (!nextParked && state.active === null && nextSessionChains === state.sessionChains) {
        return state;
      }
      return {
        ...state,
        active: null,
        parked: nextParked ?? state.parked,
        sessionChains: nextSessionChains,
      };
    }

    case 'stashUnattached': {
      if (action.files.length === 0) return state;
      const startChain = resolveChainToken(state, action.startSessionId, null);
      if (isLineageDiscarded(state, action.startSessionId, startChain)) return state;
      const activeChain = resolveChainToken(state, action.activeSessionId, action.activeChainToken);
      const hasConflictingDraftIds = Boolean(
        action.draftId && action.activeDraftId && action.draftId !== action.activeDraftId,
      );
      const matchesSameChain =
        !hasConflictingDraftIds &&
        startChain !== null &&
        activeChain !== null &&
        startChain === activeChain;
      const matchesLiveDraft =
        action.activeHasLiveDraft &&
        !hasConflictingDraftIds &&
        ((Boolean(action.draftId) && action.activeDraftId === action.draftId) ||
          action.activeSessionId === action.startSessionId ||
          matchesSameChain);

      if (matchesLiveDraft) {
        let nextActive = state.active;
        for (const file of action.files) {
          nextActive = addSessionAttachmentFailure(
            nextActive,
            action.activeSessionId,
            file,
            action.reason,
          );
        }
        return { ...state, active: nextActive };
      }

      if (!action.draftId && action.allowMailboxStash === false) {
        return state;
      }

      const key = attachmentStashKey(action.draftId, action.mailboxId);
      if (!key) return state;
      const existing = state.parked.get(key);
      const isMbKey = action.draftId == null;
      const reuseExisting =
        existing &&
        (!isMbKey || entryMatchesLineage(state, existing, action.startSessionId, startChain));
      let updated: SessionAttachmentFailureState | null = reuseExisting ? existing : null;
      const targetSessionId = updated?.sessionId ?? action.startSessionId;
      for (const file of action.files) {
        updated = addSessionAttachmentFailure(updated, targetSessionId, file, action.reason);
      }
      if (!updated) return state;
      const nextParked = new Map(state.parked);
      setParkedEntry(
        nextParked,
        key,
        toStashEntry(updated, startChain ?? (reuseExisting ? existing.chainToken : null)),
      );
      return { ...state, parked: nextParked };
    }

    case 'promote': {
      const mbKey = attachmentStashKey(null, action.mailboxId);
      const draftKey = attachmentStashKey(action.draftId, null);
      if (!draftKey) return state;

      const originChain =
        action.originSessionId !== undefined
          ? resolveChainToken(state, action.originSessionId, action.chainToken)
          : (action.chainToken ?? null);

      const activeChain =
        action.activeSessionId !== undefined
          ? resolveChainToken(state, action.activeSessionId, action.activeChainToken)
          : (action.activeChainToken ?? null);
      const matchesActiveDraft = Boolean(
        action.activeHasLiveDraft &&
          action.activeSessionId !== undefined &&
          (action.activeDraftId === action.draftId ||
            (!action.activeDraftId &&
              ((action.originSessionId !== undefined &&
                action.activeSessionId === action.originSessionId) ||
                (originChain !== null && activeChain !== null && originChain === activeChain)))),
      );

      const mbEntry = mbKey ? state.parked.get(mbKey) : undefined;
      const matchesOrigin = mbEntry
        ? entryMatchesLineage(state, mbEntry, action.originSessionId, originChain)
        : false;
      const isDiscarded =
        action.originSessionId !== undefined &&
        isLineageDiscarded(state, action.originSessionId, originChain);

      if (mbEntry && isDiscarded) {
        if (!matchesOrigin || !mbKey) return state;
        const nextParked = new Map(state.parked);
        nextParked.delete(mbKey);
        return { ...state, parked: nextParked };
      }

      if (isDiscarded) return state;

      // Treat a missing or non-matching mailbox: entry as absent so an unrelated mailbox entry
      // never blocks folding an already-populated draft:<id> into the live composer.
      const usableMbEntry =
        mbEntry && (!action.requireMatchingSession || matchesOrigin) ? mbEntry : undefined;

      if (!usableMbEntry) {
        const existingDraftEntry = state.parked.get(draftKey);
        if (!existingDraftEntry || !matchesActiveDraft || action.activeSessionId === undefined) {
          return state;
        }
        const nextParked = new Map(state.parked);
        nextParked.delete(draftKey);
        const liveBase =
          state.active && state.active.sessionId === action.activeSessionId ? state.active : null;
        // Order older parked draft entries first so newer live active reasons win on fileKey collisions.
        const mergedLive = mergeFailureStates(existingDraftEntry, liveBase, action.activeSessionId);
        return {
          ...state,
          active: mergedLive,
          parked: nextParked,
        };
      }

      const nextParked = new Map(state.parked);
      if (mbKey) nextParked.delete(mbKey);
      const existingDraftEntry = nextParked.get(draftKey);
      const merged = mergeStashEntries(
        existingDraftEntry,
        usableMbEntry,
        originChain ?? usableMbEntry.chainToken,
      );

      if (matchesActiveDraft && action.activeSessionId !== undefined) {
        nextParked.delete(draftKey);
        const liveBase =
          state.active && state.active.sessionId === action.activeSessionId ? state.active : null;
        // Order older promoted entries first so newer live active reasons win on fileKey collisions.
        const mergedLive = mergeFailureStates(merged, liveBase, action.activeSessionId);
        return {
          ...state,
          active: mergedLive,
          parked: nextParked,
        };
      }

      setParkedEntry(nextParked, draftKey, merged);
      return { ...state, parked: nextParked };
    }

    case 'restore': {
      const nextSessionChains = setSessionChain(
        state.sessionChains,
        action.nextSessionId,
        action.chainToken,
      );
      const draftKey = attachmentStashKey(action.draftId, null);
      const mbKey = attachmentStashKey(null, action.mailboxId);
      const targetChain = resolveChainToken(
        { ...state, sessionChains: nextSessionChains },
        action.nextSessionId,
        action.chainToken,
      );
      const draftEntry = draftKey ? state.parked.get(draftKey) : undefined;
      const mbCandidate =
        mbKey && (!draftKey || action.allowMailboxFallback) ? state.parked.get(mbKey) : undefined;
      const claimedMbEntry =
        mbCandidate &&
        canClaimMailboxEntry(
          { ...state, sessionChains: nextSessionChains },
          mbCandidate,
          Boolean(draftKey),
          targetChain,
        )
          ? mbCandidate
          : undefined;

      let nextParked: Map<string, AttachmentErrorStashEntry> | null = null;
      const ensureParked = () => {
        if (!nextParked) nextParked = new Map(state.parked);
        return nextParked;
      };
      if (draftKey && draftEntry) ensureParked().delete(draftKey);
      if (mbKey && claimedMbEntry) ensureParked().delete(mbKey);

      const merged =
        draftEntry && claimedMbEntry
          ? mergeStashEntries(draftEntry, claimedMbEntry, targetChain)
          : (draftEntry ?? claimedMbEntry ?? null);
      const rebound = rebindSessionAttachmentFailures(merged, action.nextSessionId);
      return {
        ...state,
        active: rebound,
        parked: nextParked ?? state.parked,
        sessionChains: nextSessionChains,
      };
    }

    case 'rebind': {
      const resolvedChain = resolveChainToken(state, action.fromSessionId, action.chainToken);
      const nextSessionChains = setSessionChain(
        state.sessionChains,
        action.nextSessionId,
        resolvedChain,
      );
      const prevActive = state.active?.sessionId === action.fromSessionId ? state.active : null;
      const draftKey = attachmentStashKey(action.draftId, null);
      const mbKey = attachmentStashKey(null, action.mailboxId);
      let nextParked: Map<string, AttachmentErrorStashEntry> | null = null;
      const ensureParked = () => {
        if (!nextParked) nextParked = new Map(state.parked);
        return nextParked;
      };

      // Accumulate parked entries first, then merge live active last so newer active reasons win.
      let parkedCombined: SessionAttachmentFailureState | null = null;
      if (draftKey) {
        const draftEntry = state.parked.get(draftKey);
        if (draftEntry) {
          parkedCombined = mergeFailureStates(parkedCombined, draftEntry, action.nextSessionId);
          ensureParked().delete(draftKey);
        }
      }
      if (mbKey) {
        const mbEntry = state.parked.get(mbKey);
        if (
          mbEntry &&
          entryMatchesLineage(
            { ...state, sessionChains: nextSessionChains },
            mbEntry,
            action.fromSessionId,
            resolvedChain,
          )
        ) {
          parkedCombined = mergeFailureStates(parkedCombined, mbEntry, action.nextSessionId);
          ensureParked().delete(mbKey);
        }
      }
      const combined = mergeFailureStates(parkedCombined, prevActive, action.nextSessionId);
      return {
        ...state,
        active: rebindSessionAttachmentFailures(combined, action.nextSessionId),
        parked: nextParked ?? state.parked,
        sessionChains: nextSessionChains,
      };
    }

    case 'dropOrphanedMailbox': {
      const mbKey = attachmentStashKey(null, action.mailboxId);
      if (!mbKey) return state;
      const mbEntry = state.parked.get(mbKey);
      if (!mbEntry) return state;
      if (!entryMatchesLineage(state, mbEntry, action.originSessionId, action.chainToken)) {
        return state;
      }
      const nextParked = new Map(state.parked);
      nextParked.delete(mbKey);
      return { ...state, parked: nextParked };
    }
  }
}
