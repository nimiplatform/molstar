import {
  getNimiShell,
  isNimiConnectionRequiredResult,
  isNimiSlotReady,
  NIMI_CONNECTION_REQUIRED_REASON_CODE,
  requireNimiRuntime,
  waitForNimiShell,
  type NimiAppScope,
  type NimiAppSessionSnapshot,
  type NimiRequireRuntimeBlockedResult,
  type NimiRequireRuntimeOptions,
  type NimiRequireRuntimeReason,
  type NimiRequireRuntimeResult,
  type NimiScopeChangeReason,
  type NimiShellElement,
  type NimiShellSlotState,
} from '@nimiplatform/app-shell';

export { isNimiConnectionRequiredResult, isNimiSlotReady, NIMI_CONNECTION_REQUIRED_REASON_CODE };

export const SCIENTIST_SLOT_ID = 'scientist';

const REVOCATION_REASON_CODES = new Set<string>([
  'RUNTIME_CLIENT_SOURCE_PAUSED',
  'RUNTIME_CLIENT_NOT_ADMITTED',
  'SOURCE_NOT_ALLOWED',
  'RUNTIME_CLIENT_CONTEXT_INVALID',
  'PRIMARY_RUNTIME_BINDING_CHANGED',
  'RUNTIME_CLIENT_SOURCE_CHANGED',
]);

export function isNimiRevocationReasonCode(reasonCode: string | null | undefined): boolean {
  return typeof reasonCode === 'string' && REVOCATION_REASON_CODES.has(reasonCode);
}

export type RequireRuntimeFn = (options?: NimiRequireRuntimeOptions) => Promise<NimiRequireRuntimeResult>;

export interface NimiSlotSummary {
  readonly modelName: string;
  readonly source: string;
  readonly posture: string;
  readonly ready: boolean;
}

export interface NimiSessionState {
  readonly nimiMode: boolean;
  readonly connected: boolean;
  readonly viewKey: string | null;
  readonly accountLabel: string | null;
  readonly scientistSlot: NimiSlotSummary | null;
  readonly scientistSlotReady: boolean;
  readonly revoked: boolean;
}

type SessionListener = (state: NimiSessionState) => void;
type ClearListener = (reason: string) => void;

const sessionListeners = new Set<SessionListener>();
const clearListeners = new Set<ClearListener>();
const activeOperations = new Set<(reason: string) => void>();

let customRequireRuntime: RequireRuntimeFn | null = null;
let initialized = false;
let attachedShell: NimiShellElement | null = null;
let activeScope: NimiAppScope | null = null;
let activeViewKey: string | null = null;
let activeIdentityViewKey: string | null = null;
let hadAuthenticatedSession = false;
let revocationLocked = false;
let explicitSignOutHandled = false;

let sessionState: NimiSessionState = {
  nimiMode: false,
  connected: false,
  viewKey: null,
  accountLabel: null,
  scientistSlot: null,
  scientistSlotReady: false,
  revoked: false,
};

export function isNimiRuntimeBuild(): boolean {
  if (
    typeof globalThis !== 'undefined' &&
    (globalThis as { __NIMI_APP_SHELL_BOOTSTRAP__?: unknown }).__NIMI_APP_SHELL_BOOTSTRAP__
  ) {
    return true;
  }
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('nimi-shell') !== null) return true;
  }
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  return env?.VITE_NIMI_MODE === '1';
}

export class NimiConnectionRequiredError extends Error {
  readonly code = NIMI_CONNECTION_REQUIRED_REASON_CODE;
  readonly reason: NimiRequireRuntimeReason;
  readonly prompted: boolean;
  readonly slotId?: string;
  readonly feature?: string;

  constructor(result: NimiRequireRuntimeBlockedResult, feature?: string) {
    super(formatConnectionRequiredReason(result.reason, feature, result.slotId));
    this.name = 'NimiConnectionRequiredError';
    this.reason = result.reason;
    this.prompted = result.prompted;
    if (result.slotId !== undefined) this.slotId = result.slotId;
    if (feature !== undefined) this.feature = feature;
  }
}

export function isNimiConnectionRequiredError(error: unknown): error is NimiConnectionRequiredError {
  if (error instanceof NimiConnectionRequiredError) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as { code?: unknown }).code === NIMI_CONNECTION_REQUIRED_REASON_CODE;
}

export function formatConnectionRequiredReason(
  reason: NimiRequireRuntimeReason,
  feature?: string,
  slotId?: string,
): string {
  if (reason === 'slot-unconfigured' || reason === 'slot-blocked') {
    const slot = slotId ?? SCIENTIST_SLOT_ID;
    return `Configure an available model for the "${slot}" slot in Nimi Center before running ${feature ?? 'AI Structural Tutor'}.`;
  }
  if (reason === 'revoked') {
    return 'Your Nimi PC authorization was revoked or paused. Reconnect your Nimi PC in Nimi Center to continue.';
  }
  return `Sign in and connect your Nimi PC in Nimi Center to use ${feature ?? 'this feature'}.`;
}

/** Test seam to inject a mock `requireNimiRuntime` without touching DOM globals. */
export function setRequireRuntimeOverride(fn: RequireRuntimeFn | null): void {
  customRequireRuntime = fn;
}

export async function guardNimiRuntime(options: NimiRequireRuntimeOptions): Promise<NimiRequireRuntimeResult> {
  const fn = customRequireRuntime ?? requireNimiRuntime;
  return fn(options);
}

/** Register an abort hook for an in-flight AI or storage operation; returns unregister function. */
export function registerActiveNimiOperation(abortFn: (reason: string) => void): () => void {
  activeOperations.add(abortFn);
  return () => {
    activeOperations.delete(abortFn);
  };
}

export function abortAllActiveNimiOperations(reason: string): void {
  const ops = [...activeOperations];
  activeOperations.clear();
  for (const abortFn of ops) {
    try {
      abortFn(reason);
    } catch {
      // Best-effort abort during teardown or revocation.
    }
  }
}

export function onNimiSessionCleared(listener: ClearListener): () => void {
  clearListeners.add(listener);
  return () => {
    clearListeners.delete(listener);
  };
}

export function subscribeNimiSession(listener: SessionListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export function getNimiSessionState(): NimiSessionState {
  return sessionState;
}

export function isNimiRevocationLocked(): boolean {
  return revocationLocked;
}

function normalizeViewKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function resolveMatchingWebViewKey(
  shell: Partial<Pick<NimiShellElement, 'snapshot' | 'scope'>> | null | undefined,
  scope: NimiAppScope | null | undefined,
): string | null {
  const snapshot = shell?.snapshot;
  const webView = snapshot?.webView;
  const webViewKey = normalizeViewKey(webView?.viewKey);
  if (!webViewKey) return null;
  if (!scope) return webViewKey;
  if (webView?.scope) {
    return webView.scope === scope || webView.scope.viewKey === scope.viewKey ? webViewKey : null;
  }
  const runtimeScope = snapshot?.runtime?.status === 'connected' ? snapshot.runtime.scope : null;
  if (
    shell?.scope === scope ||
    shell?.scope?.viewKey === scope.viewKey ||
    runtimeScope === scope ||
    runtimeScope?.viewKey === scope.viewKey
  ) {
    return webViewKey;
  }
  return null;
}

/**
 * Resolves the canonical stable viewKey enforcing `@nimiplatform/app-shell@0.27.0` precedence:
 * `explicitViewKey ?? matchingWebViewViewKey ?? scope?.viewKey ?? null`.
 * Never falls back to `snapshot.identity.viewKey` (distinct identity namespace).
 */
export function resolveStableViewKey(
  shell: Partial<Pick<NimiShellElement, 'snapshot' | 'scope'>> | null | undefined,
  scope: NimiAppScope | null | undefined,
  explicitViewKey?: string | null,
): string | null {
  return (
    normalizeViewKey(explicitViewKey) ??
    resolveMatchingWebViewKey(shell, scope) ??
    normalizeViewKey(scope?.viewKey) ??
    null
  );
}

/**
 * Resolves the canonical viewKey for an active `NimiAppScope` (preferring matching Hosted Web
 * `webView.viewKey` over per-connection `scope.viewKey` so caches survive transient reconnects).
 */
export function resolveNimiScopeViewKey(
  scope: NimiAppScope,
  shell?: Partial<Pick<NimiShellElement, 'snapshot' | 'scope'>> | null,
): string {
  const targetShell =
    shell !== undefined ? shell : (attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null));
  const activeFallback =
    shell === undefined && activeScope && (activeScope === scope || activeScope.viewKey === scope.viewKey)
      ? activeViewKey
      : null;
  return (
    resolveMatchingWebViewKey(targetShell, scope) ?? activeFallback ?? normalizeViewKey(scope.viewKey) ?? scope.viewKey
  );
}

function resolveSnapshotViewKey(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot) return null;
  const webViewKey = normalizeViewKey(snapshot.webView?.viewKey);
  if (webViewKey) return webViewKey;
  if (snapshot.runtime?.status === 'connected') {
    return normalizeViewKey(snapshot.runtime.scope?.viewKey);
  }
  return null;
}

function resolveIdentityViewKey(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot || snapshot.identity?.status !== 'signed-in') return null;
  return normalizeViewKey(snapshot.identity.viewKey);
}

function isSnapshotRevoked(snapshot: NimiAppSessionSnapshot | undefined): boolean {
  if (!snapshot) return false;
  return Boolean(snapshot.pendingRevocation) || isNimiRevocationReasonCode(snapshot.issue?.reasonCode);
}

/** Returns the active passive scope if connected, non-revoked, and non-aborted; never prompts or opens Nimi Center. */
export function getPassiveNimiScope(): NimiAppScope | null {
  if (revocationLocked) return null;
  const shell = attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  if (isSnapshotRevoked(shell?.snapshot)) return null;
  if (activeScope && !activeScope.signal.aborted) return activeScope;
  const scope = shell?.scope ?? null;
  if (scope && !scope.signal.aborted) return scope;
  return null;
}

function emitState(next: NimiSessionState): void {
  sessionState = next;
  for (const listener of sessionListeners) {
    try {
      listener(sessionState);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function notifyCleared(reason: string): void {
  abortAllActiveNimiOperations(reason);
  for (const listener of clearListeners) {
    try {
      listener(reason);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function summarizeSlot(state: NimiShellSlotState | null | undefined): NimiSlotSummary | null {
  if (!state) return null;
  return {
    modelName: state.modelName,
    source: state.source,
    posture: state.posture,
    ready: isNimiSlotReady(state),
  };
}

function readScientistSlot(shell: NimiShellElement | null): NimiSlotSummary | null {
  if (!shell || typeof shell.getSlotState !== 'function') return null;
  return summarizeSlot(shell.getSlotState(SCIENTIST_SLOT_ID));
}

export function isScientistSlotReady(shell?: NimiShellElement | null): boolean {
  const target = shell ?? attachedShell ?? (typeof document !== 'undefined' ? getNimiShell() : null);
  if (!target || typeof target.getSlotState !== 'function') return false;
  return isNimiSlotReady(target.getSlotState(SCIENTIST_SLOT_ID));
}

/**
 * Determines whether a `nimi:scope-change` event with `scope === null` represents an explicit
 * session end (sign-out, revocation, or non-retained manual disconnect) that must purge private
 * Nimi PC caches, versus a transient disconnect where workspace state and retained notes stay intact.
 */
export function shouldClearOnScopeLoss(detail?: {
  readonly retained?: boolean;
  readonly reason?: NimiScopeChangeReason | string;
}): boolean {
  if (!detail) return false;
  if (detail.reason === 'signed-out' || detail.reason === 'revoked' || detail.reason === 'session-changed') {
    return true;
  }
  if (detail.reason === 'manual-disconnect') {
    return detail.retained !== true;
  }
  if (detail.retained === true || detail.reason === 'transient-disconnect') {
    return false;
  }
  return detail.retained === false;
}

function resolveAccountLabel(snapshot: NimiAppSessionSnapshot | undefined): string | null {
  if (!snapshot) return null;
  if (snapshot.identity.status === 'signed-in') {
    return snapshot.identity.user?.displayName ?? snapshot.identity.user?.handle ?? 'Nimi PC';
  }
  return null;
}

function emitSessionSnapshot(
  shell: NimiShellElement,
  next: {
    readonly connected: boolean;
    readonly viewKey: string | null;
    readonly accountLabel: string | null;
    readonly revoked: boolean;
  },
): void {
  const scientistSlot = readScientistSlot(shell);
  emitState({
    nimiMode: isNimiRuntimeBuild(),
    connected: next.connected,
    viewKey: next.viewKey,
    accountLabel: next.accountLabel,
    scientistSlot,
    scientistSlotReady: Boolean(scientistSlot?.ready),
    revoked: next.revoked,
  });
}

function applyRevocation(shell: NimiShellElement): void {
  const shouldNotify = !revocationLocked;
  revocationLocked = true;
  explicitSignOutHandled = false;
  activeScope = null;
  activeViewKey = null;
  activeIdentityViewKey = null;
  hadAuthenticatedSession = false;
  if (shouldNotify) {
    notifyCleared('Nimi session revoked');
  } else {
    abortAllActiveNimiOperations('Nimi session revoked');
  }
  emitSessionSnapshot(shell, {
    connected: false,
    viewKey: null,
    accountLabel: null,
    revoked: true,
  });
}

function syncFromShell(shell: NimiShellElement): void {
  const snapshot = shell.snapshot;
  const revoked = isSnapshotRevoked(snapshot);
  if (revoked) {
    applyRevocation(shell);
    return;
  }

  const scope = shell.scope && !shell.scope.signal.aborted ? shell.scope : null;
  const nextViewKey = resolveStableViewKey(shell, scope);
  const nextIdentityViewKey = resolveIdentityViewKey(snapshot);
  const prevViewKey = activeViewKey;
  const prevIdentityViewKey = activeIdentityViewKey;

  const viewKeyChanged = prevViewKey !== null && prevViewKey !== nextViewKey;
  const identityChanged =
    prevIdentityViewKey !== null && nextIdentityViewKey !== null && prevIdentityViewKey !== nextIdentityViewKey;

  if (viewKeyChanged || identityChanged) {
    hadAuthenticatedSession = false;
    notifyCleared(nextViewKey || nextIdentityViewKey ? 'Nimi account switched' : 'Nimi session cleared');
  }

  const isExplicitSignedOut = snapshot?.runtime?.status === 'disconnected' && snapshot.runtime.reason === 'signed-out';
  if (isExplicitSignedOut) {
    revocationLocked = false;
    explicitSignOutHandled = true;
    activeScope = null;
    activeViewKey = null;
    activeIdentityViewKey = null;
    hadAuthenticatedSession = false;
    emitSessionSnapshot(shell, {
      connected: false,
      viewKey: null,
      accountLabel: null,
      revoked: false,
    });
    return;
  }

  if (scope) {
    revocationLocked = false;
  }
  explicitSignOutHandled = false;
  activeScope = scope;
  activeViewKey = nextViewKey;
  activeIdentityViewKey = nextIdentityViewKey;
  if (scope || nextViewKey || snapshot?.identity.status === 'signed-in') {
    hadAuthenticatedSession = true;
  }
  emitSessionSnapshot(shell, {
    connected: Boolean(scope),
    viewKey: nextViewKey,
    accountLabel: scope ? (resolveAccountLabel(snapshot) ?? 'Nimi PC') : null,
    revoked: revocationLocked,
  });
}

export function attachNimiShell(shell: NimiShellElement): void {
  if (attachedShell === shell) return;
  attachedShell = shell;
  syncFromShell(shell);

  shell.addEventListener('nimi:slot-change', (event) => {
    const detailSlot =
      event.detail?.slotId === SCIENTIST_SLOT_ID && event.detail.slot ? summarizeSlot(event.detail.slot) : null;
    const scientistSlot = readScientistSlot(shell) ?? detailSlot;
    emitState({
      ...sessionState,
      scientistSlot,
      scientistSlotReady: Boolean(scientistSlot?.ready),
    });
  });

  shell.addEventListener('nimi:scope-change', (event) => {
    const detail = event.detail;
    const snapshot = shell.snapshot;
    const nextScope = detail?.scope ?? null;
    const prevViewKey = activeViewKey;
    const prevIdentityViewKey = activeIdentityViewKey;

    if (detail?.reason === 'revoked' || isSnapshotRevoked(snapshot)) {
      applyRevocation(shell);
      return;
    }

    if (!nextScope || nextScope.signal.aborted) {
      activeScope = null;
      if (shouldClearOnScopeLoss(detail)) {
        const isSignedOut = detail?.reason === 'signed-out';
        activeViewKey = null;
        hadAuthenticatedSession = false;
        if (isSignedOut) {
          revocationLocked = false;
          activeIdentityViewKey = null;
          explicitSignOutHandled = true;
        } else {
          explicitSignOutHandled = false;
          activeIdentityViewKey = detail?.reason === 'manual-disconnect' ? resolveIdentityViewKey(snapshot) : null;
        }
        notifyCleared(
          detail?.reason === 'manual-disconnect'
            ? 'Nimi PC disconnected'
            : detail?.reason === 'session-changed'
              ? 'Nimi account switched'
              : 'Nimi session signed out',
        );
      } else {
        explicitSignOutHandled = false;
        const nextViewKey = resolveStableViewKey(shell, null, detail?.viewKey);
        const nextIdentityViewKey = resolveIdentityViewKey(snapshot);
        const viewKeySwitched = nextViewKey !== null && prevViewKey !== null && prevViewKey !== nextViewKey;
        const identitySwitched =
          nextIdentityViewKey !== null && prevIdentityViewKey !== null && prevIdentityViewKey !== nextIdentityViewKey;
        if (viewKeySwitched || identitySwitched) {
          notifyCleared('Nimi account switched');
        }
        if (nextViewKey !== null) {
          activeViewKey = nextViewKey;
        }
        if (viewKeySwitched && nextIdentityViewKey === prevIdentityViewKey) {
          activeIdentityViewKey = null;
        } else if (nextIdentityViewKey !== null) {
          activeIdentityViewKey = nextIdentityViewKey;
        }
        abortAllActiveNimiOperations('Nimi session transiently disconnected');
      }
      emitSessionSnapshot(shell, {
        connected: false,
        viewKey: activeViewKey,
        accountLabel: null,
        revoked: revocationLocked,
      });
      return;
    }

    const nextViewKey = resolveStableViewKey(shell, nextScope, detail?.viewKey);
    const nextIdentityViewKey = resolveIdentityViewKey(snapshot);
    const viewKeySwitched = prevViewKey !== null && nextViewKey !== null && prevViewKey !== nextViewKey;
    const identitySwitched =
      prevIdentityViewKey !== null && nextIdentityViewKey !== null && prevIdentityViewKey !== nextIdentityViewKey;
    if (viewKeySwitched || identitySwitched) {
      notifyCleared('Nimi account switched');
    }
    revocationLocked = false;
    explicitSignOutHandled = false;
    activeScope = nextScope;
    activeViewKey = nextViewKey;
    if (viewKeySwitched && nextIdentityViewKey === prevIdentityViewKey) {
      activeIdentityViewKey = null;
    } else if (nextIdentityViewKey !== null) {
      activeIdentityViewKey = nextIdentityViewKey;
    }
    hadAuthenticatedSession = true;
    emitSessionSnapshot(shell, {
      connected: true,
      viewKey: nextViewKey,
      accountLabel: resolveAccountLabel(snapshot) ?? 'Nimi PC',
      revoked: false,
    });
  });

  shell.addEventListener('nimi:revoked', () => {
    applyRevocation(shell);
  });

  shell.addEventListener('nimi:state-change', (event) => {
    const snapshot = event.detail.snapshot;

    // 1. Check pendingRevocation AND app-shell@0.27.0 revocation reason codes FIRST.
    // Revocation ticks must NEVER unlock revocationLocked or set hadAuthenticatedSession = true.
    if (isSnapshotRevoked(snapshot)) {
      applyRevocation(shell);
      return;
    }

    // 2. Handle explicit signed-out (`runtime.status === 'disconnected' && runtime.reason === 'signed-out'`),
    // including `nimi:state-change`-only transitions after `revoked` or `manual-disconnect` even when
    // `hadAuthenticatedSession` was already cleared.
    const isExplicitSignedOut = snapshot.runtime?.status === 'disconnected' && snapshot.runtime.reason === 'signed-out';
    if (isExplicitSignedOut) {
      const needsClear =
        revocationLocked ||
        !explicitSignOutHandled ||
        activeScope !== null ||
        activeViewKey !== null ||
        activeIdentityViewKey !== null ||
        hadAuthenticatedSession;
      revocationLocked = false;
      activeScope = null;
      activeViewKey = null;
      activeIdentityViewKey = null;
      hadAuthenticatedSession = false;
      explicitSignOutHandled = true;
      if (needsClear) {
        notifyCleared('Nimi session signed out');
      }
      emitSessionSnapshot(shell, {
        connected: false,
        viewKey: null,
        accountLabel: null,
        revoked: false,
      });
      return;
    }

    // 3. Derive viewKey and identityViewKey in separate namespaces (never compare identity.viewKey vs activeViewKey).
    const snapshotViewKey = resolveSnapshotViewKey(snapshot);
    const snapshotIdentityViewKey = resolveIdentityViewKey(snapshot);
    const connectedScope =
      snapshot.runtime?.status === 'connected' && !snapshot.runtime.scope.signal.aborted
        ? snapshot.runtime.scope
        : null;

    const viewKeySwitched = snapshotViewKey !== null && activeViewKey !== null && snapshotViewKey !== activeViewKey;
    const identitySwitched =
      snapshotIdentityViewKey !== null &&
      activeIdentityViewKey !== null &&
      snapshotIdentityViewKey !== activeIdentityViewKey;

    if (viewKeySwitched || identitySwitched) {
      revocationLocked = false;
      explicitSignOutHandled = false;
      activeScope = connectedScope;
      activeViewKey = snapshotViewKey;
      activeIdentityViewKey = snapshotIdentityViewKey;
      hadAuthenticatedSession = Boolean(connectedScope || snapshotViewKey || snapshot.identity.status === 'signed-in');
      notifyCleared('Nimi account switched');
      emitSessionSnapshot(shell, {
        connected: Boolean(connectedScope),
        viewKey: activeViewKey,
        accountLabel: connectedScope ? (resolveAccountLabel(snapshot) ?? 'Nimi PC') : null,
        revoked: false,
      });
      return;
    }

    // 4. While revocation-locked, stay fail-closed until explicit signed-out (step 2) or a fresh connected session.
    if (revocationLocked) {
      if (snapshot.identity.status === 'signed-in' && connectedScope) {
        revocationLocked = false;
        explicitSignOutHandled = false;
        activeScope = connectedScope;
        activeViewKey = snapshotViewKey;
        activeIdentityViewKey = snapshotIdentityViewKey;
        hadAuthenticatedSession = true;
        emitSessionSnapshot(shell, {
          connected: true,
          viewKey: activeViewKey,
          accountLabel: resolveAccountLabel(snapshot) ?? 'Nimi PC',
          revoked: false,
        });
        return;
      }
      activeScope = null;
      activeViewKey = null;
      activeIdentityViewKey = null;
      hadAuthenticatedSession = false;
      emitSessionSnapshot(shell, {
        connected: false,
        viewKey: null,
        accountLabel: null,
        revoked: true,
      });
      return;
    }

    // 5. Non-revoked signed-in state bookkeeping (namespaces kept strictly separate).
    if (snapshot.identity.status === 'signed-in') {
      explicitSignOutHandled = false;
      if (snapshotIdentityViewKey !== null) {
        activeIdentityViewKey = snapshotIdentityViewKey;
      }
      if (connectedScope) {
        activeScope = connectedScope;
        if (snapshotViewKey !== null) {
          activeViewKey = snapshotViewKey;
        }
        hadAuthenticatedSession = true;
      } else if (snapshot.runtime?.status === 'disconnected' && snapshot.runtime.reason === 'manual-disconnect') {
        const hadConnectedOrView = activeScope !== null || activeViewKey !== null;
        activeScope = null;
        activeViewKey = null;
        hadAuthenticatedSession = false;
        if (hadConnectedOrView) {
          notifyCleared('Nimi PC disconnected');
          emitSessionSnapshot(shell, {
            connected: false,
            viewKey: null,
            accountLabel: null,
            revoked: false,
          });
        }
      } else if (snapshotViewKey !== null) {
        if (activeScope !== null) {
          activeScope = null;
          abortAllActiveNimiOperations('Nimi session transiently disconnected');
        }
        activeViewKey = snapshotViewKey;
        hadAuthenticatedSession = true;
      } else {
        hadAuthenticatedSession = true;
      }
      return;
    }

    // 6. Non-explicit signed-out: clear only when authenticated state existed.
    if (
      snapshot.identity.status === 'signed-out' &&
      (activeScope !== null || activeViewKey !== null || activeIdentityViewKey !== null || hadAuthenticatedSession)
    ) {
      activeScope = null;
      activeViewKey = null;
      activeIdentityViewKey = null;
      hadAuthenticatedSession = false;
      explicitSignOutHandled = true;
      notifyCleared('Nimi session signed out');
      emitSessionSnapshot(shell, {
        connected: false,
        viewKey: null,
        accountLabel: null,
        revoked: false,
      });
    }
  });

  shell.addEventListener('nimi:disconnected', (event) => {
    activeScope = null;
    explicitSignOutHandled = false;
    if (!event.detail.retained) {
      const hadState = activeViewKey !== null || hadAuthenticatedSession;
      activeViewKey = null;
      hadAuthenticatedSession = false;
      if (hadState) {
        notifyCleared(event.detail.manual ? 'Nimi PC disconnected' : 'Nimi session ended');
      } else {
        abortAllActiveNimiOperations('Nimi PC disconnected');
      }
    } else {
      abortAllActiveNimiOperations('Nimi PC disconnected');
    }
    emitSessionSnapshot(shell, {
      connected: false,
      viewKey: activeViewKey,
      accountLabel: null,
      revoked: revocationLocked,
    });
  });
}

/**
 * Passive startup hook: attaches to `<nimi-shell>` when present without ever
 * triggering sign-in, opening Nimi Center, or delaying Mol* WebGL initialization.
 */
export function initNimiLifecycle(): void {
  if (initialized) return;
  initialized = true;
  const nimiMode = isNimiRuntimeBuild();
  emitState({ ...sessionState, nimiMode });
  if (!nimiMode || typeof document === 'undefined') return;

  const existing = getNimiShell();
  if (existing) {
    attachNimiShell(existing);
    return;
  }

  void waitForNimiShell({ timeoutMs: 15_000 })
    .then((shell) => attachNimiShell(shell))
    .catch(() => {
      // Guest-preview remains fully usable even if shell element is absent.
    });
}

/** Reset internal singleton state between isolated unit tests (preserving module-level cleanup listeners). */
export function resetNimiLifecycleForTests(): void {
  abortAllActiveNimiOperations('test-reset');
  initialized = false;
  attachedShell = null;
  activeScope = null;
  activeViewKey = null;
  activeIdentityViewKey = null;
  hadAuthenticatedSession = false;
  revocationLocked = false;
  explicitSignOutHandled = false;
  customRequireRuntime = null;
  sessionListeners.clear();
  sessionState = {
    nimiMode: false,
    connected: false,
    viewKey: null,
    accountLabel: null,
    scientistSlot: null,
    scientistSlotReady: false,
    revoked: false,
  };
}
