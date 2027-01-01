// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  DEFAULT_PARAGRAPH_GAP_SEC,
  DEFAULT_SENTENCE_GAP_SEC,
  scaleGapForRate,
} from '@/services/tts/gap';
import { clearBookProgress, setBookProgress } from '@/store/readerProgressStore';
import type { BookProgress, PageInfo } from '@/types/book';
import { eventDispatcher } from '@/utils/event';

const hoisted = vi.hoisted(() => {
  const unblockAudio = vi.fn();
  const releaseUnblockAudio = vi.fn();
  const ensureSharedAudioContext = vi.fn().mockResolvedValue(undefined);
  const saveSettings = vi.fn().mockResolvedValue(undefined);
  const setSettings = vi.fn();

  const mockSessionManager = {
    getActiveSession: vi.fn(() => null as unknown),
    getSessionByHash: vi.fn((_hash: string) => null as unknown),
    stopActive: vi.fn().mockResolvedValue(undefined),
    stopBook: vi.fn().mockResolvedValue(undefined),
  };

  let ttsControlRenderCount = 0;
  let capturedOnIdle: (() => void) | null = null;
  const startedPayloads: unknown[] = [];

  // Deferred Suspense gate so tests can hold the lazy TTSControl subtree
  // pending to verify synchronous unlock, double-click coalescing, and
  // cancellation during load.
  let chunkGate: Promise<void> | null = null;
  let releaseChunkGate: (() => void) | null = null;

  const mockEnvConfig = { getAppService: vi.fn() };
  const mockBookKeys: string[] = ['bookA-1'];
  const mockViewSettings: Record<string, Record<string, unknown>> = {};
  const mockSetViewSettings = vi.fn((bookKey: string, settings: Record<string, unknown>) => {
    mockViewSettings[bookKey] = settings;
  });
  const mockGlobalViewSettings: Record<string, unknown> = {
    ttsSentenceGap: 0.15,
    ttsParagraphGap: 0.3,
  };

  return {
    unblockAudio,
    releaseUnblockAudio,
    ensureSharedAudioContext,
    saveSettings,
    setSettings,
    mockSessionManager,
    mockEnvConfig,
    mockBookKeys,
    mockViewSettings,
    mockSetViewSettings,
    mockGlobalViewSettings,
    getRenderCount: () => ttsControlRenderCount,
    incRenderCount: () => {
      ttsControlRenderCount++;
    },
    resetRenderCount: () => {
      ttsControlRenderCount = 0;
    },
    getCapturedOnIdle: () => capturedOnIdle,
    setCapturedOnIdle: (fn: (() => void) | null) => {
      capturedOnIdle = fn;
    },
    startedPayloads,
    holdChunk: () => {
      chunkGate = new Promise<void>((resolve) => {
        releaseChunkGate = resolve;
      });
    },
    releaseChunk: () => {
      const release = releaseChunkGate;
      releaseChunkGate = null;
      chunkGate = null;
      release?.();
    },
    getChunkGate: () => chunkGate,
  };
});

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: hoisted.mockEnvConfig, appService: {} }),
}));

vi.mock('@/services/tts/ttsMediaBridge', () => ({
  unblockAudio: hoisted.unblockAudio,
  releaseUnblockAudio: hoisted.releaseUnblockAudio,
}));

vi.mock('@/services/tts/WebAudioPlayer', () => ({
  ensureSharedAudioContext: hoisted.ensureSharedAudioContext,
}));

vi.mock('@/services/tts/TTSSessionManager', () => ({
  getBookHashFromKey: (key: string) => key.split('-')[0]!,
  asTTSController: (source: { kind?: string } | null | undefined) =>
    source && source.kind === 'tts' ? source : null,
  ttsSessionManager: hoisted.mockSessionManager,
}));

vi.mock('@/store/readerStore', () => {
  const getState = () => ({
    bookKeys: hoisted.mockBookKeys,
    getViewSettings: (bookKey: string) => hoisted.mockViewSettings[bookKey] ?? null,
    setViewSettings: hoisted.mockSetViewSettings,
  });
  const useReaderStore = Object.assign(
    <R,>(selector?: (s: ReturnType<typeof getState>) => R) =>
      selector ? selector(getState()) : getState(),
    { getState },
  );
  return { useReaderStore };
});

vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: hoisted.mockGlobalViewSettings },
    setSettings: hoisted.setSettings,
    saveSettings: hoisted.saveSettings,
  };
  return {
    useSettingsStore: Object.assign(() => state, { getState: () => state }),
  };
});

vi.mock('@/app/reader/components/tts/TTSControl', async () => {
  const React = await import('react');

  const MockTTSControl = (props: {
    bookKey: string;
    pendingStart?: unknown;
    onConsumePendingStart?: () => void;
    onMount?: () => void;
    onUnmount?: () => void;
    onIdle?: () => void;
  }) => {
    const gate = hoisted.getChunkGate();
    if (gate) {
      throw gate;
    }

    hoisted.incRenderCount();
    hoisted.setCapturedOnIdle(props.onIdle ?? null);

    const consumedRef = React.useRef<unknown>(null);

    React.useEffect(() => {
      props.onMount?.();
      return () => {
        props.onUnmount?.();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    React.useEffect(() => {
      if (props.pendingStart && consumedRef.current !== props.pendingStart) {
        consumedRef.current = props.pendingStart;
        hoisted.startedPayloads.push(props.pendingStart);
        props.onConsumePendingStart?.();
      }
    }, [props.pendingStart, props.onConsumePendingStart]);

    return <div data-testid='lazy-tts-control' data-book-key={props.bookKey} />;
  };

  return { default: MockTTSControl };
});

import TTSControlShell from '@/app/reader/components/tts/TTSControlShell';

const gridInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const page = (current: number): PageInfo => ({ current, total: 100 });

const flushAsync = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('TTSControlShell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.resetRenderCount();
    hoisted.setCapturedOnIdle(null);
    hoisted.startedPayloads.length = 0;
    hoisted.releaseChunk();
    hoisted.mockSessionManager.getActiveSession.mockReturnValue(null);
    hoisted.mockSessionManager.getSessionByHash.mockReturnValue(null);
    hoisted.mockBookKeys.splice(0, hoisted.mockBookKeys.length, 'bookA-1');
    hoisted.mockViewSettings['bookA-1'] = {
      ttsRate: 1.0,
      ttsSentenceGap: DEFAULT_SENTENCE_GAP_SEC,
      ttsParagraphGap: DEFAULT_PARAGRAPH_GAP_SEC,
    };
  });

  afterEach(() => {
    cleanup();
    clearBookProgress('bookA-1');
  });

  test('does not mount TTSControl on plain-text open or page turns while inactive', () => {
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);

    // Simulate multiple plain-text page turns via readerProgressStore
    act(() => {
      setBookProgress('bookA-1', { section: page(0), pageinfo: page(1) } as BookProgress);
      setBookProgress('bookA-1', { section: page(0), pageinfo: page(2) } as BookProgress);
      setBookProgress('bookA-1', { section: page(0), pageinfo: page(3) } as BookProgress);
    });

    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);
  });

  test('unlocks WebKit audio synchronously on tts-speak before chunk resolves and replays pending start', async () => {
    hoisted.holdChunk();
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    const speakDetail = { bookKey: 'bookA-1', index: 3, oneTime: true };
    act(() => {
      void eventDispatcher.dispatch('tts-speak', speakDetail);
    });

    // Synchronous gesture-path audio unlock must happen immediately, before chunk loads.
    expect(hoisted.unblockAudio).toHaveBeenCalledTimes(1);
    expect(hoisted.ensureSharedAudioContext).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.startedPayloads).toHaveLength(0);

    // Now let the lazy chunk resolve.
    await act(async () => {
      hoisted.releaseChunk();
      await flushAsync();
    });

    expect(screen.getByTestId('lazy-tts-control')).toBeTruthy();
    expect(hoisted.startedPayloads).toEqual([speakDetail]);
  });

  test('coalesces rapid double-clicks on tts-speak during chunk load into a single start', async () => {
    hoisted.holdChunk();
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    const firstDetail = { bookKey: 'bookA-1', index: 1 };
    const secondDetail = { bookKey: 'bookA-1', index: 2 };
    act(() => {
      void eventDispatcher.dispatch('tts-speak', firstDetail);
      void eventDispatcher.dispatch('tts-speak', secondDetail);
    });

    await act(async () => {
      hoisted.releaseChunk();
      await flushAsync();
    });

    expect(screen.getByTestId('lazy-tts-control')).toBeTruthy();
    expect(hoisted.startedPayloads).toEqual([firstDetail]);
  });

  test('cancels pending start when tts-stop arrives while the lazy chunk is still loading', async () => {
    hoisted.holdChunk();
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    act(() => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'bookA-1' });
    });
    expect(hoisted.unblockAudio).toHaveBeenCalledTimes(1);

    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'bookA-1' });
    });

    expect(hoisted.releaseUnblockAudio).toHaveBeenCalledTimes(1);
    expect(hoisted.mockSessionManager.stopBook).toHaveBeenCalledWith('bookA', 'user');

    // Resolve the chunk afterward: TTSControl must NOT mount or start playback.
    await act(async () => {
      hoisted.releaseChunk();
      await flushAsync();
    });

    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.startedPayloads).toHaveLength(0);
  });

  test('handles tts-stop while inactive without loading TTSControl', async () => {
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'bookA-1' });
    });

    expect(hoisted.mockSessionManager.stopBook).toHaveBeenCalledWith('bookA', 'user');
    expect(hoisted.releaseUnblockAudio).not.toHaveBeenCalled();
    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);
  });

  test('handles tts-set-rate while inactive by persisting rate and scaled gaps without loading TTSControl', async () => {
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    const newRate = 1.5;
    const expectedSentenceGap = scaleGapForRate(DEFAULT_SENTENCE_GAP_SEC, newRate);
    const expectedParagraphGap = scaleGapForRate(DEFAULT_PARAGRAPH_GAP_SEC, newRate);

    await act(async () => {
      await eventDispatcher.dispatch('tts-set-rate', { bookKey: 'bookA-1', rate: newRate });
    });

    expect(hoisted.mockSetViewSettings).toHaveBeenCalledWith(
      'bookA-1',
      expect.objectContaining({
        ttsRate: newRate,
        ttsSentenceGap: expectedSentenceGap,
        ttsParagraphGap: expectedParagraphGap,
      }),
    );
    expect(hoisted.mockGlobalViewSettings['ttsSentenceGap']).toBe(expectedSentenceGap);
    expect(hoisted.mockGlobalViewSettings['ttsParagraphGap']).toBe(expectedParagraphGap);
    expect(hoisted.setSettings).toHaveBeenCalledTimes(1);
    expect(hoisted.saveSettings).toHaveBeenCalledWith(
      hoisted.mockEnvConfig,
      expect.objectContaining({ globalViewSettings: hoisted.mockGlobalViewSettings }),
    );
    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);
  });

  test('activates lazy mount immediately on mount when this book has a live background session in the primary pane', async () => {
    const liveSession = {
      bookHash: 'bookA',
      bookKey: 'bookA-old',
      controller: { kind: 'tts', terminated: false },
    };
    hoisted.mockSessionManager.getActiveSession.mockReturnValue(liveSession);
    hoisted.mockSessionManager.getSessionByHash.mockImplementation((hash: string) =>
      hash === 'bookA' ? liveSession : null,
    );

    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    await act(async () => {
      await flushAsync();
    });

    expect(screen.getByTestId('lazy-tts-control')).toBeTruthy();
    expect(hoisted.mockSessionManager.stopActive).not.toHaveBeenCalled();
  });

  test('does not activate lazy mount for a secondary pane of the same book hash', async () => {
    hoisted.mockBookKeys.splice(0, hoisted.mockBookKeys.length, 'bookA-1', 'bookA-2');
    const liveSession = {
      bookHash: 'bookA',
      bookKey: 'bookA-old',
      controller: { kind: 'tts', terminated: false },
    };
    hoisted.mockSessionManager.getActiveSession.mockReturnValue(liveSession);
    hoisted.mockSessionManager.getSessionByHash.mockImplementation((hash: string) =>
      hash === 'bookA' ? liveSession : null,
    );

    render(<TTSControlShell bookKey='bookA-2' gridInsets={gridInsets} />);

    await act(async () => {
      await flushAsync();
    });

    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);
  });

  test('stops a replaced session for an unmounted book on mount without loading TTSControl', async () => {
    hoisted.mockSessionManager.getActiveSession.mockReturnValue({
      bookHash: 'otherBook',
      bookKey: 'otherBook-1',
      controller: { kind: 'tts', terminated: false },
    });

    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    await act(async () => {
      await flushAsync();
    });

    expect(hoisted.mockSessionManager.stopActive).toHaveBeenCalledWith('replaced');
    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    expect(hoisted.getRenderCount()).toBe(0);
  });

  test('unmounts TTSControl when idle after stop and returns to zero renders on subsequent page turns', async () => {
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'bookA-1' });
      await flushAsync();
    });

    expect(screen.getByTestId('lazy-tts-control')).toBeTruthy();
    const onIdle = hoisted.getCapturedOnIdle();
    expect(onIdle).toBeTypeOf('function');

    // Simulate TTSControl reporting idle after stop and exit transitions finish.
    act(() => {
      onIdle!();
    });

    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
    hoisted.resetRenderCount();

    // Subsequent plain-text page turns must trigger zero TTSControl renders.
    act(() => {
      setBookProgress('bookA-1', { section: page(1), pageinfo: page(10) } as BookProgress);
      setBookProgress('bookA-1', { section: page(1), pageinfo: page(11) } as BookProgress);
    });
    expect(hoisted.getRenderCount()).toBe(0);

    // Starting Read Aloud again remounts cleanly.
    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'bookA-1', index: 4 });
      await flushAsync();
    });
    expect(screen.getByTestId('lazy-tts-control')).toBeTruthy();
    expect(hoisted.startedPayloads).toHaveLength(2);
  });

  test('ignores events dispatched for a different bookKey', async () => {
    render(<TTSControlShell bookKey='bookA-1' gridInsets={gridInsets} />);

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'bookB-1' });
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'bookB-1' });
      await eventDispatcher.dispatch('tts-set-rate', { bookKey: 'bookB-1', rate: 2.0 });
      await flushAsync();
    });

    expect(hoisted.unblockAudio).not.toHaveBeenCalled();
    expect(hoisted.mockSessionManager.stopBook).not.toHaveBeenCalled();
    expect(hoisted.saveSettings).not.toHaveBeenCalled();
    expect(screen.queryByTestId('lazy-tts-control')).toBeNull();
  });
});
