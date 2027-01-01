// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Enter the module graph at EdgeTTSClient (see tts-warm-sentence.test.ts).
import '@/services/tts/EdgeTTSClient';
import { BufferedTTSClient, SYNTHESIS_ATTEMPT_TIMEOUT_MS } from '@/services/tts/BufferedTTSClient';
import { CachingProvider, type TTSCacheStore } from '@/services/tts/providers/cache';
import {
  type SpeechProvider,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  SpeechSynthesisRateLimitError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisResult,
} from '@/services/tts/providers/types';
import { createAbortError, TTSTransportTimeoutError } from '@/services/tts/transportGuard';

const fakeAudio = (): SpeechSynthesisResult => ({
  audio: new Uint8Array([1, 2, 3, 4]).buffer,
  boundaries: [],
});

const makeClient = async (synthesize: SpeechProvider['synthesize']) => {
  const stored = new Map<string, SpeechSynthesisResult>();
  const store: TTSCacheStore = {
    get: async (key) => stored.get(key) ?? null,
    put: async (key, result) => {
      stored.set(key, result);
    },
    cachedKeys: async (keys) => new Set(keys.filter((k) => stored.has(k))),
    recordMarkKeys: async () => {},
  };
  const inner: SpeechProvider = {
    id: 'test-provider',
    label: 'Test Provider',
    cacheable: true,
    init: async () => true,
    getAllVoices: async () => [{ id: 'v1', name: 'Voice 1', lang: 'en' }],
    synthesize,
  };
  const client = new BufferedTTSClient(new CachingProvider(inner, store));
  await client.init();
  return client;
};

describe('BufferedTTSClient retry, timeout, and error classification', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warnSpy.mockRestore();
  });

  test('enforces fallback per-attempt timeout when a provider hangs and retries', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const seenSignals: AbortSignal[] = [];
    const client = await makeClient((_req: SpeechSynthesisRequest, signal: AbortSignal) => {
      attempt += 1;
      seenSignals.push(signal);
      if (attempt === 1) {
        // Misbehaving provider that ignores signal and never resolves.
        return new Promise<SpeechSynthesisResult>(() => {});
      }
      return Promise.resolve(fakeAudio());
    });

    const controller = new AbortController();
    const pending = client.warmSentence(
      0,
      0,
      [{ lang: 'en', text: 'Hello world.' }],
      controller.signal,
    );
    pending.catch(() => {});

    for (let i = 0; i < 10 && attempt === 0; i++) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(SYNTHESIS_ATTEMPT_TIMEOUT_MS);
    // Advance past the 200ms retry backoff after attempt 1 times out.
    await vi.advanceTimersByTimeAsync(250);

    await expect(pending).resolves.toBe(true);
    expect(attempt).toBe(2);
    expect(seenSignals[0]!.aborted).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![1]).toBeInstanceOf(TTSTransportTimeoutError);
  });

  test('retries transient timeout and premature WebSocket close errors', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const client = await makeClient(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('WebSocket closed before audio completed.');
      if (attempt === 2) throw new TTSTransportTimeoutError('request timed out');
      return fakeAudio();
    });

    const pending = client.warmSentence(
      0,
      0,
      [{ lang: 'en', text: 'Retry me.' }],
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toBe(true);
    expect(attempt).toBe(3);
  });

  test('preserves SpeechSynthesisPermanentError and SpeechSynthesisFatalError without retrying', async () => {
    let calls = 0;
    const c1 = await makeClient(async () => {
      calls += 1;
      throw new SpeechSynthesisPermanentError('No audio data received.');
    });
    // warmSentence catches non-fatal errors and returns false, without retrying.
    await expect(
      c1.warmSentence(0, 0, [{ lang: 'en', text: 'Silent.' }], new AbortController().signal),
    ).resolves.toBe(false);
    expect(calls).toBe(1);

    calls = 0;
    const c2 = await makeClient(async () => {
      calls += 1;
      throw new SpeechSynthesisFatalError('DAILY_QUOTA_EXCEEDED');
    });
    await expect(
      c2.warmSentence(0, 0, [{ lang: 'en', text: 'Quota.' }], new AbortController().signal),
    ).rejects.toBeInstanceOf(SpeechSynthesisFatalError);
    expect(calls).toBe(1);
  });

  test('preserves SpeechSynthesisRateLimitError backoff duration', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const client = await makeClient(async () => {
      attempt += 1;
      if (attempt === 1) throw new SpeechSynthesisRateLimitError('429', 3_000);
      return fakeAudio();
    });

    const pending = client.warmSentence(
      0,
      0,
      [{ lang: 'en', text: 'Rate limited.' }],
      new AbortController().signal,
    );

    await vi.advanceTimersByTimeAsync(2_900);
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toBe(true);
    expect(attempt).toBe(2);
  });

  test('does not log retry warnings or retry when aborted by the user', async () => {
    let calls = 0;
    const controller = new AbortController();
    const client = await makeClient(
      (_req, signal) =>
        new Promise<SpeechSynthesisResult>((_resolve, reject) => {
          calls += 1;
          signal.addEventListener('abort', () => reject(createAbortError()), { once: true });
        }),
    );

    const pending = client.warmSentence(
      0,
      0,
      [{ lang: 'en', text: 'Cancel me.' }],
      controller.signal,
    );
    await vi.waitFor(() => expect(calls).toBe(1));
    controller.abort();

    await expect(pending).resolves.toBe(false);
    expect(calls).toBe(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
