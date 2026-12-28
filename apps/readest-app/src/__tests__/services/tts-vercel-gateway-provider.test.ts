// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import {
  isVercelGatewayService,
  OpenAICompatibleSpeechProvider,
  parseApiKeys,
  parseRetryAfterMs,
  speechEndpoint,
} from '@/services/tts/providers/openaiCompatible';
import {
  SpeechSynthesisFatalError,
  SpeechSynthesisRateLimitError,
} from '@/services/tts/providers/types';
import type { CustomTTSService } from '@/types/customTTS';

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

const gatewayAudio = (bytes = [0x49, 0x44, 0x33, 0x04]) =>
  Response.json({ audio: b64(bytes), warnings: [] });

const service = (overrides: Partial<CustomTTSService> = {}): CustomTTSService => ({
  id: 'vg',
  name: 'Vercel AI Gateway',
  baseUrl: 'https://ai-gateway.vercel.sh',
  apiKey: 'vck_key1',
  model: 'fish-audio/s3-pro',
  voices: 'b2bae87846664174ac64c0a805daafdd=二次元女声',
  addedAt: 1,
  updatedAt: 1,
  ...overrides,
});

const req = (voice = 'vg:b2bae87846664174ac64c0a805daafdd', text = '早上好，前辈！') => ({
  lang: 'zh',
  text,
  voice,
  pitch: 1,
});

describe('Vercel AI Gateway & Multi-Key Rotation in Custom TTS', () => {
  let current: CustomTTSService;
  let provider: OpenAICompatibleSpeechProvider;

  beforeEach(() => {
    fetchMock.mockReset();
    current = service();
    provider = new OpenAICompatibleSpeechProvider(
      () => [current],
      async () => true,
    );
  });

  it('detects Vercel AI Gateway host and routes to /v4/ai/speech-model', () => {
    expect(isVercelGatewayService({ baseUrl: 'https://ai-gateway.vercel.sh' })).toBe(true);
    expect(isVercelGatewayService({ baseUrl: 'https://ai-gateway.vercel.sh/v1' })).toBe(true);
    expect(isVercelGatewayService({ baseUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(speechEndpoint(current)).toBe('https://ai-gateway.vercel.sh/v4/ai/speech-model');
    expect(provider.prefersParagraphBatching('vg:b2bae87846664174ac64c0a805daafdd')).toBe(true);
  });

  it('supports id=label syntax in typed voices and falls back to Fish voices for fish-audio/*', async () => {
    const named = await provider.getAllVoices();
    expect(named).toEqual([
      {
        id: 'vg:b2bae87846664174ac64c0a805daafdd',
        name: '二次元女声',
        literalName: true,
        lang: 'mul',
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();

    current = service({ voices: '' });
    const defaults = await provider.getAllVoices();
    expect(defaults.map((v) => v.name)).toEqual(['Sarah', 'Adrian', 'Ethan', 'Selene']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends Vercel v4 headers, sanitizes Fish tags, and decodes base64 audio', async () => {
    fetchMock.mockResolvedValueOnce(gatewayAudio([1, 2, 3, 4]));
    const result = await provider.synthesize(
      req('vg:b2bae87846664174ac64c0a805daafdd', '她轻声说 [whispers] <break/> 你好。'),
      new AbortController().signal,
    );
    expect([...new Uint8Array(result.audio)]).toEqual([1, 2, 3, 4]);
    expect(result.boundaries).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://ai-gateway.vercel.sh/v4/ai/speech-model');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer vck_key1',
      'ai-gateway-protocol-version': '0.0.1',
      'ai-speech-model-specification-version': '4',
      'ai-model-id': 'fish-audio/s3-pro',
    });
    expect(JSON.parse(init.body)).toEqual({
      text: '她轻声说  whispers   break  你好。',
      voice: 'b2bae87846664174ac64c0a805daafdd',
      outputFormat: 'mp3',
    });
  });

  it('parses multi-key strings across newlines, commas, and semicolons with deduplication', () => {
    expect(parseApiKeys('k1\nk2, k3; k1\r\n  k4  ')).toEqual(['k1', 'k2', 'k3', 'k4']);
    expect(parseApiKeys('')).toEqual([]);
    expect(parseApiKeys(undefined)).toEqual([]);
  });

  it('parses Retry-After headers and gateway rate-limit messages', () => {
    const rHeader = new Response('limited', { status: 429, headers: { 'Retry-After': '18' } });
    expect(parseRetryAfterMs(rHeader, 'limited')).toBe(18_000);

    const rBody = new Response('limited', { status: 429 });
    expect(
      parseRetryAfterMs(
        rBody,
        'Rate limit exceeded: limit of 5 requests per minute reached. Retry after 22s.',
      ),
    ).toBe(22_000);
  });

  it('rotates through multiple API keys in round-robin order', async () => {
    current = service({ apiKey: 'vck_a\nvck_b\nvck_c' });
    fetchMock.mockImplementation(async () => gatewayAudio());

    for (let i = 0; i < 4; i++) {
      await provider.synthesize(req(), new AbortController().signal);
    }

    const auths = fetchMock.mock.calls.map(([, init]) => init.headers.Authorization);
    expect(auths).toEqual(['Bearer vck_a', 'Bearer vck_b', 'Bearer vck_c', 'Bearer vck_a']);
  });

  it('fails over immediately on 429 and skips cooling-down keys on subsequent calls', async () => {
    current = service({ apiKey: 'vck_a, vck_b' });
    fetchMock
      .mockResolvedValueOnce(new Response('Rate limit exceeded. Retry after 30s.', { status: 429 }))
      .mockResolvedValueOnce(gatewayAudio([9, 8]))
      .mockResolvedValueOnce(gatewayAudio([7, 6]));

    const first = await provider.synthesize(req(), new AbortController().signal);
    expect([...new Uint8Array(first.audio)]).toEqual([9, 8]);

    // Next call skips vck_a (cooling down) and goes directly to vck_b.
    const second = await provider.synthesize(req(), new AbortController().signal);
    expect([...new Uint8Array(second.audio)]).toEqual([7, 6]);

    const auths = fetchMock.mock.calls.map(([, init]) => init.headers.Authorization);
    expect(auths).toEqual(['Bearer vck_a', 'Bearer vck_b', 'Bearer vck_b']);
  });

  it('throws SpeechSynthesisRateLimitError with retryAfterMs when all keys hit 429', async () => {
    current = service({ apiKey: 'vck_a\nvck_b' });
    fetchMock
      .mockResolvedValueOnce(new Response('Retry after 25s.', { status: 429 }))
      .mockResolvedValueOnce(new Response('Retry after 12s.', { status: 429 }));

    const err = await provider.synthesize(req(), new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(SpeechSynthesisRateLimitError);
    expect(err.retryAfterMs).toBe(12_000);
  });

  it('fails over past dead 401 keys and only throws fatal when every key fails auth', async () => {
    current = service({ apiKey: 'vck_dead\nvck_live' });
    fetchMock
      .mockResolvedValueOnce(new Response('bad key', { status: 401 }))
      .mockResolvedValueOnce(gatewayAudio([5, 5]))
      .mockResolvedValueOnce(gatewayAudio([6, 6]));

    const ok1 = await provider.synthesize(req(), new AbortController().signal);
    expect([...new Uint8Array(ok1.audio)]).toEqual([5, 5]);
    const ok2 = await provider.synthesize(req(), new AbortController().signal);
    expect([...new Uint8Array(ok2.audio)]).toEqual([6, 6]);
    expect(fetchMock.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([
      'Bearer vck_dead',
      'Bearer vck_live',
      'Bearer vck_live',
    ]);

    // When the remaining live key also returns 401, throw fatal.
    fetchMock.mockResolvedValueOnce(new Response('revoked', { status: 401 }));
    await expect(provider.synthesize(req(), new AbortController().signal)).rejects.toBeInstanceOf(
      SpeechSynthesisFatalError,
    );
  });
});
