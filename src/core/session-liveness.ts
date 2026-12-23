import type { TaskStatus } from './common.js';

export const PI_WEB_SESSION_LIVENESS_KEY = '@agegr/pi-web/session-liveness/v1';
export const PI_WEB_SESSION_LIVENESS_PROVIDER_NAME = 'pi-background-tasks';

export interface PiWebSessionLivenessProvider {
  readonly name: string;
  readonly sessionId: string;
  readonly sessionFile?: string;
  isActive(): boolean;
}

export interface PiWebSessionLivenessLease {
  readonly sessionId: string;
  readonly sessionFile?: string;
  isActive(): boolean;
  release(): void;
}

export interface RegisterPiWebSessionLivenessOptions {
  readonly sessionId: unknown;
  readonly sessionFile?: unknown;
  readonly isActive: () => boolean;
  readonly onError?: ((error: unknown) => void) | undefined;
}

function defaultReportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[background-tasks] pi-web session liveness unavailable: ${message}`);
}

function resolveRegistry():
  | {
      readonly register: (provider: PiWebSessionLivenessProvider) => unknown;
    }
  | undefined {
  try {
    const key = Symbol.for(PI_WEB_SESSION_LIVENESS_KEY);
    const candidate = Reflect.get(globalThis, key);
    if (typeof candidate !== 'object' || candidate === null) return undefined;
    if (Reflect.get(candidate, 'version') !== 1) return undefined;
    const register = Reflect.get(candidate, 'register');
    if (typeof register !== 'function') return undefined;
    return {
      register(provider) {
        return Reflect.apply(register, candidate, [provider]);
      },
    };
  } catch {
    return undefined;
  }
}

/** True while any task in the activation has not reached a terminal status. */
export function hasActiveBackgroundTask(
  tasks: Iterable<{ readonly status: TaskStatus }>,
): boolean {
  for (const task of tasks) {
    if (task.status === 'running') return true;
  }
  return false;
}

/**
 * Register this activation as a pi-web session-liveness provider when the host
 * exposes the versioned global registry. Absent or malformed registries degrade
 * to a no-op so non-pi-web hosts keep their existing behavior.
 */
export function registerPiWebSessionLiveness(
  options: RegisterPiWebSessionLivenessOptions,
): PiWebSessionLivenessLease | undefined {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  if (sessionId.trim().length === 0) return undefined;
  const sessionFile =
    typeof options.sessionFile === 'string' && options.sessionFile.trim().length > 0
      ? options.sessionFile
      : undefined;
  const registry = resolveRegistry();
  if (registry === undefined) return undefined;

  const reportError = options.onError ?? defaultReportError;
  const safeReport = (error: unknown): void => {
    try {
      reportError(error);
    } catch {
      // Error reporting must not affect extension startup or shutdown.
    }
  };

  let released = false;
  const provider: PiWebSessionLivenessProvider = {
    name: PI_WEB_SESSION_LIVENESS_PROVIDER_NAME,
    sessionId,
    ...(sessionFile === undefined ? {} : { sessionFile }),
    isActive() {
      if (released) return false;
      try {
        return options.isActive() === true;
      } catch (error) {
        safeReport(error);
        // Match pi-web's fail-safe provider handling: preserve the session.
        return true;
      }
    },
  };

  let releaseRegistered: () => void;
  try {
    const release = registry.register(provider);
    if (typeof release !== 'function') {
      throw new Error('register() did not return a release function');
    }
    releaseRegistered = release as () => void;
  } catch (error) {
    safeReport(error);
    return undefined;
  }

  return {
    sessionId,
    ...(sessionFile === undefined ? {} : { sessionFile }),
    isActive: () => provider.isActive(),
    release() {
      if (released) return;
      released = true;
      try {
        releaseRegistered();
      } catch (error) {
        safeReport(error);
      }
    },
  };
}
