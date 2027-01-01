// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const { FakeBrowserWs } = vi.hoisted(() => {
  type WsListener = (event: unknown) => void;

  class HoistedFakeBrowserWs {
    static instances: HoistedFakeBrowserWs[] = [];
    listeners: Record<string, WsListener[]> = {};
    sent: unknown[] = [];
    closed = false;
    binaryType = 'blob';

    constructor() {
      HoistedFakeBrowserWs.instances.push(this);
    }

    addEventListener(type: string, cb: WsListener) {
      (this.listeners[type] ??= []).push(cb);
    }

    send(data: unknown) {
      this.sent.push(data);
    }

    close() {
      this.closed = true;
    }

    emit(type: string, event: unknown = {}) {
      for (const cb of [...(this.listeners[type] ?? [])]) cb(event);
    }
  }

  return { FakeBrowserWs: HoistedFakeBrowserWs };
});

vi.mock('isomorphic-ws', () => ({
  default: FakeBrowserWs,
}));

vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: () => 'http://api.test',
  isTauriAppPlatform: () => false,
}));

vi.mock('@/utils/fetch', () => ({
  fetchWithAuth: vi.fn(),
}));

import { EdgeSpeechTTS, type EdgeTTSPayload } from '@/libs/edgeTTS';

const makePayload = (text: string): EdgeTTSPayload => ({
  lang: 'en',
  text,
  voice: 'en-US-AriaNeural',
  rate: 1.0,
  pitch: 1.0,
});

const makeBinaryFrame = (audioBytes: number[]): ArrayBuffer => {
  const frame = new Uint8Array(2 + audioBytes.length);
  new DataView(frame.buffer).setInt16(0, 0);
  frame.set(audioBytes, 2);
  return frame.buffer;
};

describe('EdgeSpeechTTS browser/Node WebSocket close & abort handling', () => {
  beforeEach(() => {
    FakeBrowserWs.instances = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('rejects immediately with a transient error when socket closes before turn.end with zero audio', async () => {
    const tts = new EdgeSpeechTTS('wss');
    const pending = tts.createAudioData(makePayload('premature close zero bytes'));
    pending.catch(() => {});

    await vi.waitFor(() => expect(FakeBrowserWs.instances).toHaveLength(1));
    const ws = FakeBrowserWs.instances[0]!;
    ws.emit('open');
    ws.emit('close');

    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('WebSocket closed before audio completed.');
    expect((err as Error).message).not.toBe('No audio data received.');
  });

  test('rejects immediately with a transient error when socket closes before turn.end after partial audio', async () => {
    const tts = new EdgeSpeechTTS('wss');
    const pending = tts.createAudioData(makePayload('premature close partial bytes'));
    pending.catch(() => {});

    await vi.waitFor(() => expect(FakeBrowserWs.instances).toHaveLength(1));
    const ws = FakeBrowserWs.instances[0]!;
    ws.emit('open');
    ws.emit('message', { data: makeBinaryFrame([1, 2, 3, 4]) });
    ws.emit('close');

    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('WebSocket closed before audio completed.');
  });

  test('still rejects with "No audio data received." on a clean turn.end with zero audio', async () => {
    const tts = new EdgeSpeechTTS('wss');
    const pending = tts.createAudioData(makePayload('clean empty turn end'));
    pending.catch(() => {});

    await vi.waitFor(() => expect(FakeBrowserWs.instances).toHaveLength(1));
    const ws = FakeBrowserWs.instances[0]!;
    ws.emit('open');
    ws.emit('message', { data: 'Path: turn.end\r\n\r\n' });

    await expect(pending).rejects.toThrow('No audio data received.');
  });

  test('caller AbortSignal closes the browser/Node WebSocket and rejects immediately with AbortError', async () => {
    const tts = new EdgeSpeechTTS('wss');
    const controller = new AbortController();
    const pending = tts.createAudioData(makePayload('abort browser ws'), controller.signal);
    pending.catch(() => {});

    await vi.waitFor(() => expect(FakeBrowserWs.instances).toHaveLength(1));
    const ws = FakeBrowserWs.instances[0]!;
    ws.emit('open');
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(ws.closed).toBe(true);
  });
});
