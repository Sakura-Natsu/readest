// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fetchWithAuthMock = vi.fn();

vi.mock('@/utils/fetch', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
}));

vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: () => 'http://api.test',
  isTauriAppPlatform: () => false,
}));

import {
  EDGE_HTTP_TIMEOUT_MS,
  EdgeSpeechTTS,
  type EdgeTTSPayload,
  hashTTSPayload,
  serializeWordBoundaries,
  WORD_BOUNDARIES_HEADER,
} from '@/libs/edgeTTS';
import { TTSTransportTimeoutError } from '@/services/tts/transportGuard';

const makePayload = (text: string): EdgeTTSPayload => ({
  lang: 'en',
  text,
  voice: 'en-US-AriaNeural',
  rate: 1.0,
  pitch: 1.0,
});

const makeResponse = () =>
  new Response(new Uint8Array([1, 2, 3, 4]).buffer, {
    status: 200,
    headers: {
      [WORD_BOUNDARIES_HEADER]: serializeWordBoundaries([
        { offset: 1_000_000, duration: 4_000_000, text: 'hello' },
      ]),
    },
  });

describe('hashTTSPayload', () => {
  test('is stable for equal payload content', () => {
    expect(hashTTSPayload(makePayload('abc'))).toBe(hashTTSPayload(makePayload('abc')));
  });

  test('differs when payload fields differ', () => {
    expect(hashTTSPayload(makePayload('abc'))).not.toBe(hashTTSPayload(makePayload('abd')));
    expect(hashTTSPayload({ ...makePayload('abc'), pitch: 1.2 })).not.toBe(
      hashTTSPayload(makePayload('abc')),
    );
  });
});

describe('createAudioData', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async () => makeResponse());
  });

  test('returns audio bytes and boundaries from the network on first call', async () => {
    const tts = new EdgeSpeechTTS('https');
    const { data, boundaries } = await tts.createAudioData(makePayload('first call text'));
    expect(new Uint8Array(data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]!.text).toBe('hello');
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  test('serves the second call from cache with a fresh, non-detached buffer', async () => {
    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('cache hit text');
    const first = await tts.createAudioData(payload);
    const second = await tts.createAudioData(payload);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    // WebKit's decodeAudioData detaches its input; every call must get its
    // own copy so replay from cache cannot hand out a detached buffer.
    expect(second.data).not.toBe(first.data);
    expect(first.data.byteLength).toBe(4);
    expect(second.data.byteLength).toBe(4);
    expect(second.boundaries).toHaveLength(1);
  });

  test('sends Romanian spelled out and reports the words as printed', async () => {
    fetchWithAuthMock.mockImplementation(
      async () =>
        new Response(new ArrayBuffer(4), {
          headers: {
            [WORD_BOUNDARIES_HEADER]: serializeWordBoundaries([
              { offset: 0, duration: 10, text: 'domnul' },
              { offset: 10, duration: 10, text: 'Pop' },
            ]),
          },
        }),
    );
    const { boundaries } = await new EdgeSpeechTTS('https').createAudioData({
      ...makePayload('dl. Pop'),
      lang: 'ro',
    });
    expect(JSON.stringify(fetchWithAuthMock.mock.calls[0])).toContain('domnul Pop');
    expect(boundaries.map((b) => b.text)).toEqual(['dl.', 'Pop']);
  });

  test('deduplicates concurrent in-flight fetches for the same payload', async () => {
    let release: (() => void) | undefined;
    fetchWithAuthMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(makeResponse());
        }),
    );
    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('concurrent text');
    const p1 = tts.createAudioData(payload);
    const p2 = tts.createAudioData(payload);
    await Promise.resolve();
    release!();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    expect(new Uint8Array(r1.data)).toEqual(new Uint8Array(r2.data));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('a failed fetch is not cached; the next call retries', async () => {
    fetchWithAuthMock.mockImplementationOnce(async () => {
      throw new Error('network down');
    });
    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('retry after failure');
    await expect(tts.createAudioData(payload)).rejects.toThrow('network down');
    const { data } = await tts.createAudioData(payload);
    expect(data.byteLength).toBe(4);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  test('times out a hung HTTPS fallback request and does not poison cache', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    fetchWithAuthMock.mockImplementationOnce((_url: string, init: RequestInit) => {
      requestSignal = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });

    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('hung https fallback');
    const pending = tts.createAudioData(payload);
    pending.catch(() => {});

    await vi.advanceTimersByTimeAsync(EDGE_HTTP_TIMEOUT_MS);
    await expect(pending).rejects.toBeInstanceOf(TTSTransportTimeoutError);
    expect(requestSignal?.aborted).toBe(true);

    // Subsequent call succeeds (inflight & cache were not poisoned).
    const { data } = await tts.createAudioData(payload);
    expect(data.byteLength).toBe(4);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });

  test('cancelling one waiter on a shared inflight entry rejects it immediately while the other still receives audio', async () => {
    let release!: () => void;
    let transportSignal: AbortSignal | undefined;
    fetchWithAuthMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((resolve) => {
          transportSignal = init.signal ?? undefined;
          release = () => resolve(makeResponse());
        }),
    );

    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('shared inflight one aborts');
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = tts.createAudioData(payload, c1.signal);
    const p2 = tts.createAudioData(payload, c2.signal);
    p1.catch(() => {});

    await Promise.resolve();
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    // Underlying transport must stay alive for the remaining waiter.
    expect(transportSignal?.aborted).toBe(false);

    release();
    const r2 = await p2;
    expect(new Uint8Array(r2.data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
  });

  test('aborts underlying HTTPS transport when all waiters on a shared inflight entry abort', async () => {
    let transportSignal: AbortSignal | undefined;
    fetchWithAuthMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          transportSignal = init.signal ?? undefined;
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        }),
    );

    const tts = new EdgeSpeechTTS('https');
    const payload = makePayload('shared inflight all abort');
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = tts.createAudioData(payload, c1.signal);
    const p2 = tts.createAudioData(payload, c2.signal);
    p1.catch(() => {});
    p2.catch(() => {});

    await Promise.resolve();
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(transportSignal?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(transportSignal?.aborted).toBe(true);

    // Subsequent call starts a fresh fetch (inflight & cache were cleaned up).
    const r3 = await tts.createAudioData(payload);
    expect(r3.data.byteLength).toBe(4);
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
  });
});
