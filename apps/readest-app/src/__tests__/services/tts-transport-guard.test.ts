// @vitest-environment node
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createAbortError,
  createTransportGuard,
  isAbortError,
  TTSTransportTimeoutError,
  withTransportGuard,
} from '@/services/tts/transportGuard';

describe('transportGuard', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('times out and aborts the inner signal with TTSTransportTimeoutError', async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const guard = createTransportGuard({
      timeoutMs: 1_000,
      timeoutMessage: 'timed out test',
      onTimeout,
    });

    const pending = guard.race(new Promise<string>(() => {}));
    pending.catch(() => {});

    await vi.advanceTimersByTimeAsync(999);
    expect(guard.timedOut).toBe(false);
    expect(guard.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(guard.timedOut).toBe(true);
    expect(guard.signal.aborted).toBe(true);
    expect(onTimeout).toHaveBeenCalledOnce();
    await expect(pending).rejects.toBeInstanceOf(TTSTransportTimeoutError);
    await expect(pending).rejects.toThrow('timed out test');
    guard.dispose();
  });

  test('touch() resets the inactivity timer', async () => {
    vi.useFakeTimers();
    const guard = createTransportGuard({ timeoutMs: 1_000 });

    await vi.advanceTimersByTimeAsync(700);
    guard.touch();
    await vi.advanceTimersByTimeAsync(700);
    expect(guard.timedOut).toBe(false);
    expect(guard.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(300);
    expect(guard.timedOut).toBe(true);
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  test('caller abort immediately aborts inner signal and rejects with AbortError', async () => {
    const caller = new AbortController();
    const onAbort = vi.fn();
    const guard = createTransportGuard({
      signal: caller.signal,
      timeoutMs: 10_000,
      onAbort,
    });

    const pending = guard.race(new Promise<string>(() => {}));
    caller.abort();

    expect(guard.abortedByCaller).toBe(true);
    expect(guard.timedOut).toBe(false);
    expect(guard.signal.aborted).toBe(true);
    expect(onAbort).toHaveBeenCalledOnce();
    await expect(pending).rejects.toSatisfy((err: unknown) => isAbortError(err));
    guard.dispose();
  });

  test('dispose() detaches caller abort listener so late aborts do not fire inner signal (tauriFetch safety)', async () => {
    const caller = new AbortController();
    let innerSignal: AbortSignal | undefined;

    const result = await withTransportGuard(
      { signal: caller.signal, timeoutMs: 5_000 },
      async (guard) => {
        innerSignal = guard.signal;
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(innerSignal!.aborted).toBe(false);
    caller.abort();
    expect(innerSignal!.aborted).toBe(false);
  });

  test('normalizeError maps timeout-induced AbortError to TTSTransportTimeoutError', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const guard = createTransportGuard({
      signal: caller.signal,
      timeoutMs: 500,
      timeoutMessage: 'request stalled',
    });

    await vi.advanceTimersByTimeAsync(500);
    const normalized = guard.normalizeError(createAbortError());
    expect(normalized).toBeInstanceOf(TTSTransportTimeoutError);
    expect((normalized as Error).message).toBe('request stalled');
    guard.dispose();
  });

  test('withTransportGuard rejects immediately when caller signal is already aborted', async () => {
    const caller = new AbortController();
    caller.abort();
    const fn = vi.fn();
    await expect(
      withTransportGuard({ signal: caller.signal, timeoutMs: 1_000 }, fn),
    ).rejects.toSatisfy((err: unknown) => isAbortError(err));
    expect(fn).not.toHaveBeenCalled();
  });
});
