// SPDX-License-Identifier: AGPL-3.0-only
// Fresh local biometric gate and QueryClient cache-purge controller for Mobile HRM Payslips (issue #9481).
// Memory-only controller; never persists salary figures to device storage or disk,
// never shares stale unlocks across background/tab-leave/org-switch/lock,
// and purges ['hr', 'payslips'] and ['hr', 'hub'] queries on every lock or hide transition.

import type { QueryClient } from '@tanstack/react-query';

export const HR_PAYSLIPS_QUERY_PREFIX = ['hr', 'payslips'] as const;
export const HR_HUB_QUERY_PREFIX = ['hr', 'hub'] as const;

type PayslipGateStatus = 'locked' | 'unlocking' | 'unlocked';

type PayslipGateLockReason =
  | 'initial'
  | 'user-hide'
  | 'app-background'
  | 'tab-leave'
  | 'org-switch'
  | 'session-inactive'
  | 'biometric-cancelled'
  | 'biometric-error'
  | 'no-device-lock';

type PayslipGateUnlockResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'biometric-cancelled'
        | 'biometric-error'
        | 'no-device-lock'
        | 'preempted'
        | 'scope-inactive';
    };

interface PayslipGateSnapshot {
  status: PayslipGateStatus;
  scopeKey: string | null;
  lockReason: PayslipGateLockReason;
  lastError: 'biometric-cancelled' | 'biometric-error' | 'no-device-lock' | null;
}

interface PayslipGateContext {
  scopeKey: string;
  isActiveTab: boolean;
  isAppActive: boolean;
  isBackgrounded?: boolean;
  isSessionActive: boolean;
}

type PayslipQueryClientPort = Pick<QueryClient, 'removeQueries'> &
  Partial<Pick<QueryClient, 'cancelQueries'>>;

export function purgePayslipQueries(qc: PayslipQueryClientPort): void {
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_PAYSLIPS_QUERY_PREFIX })).catch(
    () => undefined,
  );
  void Promise.resolve(qc.cancelQueries?.({ queryKey: HR_HUB_QUERY_PREFIX })).catch(
    () => undefined,
  );
  qc.removeQueries({ queryKey: HR_PAYSLIPS_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_HUB_QUERY_PREFIX });
}

interface PayslipGateDeps {
  authenticate: (prompt: string) => Promise<boolean>;
  level?: () => Promise<'none' | 'passcode' | 'biometric'>;
  purgeQueries: () => void;
  isScopeActive?: () => boolean;
}

interface PayslipGate {
  snapshot(): PayslipGateSnapshot;
  subscribe(listener: () => void): () => void;
  unlock(scopeKey: string, prompt: string): Promise<PayslipGateUnlockResult>;
  lock(reason: PayslipGateLockReason): void;
  syncContext(context: PayslipGateContext): void;
}

export function createPayslipGate(deps: PayslipGateDeps): PayslipGate {
  let state: PayslipGateSnapshot = {
    status: 'locked',
    scopeKey: null,
    lockReason: 'initial',
    lastError: null,
  };
  let generation = 0;
  let inFlight: { scopeKey: string; promise: Promise<PayslipGateUnlockResult> } | null = null;
  const listeners = new Set<() => void>();

  function emit() {
    for (const listener of listeners) {
      listener();
    }
  }

  function setState(next: PayslipGateSnapshot) {
    if (
      state.status === next.status &&
      state.scopeKey === next.scopeKey &&
      state.lockReason === next.lockReason &&
      state.lastError === next.lastError
    ) {
      return;
    }
    state = next;
    emit();
  }

  function lock(reason: PayslipGateLockReason): void {
    generation += 1;
    inFlight = null;
    deps.purgeQueries();
    const lastError =
      reason === 'biometric-cancelled' ||
      reason === 'biometric-error' ||
      reason === 'no-device-lock'
        ? reason
        : null;
    setState({
      status: 'locked',
      scopeKey: null,
      lockReason: reason,
      lastError,
    });
  }

  function syncContext(context: PayslipGateContext): void {
    if (!context.isSessionActive) {
      if (state.status !== 'locked' || state.scopeKey !== null) {
        lock('session-inactive');
      }
      return;
    }
    if (context.isBackgrounded) {
      if (state.status !== 'locked' || state.scopeKey !== null) {
        lock('app-background');
      }
      return;
    }
    if (!context.isAppActive) {
      // Lock immediately when unlocked (app-switcher privacy); allow in-flight 'unlocking' during iOS 'inactive' biometric prompt.
      if (state.status === 'unlocked') {
        lock('app-background');
      }
      return;
    }
    if (!context.isActiveTab) {
      if (state.status !== 'locked' || state.scopeKey !== null) {
        lock('tab-leave');
      }
      return;
    }
    if (state.scopeKey !== null && state.scopeKey !== context.scopeKey) {
      lock('org-switch');
    }
  }

  async function unlock(scopeKey: string, prompt: string): Promise<PayslipGateUnlockResult> {
    if (deps.isScopeActive && !deps.isScopeActive()) {
      lock('session-inactive');
      return { ok: false, reason: 'scope-inactive' };
    }
    if (state.status === 'unlocked' && state.scopeKey === scopeKey) {
      return { ok: true };
    }
    if (inFlight) {
      if (inFlight.scopeKey === scopeKey) {
        return inFlight.promise;
      }
      lock('org-switch');
    }

    const startedIn = generation;
    setState({
      status: 'unlocking',
      scopeKey,
      lockReason: 'initial',
      lastError: null,
    });

    function checkPreempted(): PayslipGateUnlockResult | null {
      if (generation !== startedIn || state.scopeKey !== scopeKey) {
        deps.purgeQueries();
        return { ok: false, reason: 'preempted' };
      }
      if (deps.isScopeActive && !deps.isScopeActive()) {
        lock('session-inactive');
        return { ok: false, reason: 'preempted' };
      }
      return null;
    }

    function failLocked(
      reason: 'biometric-cancelled' | 'biometric-error' | 'no-device-lock',
    ): PayslipGateUnlockResult {
      deps.purgeQueries();
      setState({
        status: 'locked',
        scopeKey: null,
        lockReason: reason,
        lastError: reason,
      });
      return { ok: false, reason };
    }

    const promise = (async (): Promise<PayslipGateUnlockResult> => {
      if (deps.level) {
        let deviceLevel: 'none' | 'passcode' | 'biometric';
        try {
          deviceLevel = await deps.level();
        } catch {
          return checkPreempted() ?? failLocked('biometric-error');
        }
        const preempted = checkPreempted();
        if (preempted) return preempted;
        if (deviceLevel === 'none') {
          return failLocked('no-device-lock');
        }
      }

      let confirmed = false;
      let threw = false;
      try {
        confirmed = await deps.authenticate(prompt);
      } catch {
        confirmed = false;
        threw = true;
      }

      const preempted = checkPreempted();
      if (preempted) return preempted;

      if (!confirmed) {
        return failLocked(threw ? 'biometric-error' : 'biometric-cancelled');
      }

      setState({
        status: 'unlocked',
        scopeKey,
        lockReason: 'initial',
        lastError: null,
      });
      return { ok: true };
    })().finally(() => {
      if (inFlight?.promise === promise) {
        inFlight = null;
      }
    });

    inFlight = { scopeKey, promise };
    return promise;
  }

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    unlock,
    lock,
    syncContext,
  };
}
