// SPDX-License-Identifier: AGPL-3.0-only
// Race-free older-message pagination controller for mobile MessengerThreadScreen (issue #11124).

import {
  MESSENGER_MESSAGE_PAGE_LIMIT,
  createInitialMessengerOlderPagesState,
  mergeOlderMessengerPage,
  resolveMessengerThreadTimeline,
  resolveNextMessengerCursor,
  type MessengerMessageListResult,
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
}

export type LoadOlderMessengerOutcome = 'loaded' | 'skipped' | 'aborted' | 'error';

export interface MessengerPaginationControllerOptions {
  readonly initialScopeKey: string;
  readonly pageLimit?: number;
  readonly fetchPage?: FetchOlderMessengerPage;
  readonly onStateChange?: (state: MessengerOlderPagesState) => void;
}

export interface MessengerPaginationController {
  getState: () => MessengerOlderPagesState;
  setScope: (scopeKey: string) => void;
  reset: (scopeKey: string) => void;
  cancelInFlight: () => void;
  loadOlder: (params: LoadOlderMessengerParams) => Promise<LoadOlderMessengerOutcome>;
}

/**
 * Coordinates older-message (`beforeId` / `nextCursor`) pagination for a single thread view.
 * Prevents duplicate concurrent fetches, aborts and discards stale responses across channel/org
 * switches, and preserves already-loaded messages and cursors across errors for clean retries.
 */
export function createMessengerPaginationController(
  options: MessengerPaginationControllerOptions,
): MessengerPaginationController {
  const pageLimit = options.pageLimit ?? MESSENGER_MESSAGE_PAGE_LIMIT;
  let state = createInitialMessengerOlderPagesState(options.initialScopeKey);
  let requestSeq = 0;
  let inFlight = false;
  let activeAbortController: AbortController | null = null;

  function emit(next: MessengerOlderPagesState): void {
    state = next;
    options.onStateChange?.(state);
  }

  function abortActiveRequest(): void {
    requestSeq += 1;
    inFlight = false;
    if (activeAbortController) {
      const toAbort = activeAbortController;
      activeAbortController = null;
      toAbort.abort();
    }
  }

  function reset(scopeKey: string): void {
    abortActiveRequest();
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

  async function loadOlder(params: LoadOlderMessengerParams): Promise<LoadOlderMessengerOutcome> {
    if (params.isReadOnly) return 'skipped';

    if (state.scopeKey !== params.scopeKey) {
      reset(params.scopeKey);
    }

    if (inFlight) return 'skipped';

    const fetchPage = params.fetchPage ?? options.fetchPage;
    if (!fetchPage) return 'skipped';

    const timeline = resolveMessengerThreadTimeline(params.latestPage, state, params.scopeKey);
    const beforeId = timeline.nextCursor;
    if (!timeline.hasMoreOlder || !beforeId) {
      return 'skipped';
    }

    // Snapshot the current items before awaiting so a background latest-page poll
    // arriving while this request is in flight never drops messages at the page boundary.
    const seedItems = state.initialized ? state.items : (params.latestPage?.items ?? []);
    const callScopeKey = params.scopeKey;
    const callSeq = ++requestSeq;
    const abortController = new AbortController();
    activeAbortController = abortController;
    inFlight = true;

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
      const mergedItems = mergeOlderMessengerPage(seedItems, channelItems);

      inFlight = false;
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
    } catch {
      if (requestSeq !== callSeq || abortController.signal.aborted || state.scopeKey !== callScopeKey) {
        return 'aborted';
      }

      inFlight = false;
      activeAbortController = null;
      emit({
        ...state,
        loading: false,
        error: true,
      });
      return 'error';
    }
  }

  return {
    getState: () => state,
    setScope,
    reset,
    cancelInFlight,
    loadOlder,
  };
}
