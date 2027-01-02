// SPDX-License-Identifier: AGPL-3.0-only
// Race-free older-message pagination controller for mobile MessengerThreadScreen (issue #11124).

import {
  MESSENGER_MESSAGE_PAGE_LIMIT,
  createInitialMessengerOlderPagesState,
  hasMessengerHistoryGap,
  mergeMessengerMessages,
  mergeOlderMessengerPage,
  resolveMessengerThreadTimeline,
  resolveNextMessengerCursor,
  type MessengerMessageListResult,
  type MessengerMessageView,
  type MessengerOlderPagesState,
} from './model.ts';

export type FetchOlderMessengerPage = (
  input: { channelId: string; beforeId: string; limit: number },
  options: { signal: AbortSignal },
) => Promise<MessengerMessageListResult>;

export interface LoadOlderMessengerParams {
  readonly scopeKey: string;
  readonly channelId: string;
  readonly latestPage: MessengerMessageListResult | undefined;
  readonly isReadOnly?: boolean;
  readonly fetchPage?: FetchOlderMessengerPage;
  readonly onError?: (error: unknown) => void;
}

export interface SyncLatestMessengerPageParams {
  readonly scopeKey: string;
  readonly channelId: string;
  readonly latestPage: MessengerMessageListResult | undefined;
  readonly excludeOverlapIds?: ReadonlySet<string>;
}

export type LoadOlderMessengerOutcome = 'loaded' | 'skipped' | 'aborted' | 'error' | 'refused';

export interface MessengerPaginationControllerOptions {
  readonly initialScopeKey: string;
  readonly pageLimit?: number;
  readonly fetchPage?: FetchOlderMessengerPage;
  readonly isAccessRefusal?: (error: unknown) => boolean;
  readonly onError?: (error: unknown) => void;
  readonly onStateChange?: (state: MessengerOlderPagesState) => void;
}

export interface MessengerPaginationController {
  getState: () => MessengerOlderPagesState;
  setScope: (scopeKey: string) => void;
  reset: (scopeKey: string) => void;
  cancelInFlight: () => void;
  syncLatestPage: (params: SyncLatestMessengerPageParams) => 'noop' | 'folded' | 'reset';
  loadOlder: (params: LoadOlderMessengerParams) => Promise<LoadOlderMessengerOutcome>;
}

/**
 * Coordinates older-message (`beforeId` / `nextCursor`) pagination for a single thread view.
 * Prevents duplicate concurrent fetches, aborts and discards stale responses across channel/org
 * switches, folds overlapping latest-page polls (and resets on >50-message jumps so no middle
 * gap ever forms), fails closed on access refusal, and preserves loaded history across retries.
 */
export function createMessengerPaginationController(
  options: MessengerPaginationControllerOptions,
): MessengerPaginationController {
  const pageLimit = options.pageLimit ?? MESSENGER_MESSAGE_PAGE_LIMIT;
  let state = createInitialMessengerOlderPagesState(options.initialScopeKey);
  let requestSeq = 0;
  let inFlight = false;
  let inFlightSeedItems: readonly MessengerMessageView[] | null = null;
  let activeAbortController: AbortController | null = null;
  let lastSyncedLatestPage: MessengerMessageListResult | undefined;

  function emit(next: MessengerOlderPagesState): void {
    state = next;
    options.onStateChange?.(state);
  }

  function abortActiveRequest(): void {
    requestSeq += 1;
    inFlight = false;
    inFlightSeedItems = null;
    if (activeAbortController) {
      const toAbort = activeAbortController;
      activeAbortController = null;
      toAbort.abort();
    }
  }

  function reset(scopeKey: string): void {
    abortActiveRequest();
    lastSyncedLatestPage = undefined;
    emit(createInitialMessengerOlderPagesState(scopeKey));
  }

  function setScope(scopeKey: string): void {
    if (state.scopeKey === scopeKey) return;
    reset(scopeKey);
  }

  function cancelInFlight(): void {
    const wasLoading = inFlight || state.loading;
    abortActiveRequest();
    if (wasLoading) {
      emit({
        ...state,
        loading: false,
      });
    }
  }

  function syncLatestPage(params: SyncLatestMessengerPageParams): 'noop' | 'folded' | 'reset' {
    if (state.scopeKey !== params.scopeKey) {
      return 'noop';
    }
    if (!params.latestPage || params.latestPage === lastSyncedLatestPage) {
      return 'noop';
    }

    const channelLatestItems = params.latestPage.items.filter(
      (item) => item.channelId === params.channelId,
    );
    const scopedLatestPage = {
      items: channelLatestItems,
      hasMore: params.latestPage.hasMore,
      nextCursor: params.latestPage.nextCursor,
    };

    if (!state.initialized) {
      if (inFlight && inFlightSeedItems) {
        if (hasMessengerHistoryGap(inFlightSeedItems, scopedLatestPage, params.excludeOverlapIds)) {
          reset(params.scopeKey);
          lastSyncedLatestPage = params.latestPage;
          return 'reset';
        }
        if (channelLatestItems.length > 0) {
          inFlightSeedItems = mergeMessengerMessages(inFlightSeedItems, channelLatestItems);
          lastSyncedLatestPage = params.latestPage;
          return 'folded';
        }
      }
      lastSyncedLatestPage = params.latestPage;
      return 'noop';
    }

    if (hasMessengerHistoryGap(state.items, scopedLatestPage, params.excludeOverlapIds)) {
      reset(params.scopeKey);
      lastSyncedLatestPage = params.latestPage;
      return 'reset';
    }

    lastSyncedLatestPage = params.latestPage;
    if (channelLatestItems.length === 0) {
      return 'noop';
    }

    emit({
      ...state,
      items: mergeMessengerMessages(state.items, channelLatestItems),
    });
    return 'folded';
  }

  async function loadOlder(params: LoadOlderMessengerParams): Promise<LoadOlderMessengerOutcome> {
    if (params.isReadOnly) return 'skipped';

    if (state.scopeKey !== params.scopeKey) {
      reset(params.scopeKey);
    }

    if (inFlight) return 'skipped';

    const fetchPage = params.fetchPage ?? options.fetchPage;
    if (!fetchPage) return 'skipped';

    const timeline = resolveMessengerThreadTimeline(
      params.latestPage,
      state,
      params.scopeKey,
      params.channelId,
    );
    const beforeId = timeline.nextCursor;
    if (!timeline.hasMoreOlder || !beforeId) {
      return 'skipped';
    }

    // Snapshot the current items before awaiting so a background latest-page poll
    // arriving while this request is in flight never drops messages at the page boundary.
    const latestChannelItems = (params.latestPage?.items ?? []).filter(
      (item) => item.channelId === params.channelId,
    );
    const seedItems = state.initialized ? state.items : latestChannelItems;
    const callScopeKey = params.scopeKey;
    const callSeq = ++requestSeq;
    const abortController = new AbortController();
    activeAbortController = abortController;
    inFlight = true;
    inFlightSeedItems = seedItems;

    emit({
      ...state,
      scopeKey: callScopeKey,
      loading: true,
      error: false,
    });

    try {
      const page = await fetchPage(
        {
          channelId: params.channelId,
          beforeId,
          limit: pageLimit,
        },
        { signal: abortController.signal },
      );

      if (requestSeq !== callSeq || abortController.signal.aborted || state.scopeKey !== callScopeKey) {
        return 'aborted';
      }

      const channelItems = page.items.filter((item) => item.channelId === params.channelId);
      const nextCursor = resolveNextMessengerCursor(
        {
          items: channelItems,
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
        },
        beforeId,
      );
      const baseItems = state.initialized ? state.items : (inFlightSeedItems ?? seedItems);
      const mergedItems = mergeOlderMessengerPage(baseItems, channelItems);

      inFlight = false;
      inFlightSeedItems = null;
      activeAbortController = null;
      emit({
        scopeKey: callScopeKey,
        items: mergedItems,
        nextCursor,
        hasMore: nextCursor !== null,
        initialized: true,
        loading: false,
        error: false,
      });
      return 'loaded';
    } catch (error) {
      if (requestSeq !== callSeq || abortController.signal.aborted || state.scopeKey !== callScopeKey) {
        return 'aborted';
      }

      inFlight = false;
      inFlightSeedItems = null;
      activeAbortController = null;

      if (options.isAccessRefusal?.(error)) {
        lastSyncedLatestPage = undefined;
        emit(createInitialMessengerOlderPagesState(callScopeKey));
        options.onError?.(error);
        params.onError?.(error);
        return 'refused';
      }

      emit({
        ...state,
        loading: false,
        error: true,
      });
      options.onError?.(error);
      params.onError?.(error);
      return 'error';
    }
  }

  return {
    getState: () => state,
    setScope,
    reset,
    cancelInFlight,
    syncLatestPage,
    loadOlder,
  };
}
