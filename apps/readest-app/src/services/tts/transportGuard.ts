// Shared timeout, inactivity-watchdog, and caller-cancellation guard for
// network TTS transports (HTTP fetches, NDJSON streams, and WebSockets).
//
// Detaches the caller's AbortSignal listener on dispose() without aborting the
// inner controller, so tauriFetch never receives a post-completion abort that
// would surface as an unhandled rejection.

export class TTSTransportTimeoutError extends Error {
  constructor(message = 'TTS transport timed out.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'TTSTransportTimeoutError';
  }
}

export const createAbortError = (message = 'Aborted'): DOMException =>
  new DOMException(message, 'AbortError');

export const isAbortError = (err: unknown): boolean =>
  (typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    err.name === 'AbortError') ||
  (err instanceof Error && err.name === 'AbortError');

export interface TransportGuardOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  timeoutMessage?: string;
  onTimeout?: () => void;
  onAbort?: () => void;
}

export interface TransportGuard {
  /** Signal that aborts when either the caller aborts or the timer expires. */
  readonly signal: AbortSignal;
  /** True when the guard's timer fired before dispose() or caller abort. */
  readonly timedOut: boolean;
  /** True when the caller's AbortSignal aborted before dispose() or timeout. */
  readonly abortedByCaller: boolean;
  /** Resets the inactivity timer. No-op once settled or disposed. */
  touch(): void;
  /** Clears the timer and detaches the caller abort listener. */
  dispose(): void;
  /**
   * Maps timeout-induced errors (including AbortError from aborting fetch) to
   * TTSTransportTimeoutError and caller-induced aborts to AbortError.
   */
  normalizeError(err: unknown): unknown;
  /**
   * Races a promise against guard abort/timeout so operations that ignore
   * AbortSignal still reject immediately without leaking unhandled rejections.
   */
  race<T>(promise: Promise<T>): Promise<T>;
}

export const createTransportGuard = ({
  signal: callerSignal,
  timeoutMs,
  timeoutMessage = 'TTS transport timed out.',
  onTimeout,
  onAbort,
}: TransportGuardOptions): TransportGuard => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let abortedByCaller = false;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const handleCallerAbort = () => {
    if (disposed || timedOut || abortedByCaller) return;
    abortedByCaller = true;
    clearTimer();
    controller.abort(createAbortError());
    onAbort?.();
  };

  const armTimer = () => {
    clearTimer();
    if (disposed || timedOut || abortedByCaller) return;
    timer = setTimeout(() => {
      if (disposed || timedOut || abortedByCaller) return;
      timedOut = true;
      timer = null;
      callerSignal?.removeEventListener('abort', handleCallerAbort);
      controller.abort(new TTSTransportTimeoutError(timeoutMessage));
      onTimeout?.();
    }, timeoutMs);
  };

  if (callerSignal?.aborted) {
    abortedByCaller = true;
    controller.abort(createAbortError());
  } else {
    callerSignal?.addEventListener('abort', handleCallerAbort, { once: true });
    armTimer();
  }

  return {
    get signal() {
      return controller.signal;
    },
    get timedOut() {
      return timedOut;
    },
    get abortedByCaller() {
      return abortedByCaller;
    },
    touch() {
      armTimer();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimer();
      callerSignal?.removeEventListener('abort', handleCallerAbort);
    },
    normalizeError(err: unknown): unknown {
      if (timedOut && !callerSignal?.aborted) {
        if (err instanceof TTSTransportTimeoutError) return err;
        return new TTSTransportTimeoutError(timeoutMessage, { cause: err });
      }
      if (abortedByCaller || callerSignal?.aborted) {
        return isAbortError(err) ? err : createAbortError();
      }
      return err;
    },
    race<T>(promise: Promise<T>): Promise<T> {
      if (timedOut && !callerSignal?.aborted) {
        promise.catch(() => {});
        return Promise.reject(new TTSTransportTimeoutError(timeoutMessage));
      }
      if (abortedByCaller || callerSignal?.aborted) {
        promise.catch(() => {});
        return Promise.reject(createAbortError());
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onSignalAbort = () => {
          if (settled) return;
          settled = true;
          reject(
            timedOut && !callerSignal?.aborted
              ? new TTSTransportTimeoutError(timeoutMessage)
              : createAbortError(),
          );
        };
        controller.signal.addEventListener('abort', onSignalAbort, { once: true });
        promise.then(
          (value) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener('abort', onSignalAbort);
            resolve(value);
          },
          (err) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener('abort', onSignalAbort);
            reject(err);
          },
        );
      });
    },
  };
};

export const withTransportGuard = async <T>(
  options: TransportGuardOptions,
  fn: (guard: TransportGuard) => Promise<T>,
): Promise<T> => {
  if (options.signal?.aborted) {
    throw createAbortError();
  }
  const guard = createTransportGuard(options);
  try {
    return await guard.race(fn(guard));
  } catch (err) {
    throw guard.normalizeError(err);
  } finally {
    guard.dispose();
  }
};
